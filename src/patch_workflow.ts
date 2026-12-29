import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  allMandatoryChecksPassed,
  allowlistedEnv,
  hashAllowlistedEnv,
} from "./checks.ts";
import { assertDependenciesSatisfied } from "./dependencies.ts";
import { OPERATOR_SESSION, digest, utc, type Store } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { queueRoleHandoffNotice } from "./role_queues.ts";
import {
  captureGitSnapshot,
  changedFilesForCommit,
  checkedRepository,
  headCommitOid,
  resolveBranchRefOid,
} from "./git.ts";
import type {
  AcceptanceCheckRow,
  ArtifactRow,
  AssignmentRow,
  CheckRunRow,
  DeliveryRecordRow,
  FindingRow,
  RepositoryBindingRow,
  RequirementRow,
  ReviewDraftFindingRow,
  ReviewRow,
  SessionRow,
  SnapshotRow,
  TaskRow,
} from "./model.ts";
import {
  readObjectExcerpt,
  recordObjectRow,
  writeObjectBlob,
  type StagedObjectMeta,
} from "./objects.ts";
import {
  appendEvent,
  checkIdempotencyReplay,
  extractField,
  getSessionChecked,
  getTaskChecked,
  requireActiveRole,
  saveIdempotencyRecord,
  touchSession,
} from "./workflow_common.ts";
import {
  applyTextEdit,
  deliveryKind,
  identifier,
  keyName,
  nonempty,
  nonnegativeInteger,
  preview,
  severity,
} from "./validation.ts";

function latestPlanForTask(store: Store, taskId: string): ArtifactRow | null {
  return store.db
    .query<ArtifactRow, [string]>(
      "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' ORDER BY revision DESC LIMIT 1",
    )
    .get(taskId);
}

export type WorkSubmitResult = {
  replayed: boolean;
  outputText: string;
  work: ArtifactRow;
  snapshot: SnapshotRow;
  task: TaskRow;
  checksQueued: number;
};

export type FileConflict = {
  otherTaskId: string;
  otherTitle: string;
  otherStage: string;
  files: string[];
};

function parseChangedFiles(bodyJson: string): string[] {
  try {
    const parsed = JSON.parse(bodyJson) as { changedFiles?: unknown };
    if (!Array.isArray(parsed.changedFiles)) return [];
    return parsed.changedFiles.filter(
      (f): f is string => typeof f === "string",
    );
  } catch {
    return [];
  }
}

export function findActiveFileConflicts(
  store: Store,
  input: { projectId: string; taskId: string; changedFiles: string[] },
): FileConflict[] {
  if (input.changedFiles.length === 0) return [];
  const mine = new Set(input.changedFiles);
  const rows = store.db
    .query<
      {
        task_id: string;
        title: string;
        stage: string;
        body_json: string;
      },
      [string, string]
    >(
      `SELECT t.id AS task_id, t.title, t.stage, a.body_json
       FROM tasks t
       JOIN artifacts a ON a.id = t.current_work_id
       WHERE t.project_id = ?
         AND t.id <> ?
         AND t.stage IN ('building','verifying','work_review','verified')`,
    )
    .all(input.projectId, input.taskId);
  const conflicts: FileConflict[] = [];
  for (const r of rows) {
    const overlap = parseChangedFiles(r.body_json).filter((f) => mine.has(f));
    if (overlap.length > 0) {
      conflicts.push({
        otherTaskId: r.task_id,
        otherTitle: r.title,
        otherStage: r.stage,
        files: overlap.slice(0, 10),
      });
    }
  }
  return conflicts;
}

export type AttachedEvidence = {
  path: string;
  sha256: string;
  byteSize: number;
};

const MAX_EVIDENCE_FILES = 20;
const MAX_EVIDENCE_FILE_BYTES = 16 * 1024 * 1024;

function stageEvidenceAttachments(
  store: Store,
  repoRoot: string,
  paths: string[],
): Array<{ path: string; meta: StagedObjectMeta }> {
  if (paths.length === 0) return [];
  ensure(
    paths.length <= MAX_EVIDENCE_FILES,
    "INVALID_INPUT",
    `At most ${MAX_EVIDENCE_FILES} --evidence files per submission`,
    2,
  );
  const rootReal = realpathSync(repoRoot);
  const staged: Array<{ path: string; meta: StagedObjectMeta }> = [];
  for (const raw of paths) {
    const clean = nonempty(raw, "evidence path", 500);
    ensure(
      !isAbsolute(clean) && !clean.split(/[\\/]/).includes(".."),
      "INVALID_INPUT",
      `Evidence path must be relative inside repo: ${clean}`,
      2,
    );
    const full = resolve(rootReal, clean);
    ensure(
      existsSync(full),
      "NOT_FOUND",
      `Evidence file not found: ${clean}`,
      3,
    );
    const real = realpathSync(full);
    const rel = relative(rootReal, real);
    ensure(
      rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel),
      "INVALID_INPUT",
      `Evidence path escapes repository: ${clean}`,
      2,
    );
    const st = statSync(real);
    ensure(
      st.isFile(),
      "INVALID_INPUT",
      `Evidence path is not a file: ${clean}`,
      2,
    );
    ensure(
      st.size <= MAX_EVIDENCE_FILE_BYTES,
      "INVALID_INPUT",
      `Evidence file exceeds 16 MiB: ${clean}`,
      2,
    );
    const buf = readFileSync(real);
    const meta = writeObjectBlob(
      store.directory,
      buf,
      "application/octet-stream",
      0,
    );
    staged.push({ path: clean, meta });
  }
  return staged;
}

export function workSubmit(
  store: Store,
  input: {
    task: string;
    summary: string;
    expectedVersion: number;
    session: string;
    worktree?: string;
    key?: string;
    evidencePaths?: string[];
    nextStep?: string;
  },
): WorkSubmitResult {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const summary = nonempty(input.summary, "work summary", 12_000);
  const nextStep =
    input.nextStep === undefined
      ? undefined
      : nonempty(input.nextStep, "next-step", 2000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const worktreeNorm =
    input.worktree === undefined
      ? null
      : resolve(nonempty(input.worktree, "worktree path", 2048));
  const evidencePaths = input.evidencePaths ?? [];
  const payload = {
    operation: "work.submit",
    task: taskId,
    expectedVersion: expectedVer,
    summary,
    worktree: worktreeNorm,
    ...(evidencePaths.length > 0 ? { evidencePaths } : {}),
    ...(nextStep === undefined ? {} : { nextStep }),
  };

  // Pre-transaction replay check before auth/Git subprocesses.
  const preReplay = checkIdempotencyReplay(store, {
    sessionId,
    operation: "work.submit",
    key: input.key,
    payload,
  });
  if (preReplay.hit) {
    const wid = extractField(preReplay.outputText, "work");
    const sid = extractField(preReplay.outputText, "snapshot");
    const checksStr = extractField(preReplay.outputText, "checks");
    return {
      replayed: true,
      outputText: preReplay.outputText,
      work: store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(wid ?? "")!,
      snapshot: store.db
        .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
        .get(sid ?? "")!,
      task: getTaskChecked(store, taskId),
      checksQueued: checksStr ? Number(checksStr) : 0,
    };
  }

  // Pre-flight validation + find repository binding outside write tx before invoking Git.
  getSessionChecked(store, sessionId);
  const preTask = getTaskChecked(store, taskId);
  requireActiveRole(store, preTask.id, sessionId, "builder");
  ensure(preTask.paused === 0, "WRONG_STAGE", "Task is paused", 4);
  ensure(
    preTask.stage === "building",
    "WRONG_STAGE",
    `Cannot submit work in stage ${preTask.stage}`,
    4,
  );
  if (preTask.version !== expectedVer) {
    throw new BitDeskError(
      "VERSION_CONFLICT",
      `task=${preTask.id} expected=${expectedVer} actual=${preTask.version}`,
      5,
    );
  }
  ensure(
    preTask.current_contract_id !== null,
    "WRONG_STAGE",
    "Task has no sealed contract",
    4,
  );

  const binding = store.db
    .query<RepositoryBindingRow, [string, string]>(
      "SELECT * FROM repository_bindings WHERE project_id=? AND machine_id=?",
    )
    .get(preTask.project_id, store.machineId());
  ensure(
    binding,
    "NOT_FOUND",
    `No repository binding for project ${preTask.project_id} on this machine`,
    3,
  );

  // Execute Git checks outside any SQLite transaction.
  const captured = captureGitSnapshot({
    binding,
    ...(worktreeNorm === null ? {} : { worktreePath: worktreeNorm }),
  });
  const changedFiles = changedFilesForCommit(
    captured.worktreePath,
    captured.commitOid,
  );
  const stagedEvidence = stageEvidenceAttachments(
    store,
    captured.worktreePath,
    evidencePaths,
  );

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "work.submit",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const wid = extractField(replay.outputText, "work");
      const sid = extractField(replay.outputText, "snapshot");
      const checksStr = extractField(replay.outputText, "checks");
      return {
        replayed: true,
        outputText: replay.outputText,
        work: store.db
          .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
          .get(wid ?? "")!,
        snapshot: store.db
          .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
          .get(sid ?? "")!,
        task: getTaskChecked(store, taskId),
        checksQueued: checksStr ? Number(checksStr) : 0,
      };
    }

    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    assertDependenciesSatisfied(store, task.id, "submit work");
    requireActiveRole(store, task.id, session.id, "builder");
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "building",
      "WRONG_STAGE",
      `Cannot submit work in stage ${task.stage}`,
      4,
    );
    if (task.version !== expectedVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedVer} actual=${task.version}`,
        5,
      );
    }
    ensure(
      task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no sealed contract",
      4,
    );

    let planArtifactId: string | null = null;
    if (task.lane === "feature") {
      ensure(
        task.current_plan_id !== null,
        "WRONG_STAGE",
        "Feature-lane task requires an approved plan before submitting work",
        4,
      );
      const plan = store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(task.current_plan_id);
      ensure(
        plan &&
          plan.task_id === task.id &&
          plan.kind === "plan" &&
          plan.contract_id === task.current_contract_id,
        "WRONG_STAGE",
        "Current plan does not match active contract",
        4,
      );
      const approvedPlan = store.db
        .query<ReviewRow, [string]>(
          "SELECT * FROM reviews WHERE artifact_id=? AND verdict='approve' LIMIT 1",
        )
        .get(plan.id);
      ensure(
        approvedPlan,
        "MISSING_EVIDENCE",
        "Feature-lane plan must have an approve review before submitting work",
        4,
      );
      planArtifactId = plan.id;
    }

    const stamp = utc();
    const snapshotId = store.nextId("G", "snapshots");
    store.db
      .query(
        "INSERT INTO snapshots(id,task_id,repository_binding_id,commit_oid,tree_oid,object_format,source_ref,git_status_sha256,captured_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        snapshotId,
        task.id,
        binding.id,
        captured.commitOid,
        captured.treeOid,
        captured.objectFormat,
        captured.sourceRef,
        captured.gitStatusSha256,
        stamp,
      );

    const conflicts = findActiveFileConflicts(store, {
      projectId: task.project_id,
      taskId: task.id,
      changedFiles,
    });

    const evidenceList: AttachedEvidence[] = stagedEvidence.map((item) => {
      recordObjectRow(store.db, item.meta, stamp);
      return {
        path: item.path,
        sha256: item.meta.sha256,
        byteSize: item.meta.byteSize,
      };
    });

    const revRow = store.db
      .query<{ next_rev: number }, [string]>(
        "SELECT COALESCE(MAX(revision),0)+1 AS next_rev FROM artifacts WHERE task_id=? AND kind='work'",
      )
      .get(task.id);
    const revision = revRow?.next_rev ?? 1;
    const workId = store.nextId("W", "artifacts");
    const bodyObj = {
      summary,
      commitOid: captured.commitOid,
      treeOid: captured.treeOid,
      sourceRef: captured.sourceRef,
      worktree: captured.worktreePath,
      changedFiles,
      ...(evidenceList.length > 0 ? { evidence: evidenceList } : {}),
      ...(nextStep === undefined ? {} : { nextStep }),
    };
    const bodyJson = JSON.stringify(bodyObj);
    const bodySha256 = digest(bodyJson);

    store.db
      .query(
        "INSERT INTO artifacts(id,task_id,kind,revision,contract_id,plan_artifact_id,snapshot_id,created_by_session_id,summary,body_json,body_sha256,created_at) VALUES (?,?,'work',?,?,?,?,?,?,?,?,?)",
      )
      .run(
        workId,
        task.id,
        revision,
        task.current_contract_id,
        planArtifactId,
        snapshotId,
        session.id,
        summary.length > 2000 ? summary.slice(0, 2000) : summary,
        bodyJson,
        bodySha256,
        stamp,
      );

    const checks = store.db
      .query<AcceptanceCheckRow, [string]>(
        "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY check_key",
      )
      .all(task.current_contract_id);
    const initialEnvSha = hashAllowlistedEnv(allowlistedEnv());
    for (const c of checks) {
      const cmdSha = digest(
        JSON.stringify({
          argv: JSON.parse(c.argv_json) as unknown,
          cwd: c.cwd_rel,
          timeoutSec: c.timeout_sec,
        }),
      );
      store.db
        .query(
          "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,lease_epoch,command_sha256,environment_sha256,created_at) VALUES (?,?,?,?,?,?,?,'queued',1,1,?,?,?)",
        )
        .run(
          store.nextId("CR", "check_runs"),
          task.id,
          workId,
          c.id,
          task.current_contract_id,
          snapshotId,
          session.id,
          cmdSha,
          initialEnvSha,
          stamp,
        );
    }

    store.db
      .query(
        "UPDATE tasks SET current_work_id=?,stage='verifying',version=version+1,updated_at=? WHERE id=?",
      )
      .run(workId, stamp, task.id);

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "work.submitted",
      {
        workId,
        snapshotId,
        revision,
        commitOid: captured.commitOid,
        checksQueued: checks.length,
        changedFiles: changedFiles.slice(0, 20),
        ...(conflicts.length > 0
          ? {
              conflicts: conflicts.map((c) => ({
                taskId: c.otherTaskId,
                files: c.files,
              })),
            }
          : {}),
      },
      stamp,
    );

    const conflictHint =
      conflicts.length > 0
        ? `\nCONFLICT files=${[...new Set(conflicts.flatMap((c) => c.files))].slice(0, 3).join(",")} with=${conflicts
            .map((c) => c.otherTaskId)
            .slice(0, 3)
            .join(",")}`
        : "";
    const outputText = `OK work=${workId} snapshot=${snapshotId} rev=${revision} stage=verifying checks=${checks.length}${conflictHint}`;
    saveIdempotencyRecord(store, {
      sessionId: session.id,
      operation: "work.submit",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      work: store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(workId)!,
      snapshot: store.db
        .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
        .get(snapshotId)!,
      task: getTaskChecked(store, task.id),
      checksQueued: checks.length,
    };
  });
}

export function checkList(
  store: Store,
  input: { taskId: string; workId?: string },
): Array<{ check: AcceptanceCheckRow; latestRun: CheckRunRow | null }> {
  const task = getTaskChecked(store, input.taskId);
  if (!task.current_contract_id) return [];
  const targetWorkId =
    input.workId === undefined
      ? task.current_work_id
      : identifier(input.workId, "work artifact");
  let contractId = task.current_contract_id;
  if (targetWorkId !== null && input.workId !== undefined) {
    const work = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(targetWorkId);
    ensure(
      work && work.task_id === task.id && work.kind === "work",
      "NOT_FOUND",
      `Work artifact ${targetWorkId} not found for task ${task.id}`,
      3,
    );
    contractId = work.contract_id;
  }
  const checks = store.db
    .query<AcceptanceCheckRow, [string]>(
      "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY check_key",
    )
    .all(contractId);
  return checks.map((check) => {
    const latestRun = targetWorkId
      ? store.db
          .query<CheckRunRow, [string, string]>(
            "SELECT * FROM check_runs WHERE work_artifact_id=? AND check_id=? ORDER BY attempt DESC LIMIT 1",
          )
          .get(targetWorkId, check.id)
      : null;
    return { check, latestRun };
  });
}

export function checkShow(
  store: Store,
  runId: string,
): { run: CheckRunRow; check: AcceptanceCheckRow } {
  const id = identifier(runId, "check run");
  const run = store.db
    .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
    .get(id);
  ensure(run, "NOT_FOUND", `Check run ${id} not found`, 3);
  const check = store.db
    .query<AcceptanceCheckRow, [string]>(
      "SELECT * FROM acceptance_checks WHERE id=?",
    )
    .get(run.check_id)!;
  return { run, check };
}

export function evidenceShow(
  store: Store,
  sha256: string,
  maxLines = 40,
  offset = 0,
  maxBytes?: number,
) {
  const effectiveMaxBytes =
    maxBytes ??
    Math.min(
      1024 * 1024,
      maxLines <= 40 ? 4096 : Math.max(4096, maxLines * 256),
    );
  return readObjectExcerpt(store, sha256, maxLines, effectiveMaxBytes, offset);
}

export function reviewShow(
  store: Store,
  input: { artifactId: string; sessionId?: string },
): {
  artifact: ArtifactRow;
  authorAgentId: string;
  passedMandatory: number;
  totalMandatory: number;
  openFindings: number;
} {
  const artifactId = identifier(input.artifactId, "artifact");
  const artifact = store.db
    .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
    .get(artifactId);
  ensure(artifact, "NOT_FOUND", `Artifact ${artifactId} not found`, 3);
  const authorSession = store.db
    .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
    .get(artifact.created_by_session_id)!;

  let totalMandatory = 0;
  let passedMandatory = 0;
  if (artifact.kind === "work" && artifact.snapshot_id) {
    const mandatory = store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM acceptance_checks WHERE contract_id=? AND mandatory=1",
      )
      .all(artifact.contract_id);
    totalMandatory = mandatory.length;
    for (const c of mandatory) {
      const pass = store.db
        .query<{ id: string }, [string, string, string]>(
          "SELECT id FROM check_runs WHERE work_artifact_id=? AND snapshot_id=? AND check_id=? AND status='passed' LIMIT 1",
        )
        .get(artifact.id, artifact.snapshot_id, c.id);
      if (pass) passedMandatory++;
    }
  }

  let scopedJudgeSession: string | null = null;
  if (input.sessionId) {
    const sid = identifier(input.sessionId, "session");
    const activeJudge = store.db
      .query<AssignmentRow, [string, string]>(
        "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND role='judge' AND status='active'",
      )
      .get(artifact.task_id, sid);
    if (activeJudge) scopedJudgeSession = sid;
  }

  const openRow = scopedJudgeSession
    ? store.db
        .query<{ cnt: number }, [string, string]>(
          "SELECT count(*) AS cnt FROM review_draft_findings WHERE artifact_id=? AND reviewer_session_id=? AND status='open'",
        )
        .get(artifact.id, scopedJudgeSession)
    : store.db
        .query<{ cnt: number }, [string]>(
          "SELECT count(*) AS cnt FROM review_draft_findings WHERE artifact_id=? AND status='open'",
        )
        .get(artifact.id);

  return {
    artifact,
    authorAgentId: authorSession.agent_id,
    passedMandatory,
    totalMandatory,
    openFindings: openRow?.cnt ?? 0,
  };
}

export function reviewFindingAdd(
  store: Store,
  input: {
    artifactId: string;
    severity: string;
    text: string;
    reqKey?: string;
    session: string;
  },
): ReviewDraftFindingRow {
  const artifactId = identifier(input.artifactId, "artifact");
  const sev = severity(input.severity);
  const description = nonempty(input.text, "finding description", 4000);
  const reqKey =
    input.reqKey === undefined
      ? null
      : keyName(input.reqKey, "requirement key");
  const sessionId = identifier(input.session, "session");

  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const artifact = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(artifactId);
    ensure(artifact, "NOT_FOUND", `Artifact ${artifactId} not found`, 3);
    ensure(
      artifact.kind === "plan" || artifact.kind === "work",
      "INVALID_INPUT",
      "Findings can only be added to plan or work artifacts",
      2,
    );

    const task = getTaskChecked(store, artifact.task_id);
    assertDependenciesSatisfied(store, task.id, "approve review");
    requireActiveRole(store, task.id, session.id, "judge");
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    const expectedStage =
      artifact.kind === "plan" ? "plan_review" : "work_review";
    ensure(
      task.stage === expectedStage,
      "WRONG_STAGE",
      `Cannot review ${artifact.kind} artifact in stage ${task.stage}`,
      4,
    );
    ensure(
      artifact.contract_id === task.current_contract_id,
      "STALE_ARTIFACT",
      "Artifact belongs to an older contract revision",
      5,
    );
    if (artifact.kind === "work") {
      ensure(
        artifact.id === task.current_work_id,
        "STALE_ARTIFACT",
        `Work artifact ${artifact.id} is superseded`,
        5,
      );
    } else {
      const latestPlan = latestPlanForTask(store, task.id);
      ensure(
        latestPlan && artifact.id === latestPlan.id,
        "STALE_ARTIFACT",
        `Plan artifact ${artifact.id} is superseded`,
        5,
      );
    }

    const authorSession = store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(artifact.created_by_session_id)!;
    ensure(
      session.agent_id !== authorSession.agent_id,
      "ROLE_DENIED",
      "Reviewer agent must be distinct from artifact author agent",
      6,
    );

    let requirementId: string | null = null;
    if (reqKey !== null) {
      const reqRow = store.db
        .query<RequirementRow, [string, string]>(
          "SELECT * FROM requirements WHERE contract_id=? AND req_key=?",
        )
        .get(artifact.contract_id, reqKey);
      ensure(
        reqRow,
        "NOT_FOUND",
        `Requirement ${reqKey} not found in contract ${artifact.contract_id}`,
        3,
      );
      requirementId = reqRow.id;
    }

    const stamp = utc();
    const findingId = store.nextId("RF", "review_draft_findings");
    store.db
      .query(
        "INSERT INTO review_draft_findings(id,task_id,artifact_id,reviewer_session_id,severity,requirement_id,description,status,created_at) VALUES (?,?,?,?,?,?,?,'open',?)",
      )
      .run(
        findingId,
        task.id,
        artifact.id,
        session.id,
        sev,
        requirementId,
        description,
        stamp,
      );
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "review.finding_staged",
      { findingId, artifactId: artifact.id, severity: sev },
      stamp,
    );
    return store.db
      .query<ReviewDraftFindingRow, [string]>(
        "SELECT * FROM review_draft_findings WHERE id=?",
      )
      .get(findingId)!;
  });
}

export function reviewFindingEdit(
  store: Store,
  input: {
    findingId: string;
    severity?: string;
    reqKey?: string;
    text?: string;
    oldText?: string;
    newText?: string;
    session: string;
  },
): ReviewDraftFindingRow {
  const fid = identifier(input.findingId, "finding");
  const sessionId = identifier(input.session, "session");
  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const row = store.db
      .query<ReviewDraftFindingRow, [string]>(
        "SELECT * FROM review_draft_findings WHERE id=?",
      )
      .get(fid);
    ensure(row, "NOT_FOUND", `Staged finding ${fid} not found`, 3);
    ensure(
      row.status === "open",
      "WRONG_STAGE",
      `Cannot edit ${row.status} finding ${fid}`,
      4,
    );
    ensure(
      row.reviewer_session_id === session.id,
      "ROLE_DENIED",
      `Finding ${fid} belongs to another session`,
      6,
    );
    const task = getTaskChecked(store, row.task_id);
    requireActiveRole(store, task.id, session.id, "judge");
    const nextSev =
      input.severity === undefined ? row.severity : severity(input.severity);
    const nextDesc = applyTextEdit(
      row.description,
      {
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.oldText === undefined ? {} : { oldText: input.oldText }),
        ...(input.newText === undefined ? {} : { newText: input.newText }),
      },
      `finding ${fid}`,
      4000,
    );
    let nextReqId = row.requirement_id;
    if (input.reqKey !== undefined) {
      const rk = keyName(input.reqKey, "requirement key");
      ensure(
        task.current_contract_id !== null,
        "WRONG_STAGE",
        "Task has no sealed contract",
        4,
      );
      const req = store.db
        .query<RequirementRow, [string, string]>(
          "SELECT * FROM requirements WHERE contract_id=? AND req_key=?",
        )
        .get(task.current_contract_id, rk);
      ensure(req, "NOT_FOUND", `Requirement ${rk} not found in contract`, 3);
      nextReqId = req.id;
    }
    const stamp = utc();
    store.db
      .query(
        "UPDATE review_draft_findings SET severity=?, requirement_id=?, description=? WHERE id=?",
      )
      .run(nextSev, nextReqId, nextDesc, fid);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "review.finding_edited",
      { findingId: fid, severity: nextSev },
      stamp,
    );
    return store.db
      .query<ReviewDraftFindingRow, [string]>(
        "SELECT * FROM review_draft_findings WHERE id=?",
      )
      .get(fid)!;
  });
}

export type ReviewSubmitResult = {
  replayed: boolean;
  outputText: string;
  review: ReviewRow;
  task: TaskRow;
  findingsCommitted: number;
};

export function reviewApprove(
  store: Store,
  input: {
    artifactId: string;
    note: string;
    expectedVersion: number;
    session: string;
    key?: string;
  },
): ReviewSubmitResult {
  const artifactId = identifier(input.artifactId, "artifact");
  const note = nonempty(input.note, "review note", 4000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const sessionId = identifier(input.session, "session");
  const payload = {
    operation: "review.approve",
    artifactId,
    expectedVersion: expectedVer,
    note,
  };

  const preReplay = checkIdempotencyReplay(store, {
    sessionId,
    operation: "review.approve",
    key: input.key,
    payload,
  });
  if (preReplay.hit) {
    const rid = extractField(preReplay.outputText, "review") ?? "";
    const tid = extractField(preReplay.outputText, "task") ?? "";
    return {
      replayed: true,
      outputText: preReplay.outputText,
      review: store.db
        .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
        .get(rid)!,
      task: getTaskChecked(store, tid),
      findingsCommitted: 0,
    };
  }

  // Pre-flight HEAD check outside SQLite write transaction for work artifacts.
  const preArtifact = store.db
    .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
    .get(artifactId);
  let observedHeadOid: string | null = null;
  if (preArtifact && preArtifact.kind === "work" && preArtifact.snapshot_id) {
    const snap = store.db
      .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
      .get(preArtifact.snapshot_id);
    if (snap) {
      const binding = store.db
        .query<RepositoryBindingRow, [string]>(
          "SELECT * FROM repository_bindings WHERE id=?",
        )
        .get(snap.repository_binding_id);
      if (binding) {
        let worktreePath: string | null = null;
        try {
          const body = JSON.parse(preArtifact.body_json) as unknown;
          if (
            body !== null &&
            typeof body === "object" &&
            "worktree" in body &&
            typeof (body as { worktree?: unknown }).worktree === "string"
          ) {
            const candidate = (body as { worktree: string }).worktree;
            if (candidate.length > 0) worktreePath = candidate;
          }
        } catch {
          worktreePath = null;
        }

        if (worktreePath !== null && existsSync(worktreePath)) {
          try {
            const wtRepo = checkedRepository(worktreePath);
            if (wtRepo.gitDir === binding.git_dir) {
              observedHeadOid = headCommitOid(wtRepo.path);
            }
          } catch {
            // Fall back below if the recorded worktree is no longer valid.
          }
        }

        if (observedHeadOid === null && snap.source_ref !== null) {
          observedHeadOid = resolveBranchRefOid(
            binding.absolute_path,
            snap.source_ref,
          );
        }

        if (observedHeadOid === null) {
          observedHeadOid = headCommitOid(binding.absolute_path);
        }
      }
    }
  }

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "review.approve",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const rid = extractField(replay.outputText, "review") ?? "";
      const tid = extractField(replay.outputText, "task") ?? "";
      return {
        replayed: true,
        outputText: replay.outputText,
        review: store.db
          .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
          .get(rid)!,
        task: getTaskChecked(store, tid),
        findingsCommitted: 0,
      };
    }

    const session = getSessionChecked(store, sessionId);
    const artifact = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(artifactId);
    ensure(artifact, "NOT_FOUND", `Artifact ${artifactId} not found`, 3);
    ensure(
      artifact.kind === "plan" || artifact.kind === "work",
      "INVALID_INPUT",
      "Only plan or work artifacts can be reviewed",
      2,
    );

    const task = getTaskChecked(store, artifact.task_id);
    assertDependenciesSatisfied(store, task.id, "approve review");
    requireActiveRole(store, task.id, session.id, "judge");
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    if (task.version !== expectedVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedVer} actual=${task.version}`,
        5,
      );
    }

    const expectedStage =
      artifact.kind === "plan" ? "plan_review" : "work_review";
    ensure(
      task.stage === expectedStage,
      "WRONG_STAGE",
      `Cannot approve ${artifact.kind} in stage ${task.stage}`,
      4,
    );
    ensure(
      artifact.contract_id === task.current_contract_id,
      "STALE_ARTIFACT",
      "Artifact belongs to an older contract revision",
      5,
    );
    if (artifact.kind === "work") {
      ensure(
        artifact.id === task.current_work_id,
        "STALE_ARTIFACT",
        `Work artifact ${artifact.id} is superseded`,
        5,
      );
    } else {
      const latestPlan = latestPlanForTask(store, task.id);
      ensure(
        latestPlan && artifact.id === latestPlan.id,
        "STALE_ARTIFACT",
        `Plan artifact ${artifact.id} is superseded`,
        5,
      );
    }

    const authorSession = store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(artifact.created_by_session_id)!;
    ensure(
      session.agent_id !== authorSession.agent_id,
      "ROLE_DENIED",
      "Reviewer agent must be distinct from artifact author agent",
      6,
    );

    const stagedOpen = store.db
      .query<ReviewDraftFindingRow, [string, string]>(
        "SELECT * FROM review_draft_findings WHERE artifact_id=? AND reviewer_session_id=? AND status='open' ORDER BY created_at, id",
      )
      .all(artifact.id, session.id);

    const blockingStaged = stagedOpen.filter(
      (f) => f.severity === "blocker" || f.severity === "major",
    );
    ensure(
      blockingStaged.length === 0,
      "MISSING_EVIDENCE",
      `Cannot approve with ${blockingStaged.length} open blocker/major staged finding(s); use 'review reject'`,
      4,
    );

    const unresolvedPrior = store.db
      .query<{ id: string }, [string, string, string]>(
        `SELECT f.id FROM findings f
         JOIN reviews r ON r.id=f.review_id
         JOIN artifacts a ON a.id=r.artifact_id
         WHERE a.task_id=? AND a.contract_id=? AND a.kind=?
           AND f.severity IN ('blocker','major')
           AND NOT EXISTS (SELECT 1 FROM finding_resolutions fr WHERE fr.finding_id=f.id)
         LIMIT 1`,
      )
      .get(task.id, task.current_contract_id, artifact.kind);
    ensure(
      !unresolvedPrior,
      "MISSING_EVIDENCE",
      `Unresolved prior finding ${unresolvedPrior?.id ?? ""} blocks approval`,
      4,
    );

    if (artifact.kind === "work") {
      ensure(
        artifact.snapshot_id !== null,
        "INTERNAL",
        "Work artifact missing snapshot",
        9,
      );
      const snapshot = store.db
        .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
        .get(artifact.snapshot_id)!;
      ensure(
        observedHeadOid === snapshot.commit_oid,
        "STALE_SNAPSHOT",
        `Repository HEAD (${observedHeadOid ?? "unknown"}) no longer matches snapshot ${snapshot.commit_oid}`,
        5,
      );
      const mandatoryChecks = store.db
        .query<{ id: string; check_key: string }, [string]>(
          "SELECT id, check_key FROM acceptance_checks WHERE contract_id=? AND mandatory=1",
        )
        .all(task.current_contract_id);
      for (const mc of mandatoryChecks) {
        const passed = store.db
          .query<{ id: string }, [string, string, string]>(
            "SELECT id FROM check_runs WHERE work_artifact_id=? AND snapshot_id=? AND check_id=? AND status='passed' LIMIT 1",
          )
          .get(artifact.id, snapshot.id, mc.id);
        ensure(
          passed,
          "MISSING_EVIDENCE",
          `Mandatory check ${mc.check_key} has not passed on current snapshot`,
          4,
        );
      }
    }

    const stamp = utc();
    const reviewId = store.nextId("V", "reviews");
    store.db
      .query(
        "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,reviewer_agent_id,verdict,note,artifact_sha256,snapshot_id,created_at) VALUES (?,?,?,?,?,'approve',?,?,?,?)",
      )
      .run(
        reviewId,
        task.id,
        artifact.id,
        session.id,
        session.agent_id,
        note,
        artifact.body_sha256,
        artifact.snapshot_id,
        stamp,
      );

    let committedCount = 0;
    for (const sf of stagedOpen) {
      store.db
        .query(
          "INSERT INTO findings(id,review_id,severity,requirement_id,description,created_at) VALUES (?,?,?,?,?,?)",
        )
        .run(
          store.nextId("F", "findings"),
          reviewId,
          sf.severity,
          sf.requirement_id,
          sf.description,
          stamp,
        );
      store.db
        .query("UPDATE review_draft_findings SET status='committed' WHERE id=?")
        .run(sf.id);
      committedCount++;
    }

    const nextStage = artifact.kind === "plan" ? "building" : "verified";
    if (artifact.kind === "plan") {
      store.db
        .query(
          "UPDATE tasks SET current_plan_id=?,current_work_id=NULL,stage='building',version=version+1,updated_at=? WHERE id=?",
        )
        .run(artifact.id, stamp, task.id);
    } else {
      store.db
        .query(
          "UPDATE tasks SET stage='verified',version=version+1,updated_at=? WHERE id=?",
        )
        .run(stamp, task.id);
    }
    queueRoleHandoffNotice(store, {
      taskId: task.id,
      fromSessionId: session.id,
      nextStage,
      body:
        artifact.kind === "plan"
          ? `Plan approved (${artifact.id}); ready for building.`
          : `Work approved (${artifact.id}); ready for delivery.`,
      now: stamp,
    });

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "review.approved",
      {
        reviewId,
        artifactId: artifact.id,
        kind: artifact.kind,
        nextStage,
      },
      stamp,
    );

    const updatedTask = getTaskChecked(store, task.id);
    const outputText = `OK review=${reviewId} task=${task.id} stage=${updatedTask.stage} version=${updatedTask.version}`;
    saveIdempotencyRecord(store, {
      sessionId: session.id,
      operation: "review.approve",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      review: store.db
        .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
        .get(reviewId)!,
      task: updatedTask,
      findingsCommitted: committedCount,
    };
  });
}

export function reviewReject(
  store: Store,
  input: {
    artifactId: string;
    note: string;
    expectedVersion: number;
    session: string;
    key?: string;
  },
): ReviewSubmitResult {
  const artifactId = identifier(input.artifactId, "artifact");
  const note = nonempty(input.note, "review note", 4000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const sessionId = identifier(input.session, "session");
  const payload = {
    operation: "review.reject",
    artifactId,
    expectedVersion: expectedVer,
    note,
  };

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "review.reject",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const rid = extractField(replay.outputText, "review") ?? "";
      const tid = extractField(replay.outputText, "task") ?? "";
      const fStr = extractField(replay.outputText, "findings");
      return {
        replayed: true,
        outputText: replay.outputText,
        review: store.db
          .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
          .get(rid)!,
        task: getTaskChecked(store, tid),
        findingsCommitted: fStr ? Number(fStr) : 0,
      };
    }

    const session = getSessionChecked(store, sessionId);
    const artifact = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(artifactId);
    ensure(artifact, "NOT_FOUND", `Artifact ${artifactId} not found`, 3);
    ensure(
      artifact.kind === "plan" || artifact.kind === "work",
      "INVALID_INPUT",
      "Only plan or work artifacts can be reviewed",
      2,
    );

    const task = getTaskChecked(store, artifact.task_id);
    assertDependenciesSatisfied(store, task.id, "approve review");
    requireActiveRole(store, task.id, session.id, "judge");
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    if (task.version !== expectedVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedVer} actual=${task.version}`,
        5,
      );
    }

    const expectedStage =
      artifact.kind === "plan" ? "plan_review" : "work_review";
    ensure(
      task.stage === expectedStage,
      "WRONG_STAGE",
      `Cannot reject ${artifact.kind} in stage ${task.stage}`,
      4,
    );
    ensure(
      artifact.contract_id === task.current_contract_id,
      "STALE_ARTIFACT",
      "Artifact belongs to an older contract revision",
      5,
    );
    if (artifact.kind === "work") {
      ensure(
        artifact.id === task.current_work_id,
        "STALE_ARTIFACT",
        `Work artifact ${artifact.id} is superseded`,
        5,
      );
    } else {
      const latestPlan = latestPlanForTask(store, task.id);
      ensure(
        latestPlan && artifact.id === latestPlan.id,
        "STALE_ARTIFACT",
        `Plan artifact ${artifact.id} is superseded`,
        5,
      );
    }

    const authorSession = store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(artifact.created_by_session_id)!;
    ensure(
      session.agent_id !== authorSession.agent_id,
      "ROLE_DENIED",
      "Reviewer agent must be distinct from artifact author agent",
      6,
    );

    const stamp = utc();
    const reviewId = store.nextId("V", "reviews");
    store.db
      .query(
        "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,reviewer_agent_id,verdict,note,artifact_sha256,snapshot_id,created_at) VALUES (?,?,?,?,?,'reject',?,?,?,?)",
      )
      .run(
        reviewId,
        task.id,
        artifact.id,
        session.id,
        session.agent_id,
        note,
        artifact.body_sha256,
        artifact.snapshot_id,
        stamp,
      );

    const stagedOpen = store.db
      .query<ReviewDraftFindingRow, [string, string]>(
        "SELECT * FROM review_draft_findings WHERE artifact_id=? AND reviewer_session_id=? AND status='open' ORDER BY created_at, id",
      )
      .all(artifact.id, session.id);

    let committedCount = 0;
    const findingPreviews: string[] = [];
    if (stagedOpen.length > 0) {
      for (const sf of stagedOpen) {
        store.db
          .query(
            "INSERT INTO findings(id,review_id,severity,requirement_id,description,created_at) VALUES (?,?,?,?,?,?)",
          )
          .run(
            store.nextId("F", "findings"),
            reviewId,
            sf.severity,
            sf.requirement_id,
            sf.description,
            stamp,
          );
        store.db
          .query(
            "UPDATE review_draft_findings SET status='committed' WHERE id=?",
          )
          .run(sf.id);
        if (findingPreviews.length < 2) {
          findingPreviews.push(
            `[${sf.severity}] ${preview(sf.description, 60)}`,
          );
        }
        committedCount++;
      }
    } else {
      store.db
        .query(
          "INSERT INTO findings(id,review_id,severity,requirement_id,description,created_at) VALUES (?,?,'major',NULL,?,?)",
        )
        .run(store.nextId("F", "findings"), reviewId, note, stamp);
      findingPreviews.push(`[major] ${preview(note, 80)}`);
      committedCount = 1;
    }

    const nextStage = artifact.kind === "plan" ? "planning" : "building";
    store.db
      .query(
        "UPDATE tasks SET stage=?,version=version+1,updated_at=? WHERE id=?",
      )
      .run(nextStage, stamp, task.id);
    const extraFindings =
      committedCount > findingPreviews.length
        ? ` (+${committedCount - findingPreviews.length} more)`
        : "";
    const detailSummary =
      findingPreviews.length > 0
        ? `: ${findingPreviews.join("; ")}${extraFindings}`
        : "; revisions requested.";
    queueRoleHandoffNotice(store, {
      taskId: task.id,
      fromSessionId: session.id,
      nextStage,
      body: preview(
        `${artifact.kind === "plan" ? "Plan" : "Work"} rejected (${artifact.id})${detailSummary}`,
        220,
      ),
      now: stamp,
    });

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "review.rejected",
      {
        reviewId,
        artifactId: artifact.id,
        kind: artifact.kind,
        nextStage,
        findings: committedCount,
      },
      stamp,
    );

    const updatedTask = getTaskChecked(store, task.id);
    const outputText = `OK review=${reviewId} task=${task.id} stage=${updatedTask.stage} version=${updatedTask.version} findings=${committedCount}`;
    saveIdempotencyRecord(store, {
      sessionId: session.id,
      operation: "review.reject",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      review: store.db
        .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
        .get(reviewId)!,
      task: updatedTask,
      findingsCommitted: committedCount,
    };
  });
}

export type DeliverTaskResult = {
  replayed: boolean;
  outputText: string;
  delivery: DeliveryRecordRow;
  task: TaskRow;
};

export function deliverTask(
  store: Store,
  input: {
    task: string;
    kind: string;
    ref: string;
    note: string;
    expectedVersion: number;
    session?: string;
    key?: string;
  },
): DeliverTaskResult {
  const taskId = identifier(input.task, "task");
  const kind = deliveryKind(input.kind);
  const targetRef = nonempty(input.ref, "target ref", 500);
  const note = nonempty(input.note, "delivery note", 2000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const sessionId = identifier(input.session ?? OPERATOR_SESSION, "session");
  const payload = {
    operation: "task.deliver",
    task: taskId,
    expectedVersion: expectedVer,
    kind,
    ref: targetRef,
    note,
  };

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "task.deliver",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const dlid = extractField(replay.outputText, "delivery") ?? "";
      return {
        replayed: true,
        outputText: replay.outputText,
        delivery: store.db
          .query<DeliveryRecordRow, [string]>(
            "SELECT * FROM delivery_records WHERE id=?",
          )
          .get(dlid)!,
        task: getTaskChecked(store, taskId),
      };
    }

    ensure(
      sessionId === OPERATOR_SESSION,
      "ROLE_DENIED",
      "Only local operator can deliver verified tasks",
      6,
    );
    const task = getTaskChecked(store, taskId);
    assertDependenciesSatisfied(store, task.id, "submit work");
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    if (task.version !== expectedVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedVer} actual=${task.version}`,
        5,
      );
    }
    ensure(
      task.stage === "verified",
      "WRONG_STAGE",
      `Cannot deliver task in stage ${task.stage}`,
      4,
    );

    let commitOid: string | null = null;
    if (task.current_work_id) {
      const work = store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(task.current_work_id);
      if (work?.snapshot_id) {
        const snap = store.db
          .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
          .get(work.snapshot_id);
        commitOid = snap?.commit_oid ?? null;
      }
    }

    const stamp = utc();
    const deliveryId = store.nextId("DL", "delivery_records");
    store.db
      .query(
        "INSERT INTO delivery_records(id,task_id,work_artifact_id,delivered_by_session_id,kind,target_ref,commit_oid,note,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        deliveryId,
        task.id,
        task.current_work_id,
        OPERATOR_SESSION,
        kind,
        targetRef,
        commitOid,
        note,
        stamp,
      );
    store.db
      .query(
        "UPDATE tasks SET stage='delivered',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, task.id);
    appendEvent(
      store,
      task.id,
      OPERATOR_SESSION,
      "task.delivered",
      {
        deliveryId,
        kind,
        targetRef,
        commitOid,
      },
      stamp,
    );

    const updatedTask = getTaskChecked(store, task.id);
    const outputText = `OK delivery=${deliveryId} task=${task.id} stage=delivered version=${updatedTask.version}`;
    saveIdempotencyRecord(store, {
      sessionId: OPERATOR_SESSION,
      operation: "task.deliver",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      delivery: store.db
        .query<DeliveryRecordRow, [string]>(
          "SELECT * FROM delivery_records WHERE id=?",
        )
        .get(deliveryId)!,
      task: updatedTask,
    };
  });
}

/**
 * Waive distinct-agent work review for evidence-only/decode-only slices.
 * Allowed ONLY from `work_review` when all mandatory checks have passed.
 */
export function waiveReview(
  store: Store,
  input: {
    task: string;
    reason: string;
    expectedVersion: number;
    session: string;
  },
): TaskRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const reason = nonempty(input.reason, "waive-review reason", 500);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");

  return store.write(() => {
    ensure(
      sessionId === OPERATOR_SESSION,
      "ROLE_DENIED",
      "Only local operator can waive work review",
      6,
    );
    const task = getTaskChecked(store, taskId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    if (task.version !== expectedVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedVer} actual=${task.version}`,
        5,
      );
    }
    ensure(
      task.stage === "work_review",
      "WRONG_STAGE",
      `Cannot waive review in stage ${task.stage} (expected work_review)`,
      4,
    );
    ensure(
      task.current_work_id !== null && task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no current work submission to verify",
      4,
    );
    const work = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(task.current_work_id);
    ensure(
      work && work.snapshot_id !== null,
      "INTERNAL",
      "Missing work snapshot",
      9,
    );
    ensure(
      allMandatoryChecksPassed(
        store,
        task.current_contract_id,
        work.id,
        work.snapshot_id,
      ),
      "WRONG_STAGE",
      "Cannot waive review before all mandatory checks pass",
      4,
    );
    const stamp = utc();
    store.db
      .query(
        "UPDATE tasks SET stage='verified',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, task.id);
    appendEvent(
      store,
      task.id,
      sessionId,
      "review.waived",
      {
        reason,
        workId: work.id,
        contractId: task.current_contract_id,
      },
      stamp,
    );
    return getTaskChecked(store, task.id);
  });
}

export function getTaskPatchNextContext(
  store: Store,
  task: TaskRow,
): {
  failedRun: (CheckRunRow & { check_key: string }) | null;
  pendingChecks: Array<{ check_key: string; status: string }>;
  staleRuns: number;
  latestRejectReview: ReviewRow | null;
  unresolvedFindings: FindingRow[];
  mandatoryPassed: number;
  mandatoryTotal: number;
} {
  let failedRun: (CheckRunRow & { check_key: string }) | null = null;
  const pendingChecks: Array<{ check_key: string; status: string }> = [];
  let staleRuns = 0;
  let mandatoryPassed = 0;
  let mandatoryTotal = 0;

  if (task.current_contract_id && task.current_work_id) {
    const now = utc();
    const staleRow = store.db
      .query<{ cnt: number }, [string, string]>(
        "SELECT count(*) AS cnt FROM check_runs WHERE task_id=? AND status='running' AND lease_expires_at <= ?",
      )
      .get(task.id, now);
    staleRuns = staleRow?.cnt ?? 0;

    const checks = store.db
      .query<AcceptanceCheckRow, [string]>(
        "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY check_key",
      )
      .all(task.current_contract_id);

    for (const c of checks) {
      if (c.mandatory === 1) mandatoryTotal++;
      const latest = store.db
        .query<CheckRunRow, [string, string]>(
          "SELECT * FROM check_runs WHERE work_artifact_id=? AND check_id=? ORDER BY attempt DESC LIMIT 1",
        )
        .get(task.current_work_id, c.id);
      if (latest?.status === "passed") {
        if (c.mandatory === 1) mandatoryPassed++;
      } else {
        const st = latest?.status ?? "queued";
        pendingChecks.push({ check_key: c.check_key, status: st });
        if (
          !failedRun &&
          latest &&
          (latest.status === "failed" ||
            latest.status === "timed_out" ||
            latest.status === "infra_error")
        ) {
          failedRun = { ...latest, check_key: c.check_key };
        }
      }
    }
  }

  const latestRejectReview = store.db
    .query<ReviewRow, [string]>(
      "SELECT * FROM reviews WHERE task_id=? AND verdict='reject' ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(task.id);

  const unresolvedFindings = task.current_contract_id
    ? store.db
        .query<FindingRow, [string, string]>(
          `SELECT f.* FROM findings f
           JOIN reviews r ON r.id=f.review_id
           JOIN artifacts a ON a.id=r.artifact_id
           WHERE a.task_id=? AND a.contract_id=?
             AND f.severity IN ('blocker','major')
             AND NOT EXISTS (SELECT 1 FROM finding_resolutions fr WHERE fr.finding_id=f.id)
           ORDER BY f.created_at DESC, f.id`,
        )
        .all(task.id, task.current_contract_id)
    : [];

  return {
    failedRun,
    pendingChecks,
    staleRuns,
    latestRejectReview,
    unresolvedFindings,
    mandatoryPassed,
    mandatoryTotal,
  };
}
