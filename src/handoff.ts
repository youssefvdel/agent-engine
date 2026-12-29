import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { formatTaskNext } from "./cli_workflow.ts";
import { OPERATOR_SESSION, utc, type Store } from "./db.ts";
import type { Engine } from "./engine.ts";
import { ensure } from "./errors.ts";
import type { EventRow, InboxRow } from "./model.ts";
import {
  recordObjectRow,
  verifyObjectFile,
  writeObjectBlob,
} from "./objects.ts";
import { categoryForStage, roleCategoryToInternal } from "./role_queues.ts";
import { identifier, nonempty, preview, role } from "./validation.ts";
import { touchSession } from "./workflow_common.ts";

export const MAX_SUMMARY_LENGTH = 12_000;
const MAX_MESSAGE_FILES = 10;
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const BRIEF_MAX_LINES = 40;
const BRIEF_SUMMARY_CHARS = 1200;
const BRIEF_MSG_CHARS = 400;

export type FindingEntry = {
  id: string;
  source: "draft" | "sealed";
  artifactId: string;
  severity: string;
  reqKey: string | null;
  status: string;
  text: string;
  resolution: string | null;
  resolvingArtifactId: string | null;
};

export function collectFindings(
  store: Store,
  targetId: string,
): { taskId: string; artifactId: string | null; items: FindingEntry[] } {
  const cleanId = identifier(targetId, "task or artifact id");
  let taskId: string;
  let artifactId: string | null = null;

  if (cleanId.startsWith("T-")) {
    const task = store.db
      .query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id=?")
      .get(cleanId);
    ensure(task, "NOT_FOUND", `Task ${cleanId} not found`, 3);
    taskId = task.id;
  } else {
    const art = store.db
      .query<{ id: string; task_id: string }, [string]>(
        "SELECT id, task_id FROM artifacts WHERE id=?",
      )
      .get(cleanId);
    ensure(art, "NOT_FOUND", `Artifact ${cleanId} not found`, 3);
    taskId = art.task_id;
    artifactId = art.id;
  }

  const items: FindingEntry[] = [];

  // Staged (draft) findings
  const draftRows = artifactId
    ? store.db
        .query<
          {
            id: string;
            artifact_id: string;
            severity: string;
            req_key: string | null;
            status: string;
            description: string;
          },
          [string]
        >(
          `SELECT rdf.id, rdf.artifact_id, rdf.severity, req.req_key, rdf.status, rdf.description
           FROM review_draft_findings rdf
           LEFT JOIN requirements req ON req.id=rdf.requirement_id
           WHERE rdf.artifact_id=?
           ORDER BY rdf.id`,
        )
        .all(artifactId)
    : store.db
        .query<
          {
            id: string;
            artifact_id: string;
            severity: string;
            req_key: string | null;
            status: string;
            description: string;
          },
          [string]
        >(
          `SELECT rdf.id, rdf.artifact_id, rdf.severity, req.req_key, rdf.status, rdf.description
           FROM review_draft_findings rdf
           LEFT JOIN requirements req ON req.id=rdf.requirement_id
           WHERE rdf.task_id=? AND rdf.status='open'
           ORDER BY rdf.id`,
        )
        .all(taskId);
  for (const r of draftRows) {
    items.push({
      id: r.id,
      source: "draft",
      artifactId: r.artifact_id,
      severity: r.severity,
      reqKey: r.req_key,
      status: r.status,
      text: r.description,
      resolution: null,
      resolvingArtifactId: null,
    });
  }

  // Sealed findings + latest resolution if any
  const sealedRows = artifactId
    ? store.db
        .query<
          {
            id: string;
            artifact_id: string;
            severity: string;
            req_key: string | null;
            description: string;
            resolution: string | null;
            resolving_artifact_id: string | null;
          },
          [string]
        >(
          `SELECT f.id, r.artifact_id, f.severity, req.req_key, f.description,
                  fr.resolution, fr.resolving_artifact_id
           FROM findings f
           JOIN reviews r ON r.id=f.review_id
           LEFT JOIN requirements req ON req.id=f.requirement_id
           LEFT JOIN finding_resolutions fr ON fr.finding_id=f.id
           WHERE r.artifact_id=?
           ORDER BY f.id`,
        )
        .all(artifactId)
    : store.db
        .query<
          {
            id: string;
            artifact_id: string;
            severity: string;
            req_key: string | null;
            description: string;
            resolution: string | null;
            resolving_artifact_id: string | null;
          },
          [string]
        >(
          `SELECT f.id, r.artifact_id, f.severity, req.req_key, f.description,
                  fr.resolution, fr.resolving_artifact_id
           FROM findings f
           JOIN reviews r ON r.id=f.review_id
           LEFT JOIN requirements req ON req.id=f.requirement_id
           LEFT JOIN finding_resolutions fr ON fr.finding_id=f.id
           WHERE r.task_id=?
           ORDER BY f.id`,
        )
        .all(taskId);
  for (const r of sealedRows) {
    items.push({
      id: r.id,
      source: "sealed",
      artifactId: r.artifact_id,
      severity: r.severity,
      reqKey: r.req_key,
      status: r.resolution ? "resolved" : "open",
      text: r.description,
      resolution: r.resolution,
      resolvingArtifactId: r.resolving_artifact_id,
    });
  }

  return { taskId, artifactId, items };
}

export function formatFindingsText(items: FindingEntry[]): string {
  if (items.length === 0) return "EMPTY findings";
  const lines: string[] = [];
  for (const f of items) {
    const reqPart = f.reqKey ? ` req=${f.reqKey}` : "";
    const resPart = f.resolution
      ? ` resolved=${f.resolution}(${f.resolvingArtifactId ?? "-"})`
      : "";
    lines.push(
      `FINDING ${f.id} [${f.severity}] source=${f.source} status=${f.status} artifact=${f.artifactId}${reqPart}${resPart}`,
    );
    lines.push(`  ${f.text}`);
  }
  return lines.join("\n");
}

export function resolveRoleRecipient(
  store: Store,
  taskId: string,
  roleSpec: string,
): string {
  const rawRole = roleSpec.slice("role:".length).trim();
  const targetRole = role(rawRole);
  const row = store.db
    .query<{ session_id: string }, [string, string]>(
      `SELECT session_id FROM assignments
       WHERE task_id=? AND role=? AND status IN ('active','offered')
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(identifier(taskId, "task"), targetRole);
  ensure(
    row,
    "NOT_FOUND",
    `No active or offered ${targetRole} session on task ${taskId}`,
    3,
  );
  return row.session_id;
}

export function attachMessageFiles(
  store: Store,
  filePaths: string[],
): Array<{ name: string; sha256: string; byteSize: number }> {
  if (filePaths.length === 0) return [];
  ensure(
    filePaths.length <= MAX_MESSAGE_FILES,
    "INVALID_INPUT",
    `At most ${MAX_MESSAGE_FILES} attachments per call`,
    2,
  );
  const staged = filePaths.map((raw) => {
    const full = resolve(nonempty(raw, "attachment path", 2048));
    ensure(existsSync(full), "NOT_FOUND", `Attachment not found: ${raw}`, 3);
    const st = statSync(full);
    ensure(st.isFile(), "INVALID_INPUT", `Attachment is not a file: ${raw}`, 2);
    ensure(
      st.size <= MAX_ATTACHMENT_BYTES,
      "INVALID_INPUT",
      `Attachment exceeds 16 MiB: ${raw}`,
      2,
    );
    const buf = readFileSync(full);
    const meta = writeObjectBlob(
      store.directory,
      buf,
      "application/octet-stream",
      0,
    );
    return { name: basename(full), meta };
  });
  return store.write(() =>
    staged.map(({ name, meta }) => {
      recordObjectRow(store.db, meta);
      return { name, sha256: meta.sha256, byteSize: meta.byteSize };
    }),
  );
}

export function exportObjectToFile(
  store: Store,
  sha256: string,
  outPath: string,
): { sha256: string; outPath: string; byteSize: number } {
  const row = store.db
    .query<
      {
        sha256: string;
        byte_size: number;
        media_type: string;
        logical_relative_path: string;
        redacted: number;
        created_at: string;
      },
      [string]
    >("SELECT * FROM objects WHERE sha256=?")
    .get(sha256);
  ensure(row, "NOT_FOUND", `Object ${sha256.slice(0, 12)} not found`, 3);
  const buf = verifyObjectFile(store.directory, row);
  const dest = resolve(nonempty(outPath, "out path", 2048));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, buf, { mode: 0o600 });
  return { sha256: row.sha256, outPath: dest, byteSize: buf.byteLength };
}

export type BriefPayload = {
  task: {
    id: string;
    projectId: string;
    title: string;
    goal: string;
    stage: string;
    lane: string;
    paused: number;
    version: number;
    role: string;
  };
  ids: {
    contract: string | null;
    plan: string | null;
    work: string | null;
    review: string | null;
  };
  requirements: Array<{
    key: string;
    mandatory: boolean;
    title: string;
  }>;
  checks: Array<{
    key: string;
    title: string;
    mandatory: boolean;
    status: string;
    runId: string | null;
    exitCode: number | null;
  }>;
  latestWork: {
    id: string;
    summary: string;
    nextStep: string | null;
    commitOid: string | null;
    changedFiles: string[];
    evidence: Array<{ path: string; sha256: string; byteSize: number }>;
  } | null;
  openFindings: FindingEntry[];
  unreadMessages: Array<{
    id: string;
    from: string;
    senderRef: string | null;
    taskId: string | null;
    body: string;
  }>;
  events: Array<{
    seq: number;
    type: string;
    actor: string | null;
    createdAt: string;
  }>;
  next: string;
};

export function buildBrief(
  engine: Engine,
  input: { taskId: string; sessionId?: string; since?: string },
): BriefPayload {
  const task = engine.task(input.taskId);
  if (input.sessionId && input.sessionId !== OPERATOR_SESSION) {
    const exists = engine.store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM sessions WHERE id=? AND status='active'",
      )
      .get(input.sessionId);
    if (exists) {
      engine.store.write(() => {
        touchSession(engine.store, input.sessionId!, utc());
      });
    }
  }
  const roleInfo = input.sessionId
    ? (() => {
        try {
          return engine.nextForCaller(task.id, input.sessionId);
        } catch {
          // Read-only brief must not silently lock/claim a role for observers (e.g. judge peeking at building).
          // Instead, resolve offered role or open stage role so fresh workers see the real NEXT command.
          const offered = engine.store.db
            .query<{ role: string }, [string, string]>(
              "SELECT role FROM assignments WHERE task_id=? AND session_id=? AND status='offered' LIMIT 1",
            )
            .get(task.id, input.sessionId);
          if (offered) {
            return {
              task,
              role: offered.role,
              sessionId: input.sessionId,
              label: `${offered.role}(offered)`,
            };
          }
          const stageCat = categoryForStage(task.stage);
          if (stageCat) {
            const stageRole = roleCategoryToInternal(stageCat);
            const holder = engine.store.db
              .query<{ session_id: string }, [string, string]>(
                "SELECT session_id FROM assignments WHERE task_id=? AND role=? AND status IN ('active','offered') LIMIT 1",
              )
              .get(task.id, stageRole);
            if (!holder) {
              return {
                task,
                role: stageRole,
                sessionId: input.sessionId,
                label: `${stageRole}(unclaimed)`,
              };
            }
          }
          return {
            task,
            role: "observer",
            sessionId: input.sessionId,
            label: "observer",
          };
        }
      })()
    : {
        task,
        role: "operator",
        sessionId: "S-operator",
        label: "operator",
      };
  const roleLabel = "label" in roleInfo ? roleInfo.label : roleInfo.role;

  const contract = engine.contractSummary(task.id);
  const requirements =
    contract.mode === "none"
      ? []
      : contract.reqs.map((r) => ({
          key: r.req_key,
          mandatory: r.mandatory === 1,
          title: r.title,
        }));

  const checkRows = task.current_contract_id
    ? engine.checkList({ task: task.id })
    : [];
  const checks = checkRows.map(({ check, latestRun }) => ({
    key: check.check_key,
    title: check.title,
    mandatory: check.mandatory === 1,
    status: latestRun?.status ?? "none",
    runId: latestRun?.id ?? null,
    exitCode: latestRun?.exit_code ?? null,
  }));

  const latestReview = engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM reviews WHERE task_id=? ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(task.id);

  let latestWork: BriefPayload["latestWork"] = null;
  if (task.current_work_id) {
    const art = engine.store.db
      .query<{ id: string; summary: string; body_json: string }, [string]>(
        "SELECT id, summary, body_json FROM artifacts WHERE id=?",
      )
      .get(task.current_work_id);
    if (art) {
      let fullSummary = art.summary;
      let nextStep: string | null = null;
      let commitOid: string | null = null;
      let changedFiles: string[] = [];
      const evidence: Array<{
        path: string;
        sha256: string;
        byteSize: number;
      }> = [];
      try {
        const body = JSON.parse(art.body_json) as {
          summary?: unknown;
          nextStep?: unknown;
          commitOid?: unknown;
          changedFiles?: unknown;
          evidence?: unknown;
        };
        if (typeof body.summary === "string") fullSummary = body.summary;
        if (typeof body.nextStep === "string") nextStep = body.nextStep;
        if (typeof body.commitOid === "string") commitOid = body.commitOid;
        if (Array.isArray(body.changedFiles)) {
          changedFiles = body.changedFiles.filter(
            (f): f is string => typeof f === "string",
          );
        }
        if (Array.isArray(body.evidence)) {
          for (const item of body.evidence) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (
              typeof rec.path === "string" &&
              typeof rec.sha256 === "string" &&
              typeof rec.byteSize === "number"
            ) {
              evidence.push({
                path: rec.path,
                sha256: rec.sha256,
                byteSize: rec.byteSize,
              });
            }
          }
        }
      } catch {
        // Ignore malformed legacy JSON.
      }
      latestWork = {
        id: art.id,
        summary: fullSummary,
        nextStep,
        commitOid,
        changedFiles,
        evidence,
      };
    }
  }

  const allFindings = collectFindings(engine.store, task.id).items;
  const openFindings = allFindings.filter((f) => f.status === "open");

  let unreadMessages: BriefPayload["unreadMessages"] = [];
  if (input.sessionId) {
    const items: InboxRow[] = engine.inboxPage(input.sessionId, 10).items;
    unreadMessages = items.map((m) => ({
      id: `M-${m.id}`,
      from: m.sender_session_id,
      senderRef: engine.sessionExternalRef(m.sender_session_id),
      taskId: m.task_id,
      body: m.body,
    }));
  }

  let eventRows: EventRow[];
  if (input.since !== undefined) {
    if (/^\d+$/.test(input.since)) {
      eventRows = engine.store.db
        .query<EventRow, [string, number]>(
          "SELECT * FROM events WHERE task_id=? AND seq > ? ORDER BY seq ASC LIMIT 10",
        )
        .all(task.id, Number(input.since));
    } else {
      eventRows = engine.store.db
        .query<EventRow, [string, string]>(
          "SELECT * FROM events WHERE task_id=? AND created_at > ? ORDER BY seq ASC LIMIT 10",
        )
        .all(task.id, input.since);
    }
  } else {
    eventRows = engine.timelinePage(task.id, 3).items;
  }

  const next = formatTaskNext(engine, roleInfo);

  return {
    task: {
      id: task.id,
      projectId: task.project_id,
      title: task.title,
      goal: task.goal,
      stage: task.stage,
      lane: task.lane,
      paused: task.paused,
      version: task.version,
      role: roleLabel,
    },
    ids: {
      contract: task.current_contract_id,
      plan: task.current_plan_id,
      work: task.current_work_id,
      review: latestReview?.id ?? null,
    },
    requirements,
    checks,
    latestWork,
    openFindings,
    unreadMessages,
    events: eventRows.map((e) => ({
      seq: e.seq,
      type: e.type,
      actor: e.actor_session_id,
      createdAt: e.created_at,
    })),
    next,
  };
}

/**
 * Compact plain-text handoff brief (key=value, omits empty sections, hard cap <= 40 lines).
 */
export function formatBriefText(b: BriefPayload): string {
  const pausedPart = b.task.paused === 1 ? " PAUSED" : "";
  const idParts = [
    b.ids.contract ? `contract=${b.ids.contract}` : "",
    b.ids.plan ? `plan=${b.ids.plan}` : "",
    b.ids.work ? `work=${b.ids.work}` : "",
    b.ids.review ? `review=${b.ids.review}` : "",
  ].filter(Boolean);

  const head: string[] = [
    `BRIEF ${b.task.id} stage=${b.task.stage} lane=${b.task.lane} role=${b.task.role} v=${b.task.version}${pausedPart}`,
    `GOAL ${preview(b.task.goal, 200)}`,
  ];
  if (idParts.length > 0) head.push(`IDS ${idParts.join(" ")}`);

  if (b.requirements.length > 0) {
    const maxReqs = 6;
    const reqItems = b.requirements
      .slice(0, maxReqs)
      .map(
        (r) => `${r.key}${r.mandatory ? "" : "(opt)"}: ${preview(r.title, 70)}`,
      );
    const extra =
      b.requirements.length > maxReqs
        ? ` (+${b.requirements.length - maxReqs} more)`
        : "";
    head.push(`REQS ${reqItems.join(" | ")}${extra}`);
  }

  if (b.checks.length > 0) {
    const passed = b.checks.filter((c) => c.status === "passed").length;
    const summary = b.checks.map((c) => `${c.key}:${c.status}`).join(" ");
    head.push(`CHECKS ${passed}/${b.checks.length} ${summary}`);
  }

  if (b.latestWork) {
    const meta = [
      b.latestWork.id,
      b.latestWork.commitOid
        ? `commit=${b.latestWork.commitOid.slice(0, 12)}`
        : "",
      b.latestWork.changedFiles.length > 0
        ? `files=${b.latestWork.changedFiles.slice(0, 8).join(",")}${b.latestWork.changedFiles.length > 8 ? `(+${b.latestWork.changedFiles.length - 8})` : ""}`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    head.push(`WORK ${meta}`);
    head.push(`SUMMARY ${preview(b.latestWork.summary, BRIEF_SUMMARY_CHARS)}`);
    if (b.latestWork.nextStep) {
      head.push(`NEXT_STEP ${preview(b.latestWork.nextStep, 2000)}`);
    }
    for (const ev of b.latestWork.evidence.slice(0, 4)) {
      head.push(
        `EVIDENCE ${ev.path} sha=${ev.sha256.slice(0, 12)} bytes=${ev.byteSize}`,
      );
    }
  }

  // Reserve space for the final NEXT line(s) so total <= BRIEF_MAX_LINES.
  const nextLines = b.next
    .split("\n")
    .filter(
      (l) =>
        l.startsWith("NEXT ") ||
        l.startsWith("DO ") ||
        l.startsWith("FIX ") ||
        l.startsWith("WAIT ") ||
        l.startsWith("DONE "),
    );
  const footer =
    nextLines.length > 0
      ? nextLines.slice(-2)
      : [b.next.split("\n").pop() ?? ""].filter(Boolean);

  const body: string[] = [];
  if (b.openFindings.length > 0) {
    body.push(`FINDINGS_OPEN ${b.openFindings.length}`);
    for (const f of b.openFindings) {
      const reqPart = f.reqKey ? ` ${f.reqKey}` : "";
      body.push(`  ${f.id} ${f.severity}${reqPart}: ${preview(f.text, 140)}`);
    }
  }

  if (b.unreadMessages.length > 0) {
    body.push(`UNREAD ${b.unreadMessages.length}`);
    for (const m of b.unreadMessages) {
      const refPart = m.senderRef ? `(${m.senderRef})` : "";
      body.push(
        `  ${m.id} ${m.from}${refPart}: ${preview(m.body, BRIEF_MSG_CHARS)}`,
      );
    }
  }

  if (b.events.length > 0) {
    body.push(
      `EVENTS ${b.events.map((e) => `E-${e.seq}:${e.type}`).join(" ")}`,
    );
  }

  const budget = Math.max(0, BRIEF_MAX_LINES - head.length - footer.length);
  const trimmedBody =
    body.length > budget
      ? [
          ...body.slice(0, Math.max(0, budget - 1)),
          `(+${body.length - (budget - 1)} more lines)`,
        ]
      : body;

  return [...head, ...trimmedBody, ...footer].join("\n");
}
