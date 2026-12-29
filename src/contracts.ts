import { OPERATOR_SESSION, digest, utc, type Store } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { queueRoleHandoffNotice } from "./role_queues.ts";
import type {
  AcceptanceCheckRow,
  ContractDraftCheckRow,
  ContractDraftReqRow,
  ContractDraftRow,
  ContractRow,
  RequirementRow,
  SessionRow,
  TaskRow,
} from "./model.ts";
import {
  applyTextEdit,
  checkArgv,
  identifier,
  keyName,
  nonempty,
  nonnegativeInteger,
  relativeCwd,
} from "./validation.ts";
import {
  appendEvent,
  getSessionChecked,
  getTaskChecked,
  requireActiveRole,
  requireAnyActiveAssignment,
  touchSession,
} from "./workflow_common.ts";

const TERMINAL_STAGES = new Set(["canceled", "delivered"]);

function requireContractEditor(
  store: Store,
  taskId: string,
  sessionId: string,
): SessionRow {
  const s = getSessionChecked(store, sessionId);
  if (s.id === OPERATOR_SESSION) return s;
  const assignment = requireAnyActiveAssignment(store, taskId, s.id);
  ensure(
    assignment.role === "orchestrator" || assignment.role === "planner",
    "ROLE_DENIED",
    "Only operator, orchestrator, or planner can edit contracts",
    6,
  );
  return s;
}

function activeContractDraft(
  store: Store,
  taskId: string,
): ContractDraftRow | null {
  return store.db
    .query<ContractDraftRow, [string]>(
      "SELECT * FROM contract_drafts WHERE task_id=? AND status='editing'",
    )
    .get(taskId);
}

function requireEditableDraft(
  store: Store,
  taskId: string,
  expectedDraftVersion?: number,
): ContractDraftRow {
  const draft = activeContractDraft(store, taskId);
  ensure(
    draft,
    "NOT_FOUND",
    `No active contract draft for task ${taskId}; run 'contract start'`,
    3,
  );
  if (expectedDraftVersion !== undefined) {
    const expected = nonnegativeInteger(
      expectedDraftVersion,
      "if-draft-version",
    );
    if (draft.version !== expected) {
      throw new BitDeskError(
        "STALE_DRAFT",
        `draft=${draft.id} expected=${expected} actual=${draft.version}`,
        5,
      );
    }
  }
  return draft;
}

export function startContractDraft(
  store: Store,
  input: {
    task: string;
    session: string;
    waiveResearchReason?: string;
    revise?: boolean;
    expectedVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const waiver =
    input.waiveResearchReason === undefined
      ? null
      : nonempty(input.waiveResearchReason, "waive-research reason", 500);
  const revise = input.revise === true;
  const expectedTaskVer = revise
    ? (() => {
        ensure(
          input.expectedVersion !== undefined,
          "USAGE",
          "--revise requires --if-version",
          2,
        );
        return nonnegativeInteger(input.expectedVersion, "if-version");
      })()
    : undefined;

  return store.write(() => {
    const task = getTaskChecked(store, taskId);
    let session: SessionRow;
    if (revise) {
      session = getSessionChecked(store, sessionId);
      if (session.id !== OPERATOR_SESSION) {
        requireActiveRole(store, taskId, session.id, "orchestrator");
      }
      if (task.version !== expectedTaskVer!) {
        throw new BitDeskError(
          "VERSION_CONFLICT",
          `task=${task.id} expected=${expectedTaskVer} actual=${task.version}`,
          5,
        );
      }
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      ensure(
        !TERMINAL_STAGES.has(task.stage),
        "WRONG_STAGE",
        `Cannot revise contract in terminal stage ${task.stage}`,
        4,
      );
      ensure(
        task.stage !== "draft" && task.current_contract_id !== null,
        "WRONG_STAGE",
        "Cannot revise contract before initial contract is sealed",
        4,
      );
    } else {
      session = requireContractEditor(store, taskId, sessionId);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      ensure(
        task.stage === "draft",
        "WRONG_STAGE",
        `Cannot start contract draft in stage ${task.stage}`,
        4,
      );
    }
    ensure(
      !activeContractDraft(store, task.id),
      "ALREADY_EXISTS",
      `Task ${task.id} already has an editing contract draft`,
      4,
    );
    const draftId = store.nextId("CD", "contract_drafts");
    const stamp = utc();
    store.db
      .query(
        "INSERT INTO contract_drafts(id,task_id,owner_session_id,status,version,goal,research_waived,waiver_reason,created_at,updated_at) VALUES (?,?,?,'editing',0,?,?,?,?,?)",
      )
      .run(
        draftId,
        task.id,
        session.id,
        task.goal,
        waiver ? 1 : 0,
        waiver,
        stamp,
        stamp,
      );
    if (revise) {
      store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, task.id);
    }
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      revise ? "contract.revision_started" : "contract.draft_started",
      {
        draftId,
        revise,
        researchWaived: waiver !== null,
      },
      stamp,
    );
    return activeContractDraft(store, task.id)!;
  });
}

export function addContractRequirement(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    title: string;
    detail: string;
    mandatory?: boolean;
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const reqKey = keyName(input.key, "requirement key");
  const title = nonempty(input.title, "requirement title", 200);
  const detail = nonempty(input.detail, "requirement detail", 4000);
  const mandatory = input.mandatory === false ? 0 : 1;
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const existing = store.db
      .query<{ req_key: string }, [string, string]>(
        "SELECT req_key FROM contract_draft_reqs WHERE draft_id=? AND req_key=?",
      )
      .get(draft.id, reqKey);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Requirement ${reqKey} already exists in draft ${draft.id}`,
        4,
      );
    }
    const stamp = utc();
    store.db
      .query(
        "INSERT INTO contract_draft_reqs(draft_id,req_key,title,detail,mandatory) VALUES (?,?,?,?,?)",
      )
      .run(draft.id, reqKey, title, detail, mandatory);
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.req_added",
      { draftId: draft.id, reqKey, mandatory: mandatory === 1 },
      stamp,
    );
    return activeContractDraft(store, task.id)!;
  });
}

export function removeContractRequirement(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const reqKey = keyName(input.key, "requirement key");
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const removed = store.db
      .query("DELETE FROM contract_draft_reqs WHERE draft_id=? AND req_key=?")
      .run(draft.id, reqKey);
    ensure(
      removed.changes > 0,
      "NOT_FOUND",
      `Requirement ${reqKey} not found in draft ${draft.id}`,
      3,
    );
    const stamp = utc();
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.req_removed",
      { draftId: draft.id, reqKey },
      stamp,
    );
    return activeContractDraft(store, task.id)!;
  });
}

export function addContractCheck(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    title: string;
    argv: string[];
    reqKeys: string[];
    cwd?: string;
    timeoutSec?: number;
    mandatory?: boolean;
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const checkKey = keyName(input.key, "check key");
  const title = nonempty(input.title, "check title", 200);
  const argv = checkArgv(input.argv);
  const cwd = relativeCwd(input.cwd);
  const timeoutSec =
    input.timeoutSec === undefined
      ? 0
      : nonnegativeInteger(input.timeoutSec, "timeout");
  const reqKeys = Array.from(
    new Set(input.reqKeys.map((k) => keyName(k, "requirement key"))),
  ).sort();
  ensure(
    reqKeys.length > 0,
    "INVALID_INPUT",
    "check must link at least one requirement via --reqs",
    2,
  );
  const mandatory = input.mandatory === false ? 0 : 1;
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const existing = store.db
      .query<{ check_key: string }, [string, string]>(
        "SELECT check_key FROM contract_draft_checks WHERE draft_id=? AND check_key=?",
      )
      .get(draft.id, checkKey);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Check ${checkKey} already exists in draft ${draft.id}`,
        4,
      );
    }
    const reqRows = store.db
      .query<{ req_key: string }, [string]>(
        "SELECT req_key FROM contract_draft_reqs WHERE draft_id=?",
      )
      .all(draft.id);
    const knownReqs = new Set(reqRows.map((r) => r.req_key));
    for (const rk of reqKeys) {
      if (!knownReqs.has(rk)) {
        throw new BitDeskError(
          "NOT_FOUND",
          `Unknown requirement key ${rk} in draft ${draft.id}`,
          3,
        );
      }
    }
    const stamp = utc();
    store.db
      .query(
        "INSERT INTO contract_draft_checks(draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        draft.id,
        checkKey,
        title,
        JSON.stringify(argv),
        cwd,
        timeoutSec,
        mandatory,
        JSON.stringify(reqKeys),
      );
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.check_added",
      {
        draftId: draft.id,
        checkKey,
        reqKeys,
        mandatory: mandatory === 1,
      },
      stamp,
    );
    return activeContractDraft(store, task.id)!;
  });
}

export function removeContractCheck(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const checkKey = keyName(input.key, "check key");
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const removed = store.db
      .query(
        "DELETE FROM contract_draft_checks WHERE draft_id=? AND check_key=?",
      )
      .run(draft.id, checkKey);
    ensure(
      removed.changes > 0,
      "NOT_FOUND",
      `Check ${checkKey} not found in draft ${draft.id}`,
      3,
    );
    const stamp = utc();
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.check_removed",
      { draftId: draft.id, checkKey },
      stamp,
    );
    return activeContractDraft(store, task.id)!;
  });
}

export function sealContract(
  store: Store,
  input: {
    task: string;
    session: string;
    expectedDraftVersion: number;
    expectedVersion: number;
  },
): { contract: ContractRow; task: TaskRow } {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const expectedTaskVer = nonnegativeInteger(
    input.expectedVersion,
    "if-version",
  );
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    if (task.version !== expectedTaskVer) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expectedTaskVer} actual=${task.version}`,
        5,
      );
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      !TERMINAL_STAGES.has(task.stage),
      "WRONG_STAGE",
      `Cannot seal contract in terminal stage ${task.stage}`,
      4,
    );
    ensure(
      task.stage === "draft" || task.current_contract_id !== null,
      "WRONG_STAGE",
      `Cannot seal contract in stage ${task.stage}`,
      4,
    );
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const reqs = store.db
      .query<ContractDraftReqRow, [string]>(
        "SELECT * FROM contract_draft_reqs WHERE draft_id=? ORDER BY req_key",
      )
      .all(draft.id);
    ensure(
      reqs.length > 0,
      "INVALID_INPUT",
      "Contract must define at least one requirement before sealing",
      2,
    );
    const checks = store.db
      .query<ContractDraftCheckRow, [string]>(
        "SELECT * FROM contract_draft_checks WHERE draft_id=? ORDER BY check_key",
      )
      .all(draft.id);
    const reqKeySet = new Set(reqs.map((r) => r.req_key));
    const coveredMandatory = new Set<string>();
    const parsedChecks = checks.map((c) => {
      const rawArgv: unknown = JSON.parse(c.argv_json);
      if (
        !Array.isArray(rawArgv) ||
        !rawArgv.every((item): item is string => typeof item === "string")
      ) {
        throw new BitDeskError(
          "INVALID_INPUT",
          `Check ${c.check_key} argv must be an array of strings`,
          2,
        );
      }
      const argv = checkArgv(rawArgv);
      const linkedRaw = JSON.parse(c.req_keys_json) as unknown;
      if (!Array.isArray(linkedRaw) || linkedRaw.length === 0) {
        throw new BitDeskError(
          "INVALID_INPUT",
          `Check ${c.check_key} has no linked requirements`,
          2,
        );
      }
      const linked = Array.from(
        new Set(linkedRaw.map((x) => keyName(x, "requirement key"))),
      ).sort();
      for (const rk of linked) {
        if (!reqKeySet.has(rk)) {
          throw new BitDeskError(
            "INVALID_INPUT",
            `Check ${c.check_key} links unknown requirement ${rk}`,
            2,
          );
        }
        if (c.mandatory === 1) coveredMandatory.add(rk);
      }
      const defSha = digest(
        JSON.stringify({
          argv,
          cwd: c.cwd_rel,
          timeoutSec: c.timeout_sec,
          mandatory: c.mandatory === 1,
        }),
      );
      return { row: c, argv, linked, defSha };
    });
    const uncovered = reqs
      .filter((r) => r.mandatory === 1 && !coveredMandatory.has(r.req_key))
      .map((r) => r.req_key);
    if (uncovered.length > 0) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `Mandatory requirements lack mandatory checks: ${uncovered.join(", ")}`,
        2,
      );
    }

    const revRow = store.db
      .query<{ next_rev: number }, [string]>(
        "SELECT COALESCE(MAX(revision),0)+1 AS next_rev FROM contracts WHERE task_id=?",
      )
      .get(task.id);
    const revision = revRow?.next_rev ?? 1;
    const contractId = store.nextId("C", "contracts");
    const stamp = utc();
    const contractDigest = digest(
      JSON.stringify({
        goal: draft.goal,
        researchWaived: draft.research_waived === 1,
        waiverReason: draft.waiver_reason,
        reqs: reqs.map((r) => ({
          key: r.req_key,
          title: r.title,
          detail: r.detail,
          mandatory: r.mandatory === 1,
        })),
        checks: parsedChecks.map((c) => ({
          key: c.row.check_key,
          title: c.row.title,
          defSha: c.defSha,
          reqs: c.linked,
        })),
      }),
    );

    store.db
      .query(
        "INSERT INTO contracts(id,task_id,revision,goal,research_waived,waiver_reason,digest,sealed_by_session_id,sealed_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        contractId,
        task.id,
        revision,
        draft.goal,
        draft.research_waived,
        draft.waiver_reason,
        contractDigest,
        session.id,
        stamp,
      );

    const reqIds = new Map<string, string>();
    for (const r of reqs) {
      const rid = store.nextId("R", "requirements");
      reqIds.set(r.req_key, rid);
      store.db
        .query(
          "INSERT INTO requirements(id,contract_id,req_key,title,detail,mandatory) VALUES (?,?,?,?,?,?)",
        )
        .run(rid, contractId, r.req_key, r.title, r.detail, r.mandatory);
    }
    for (const c of parsedChecks) {
      const cid = store.nextId("CK", "acceptance_checks");
      store.db
        .query(
          "INSERT INTO acceptance_checks(id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          cid,
          contractId,
          c.row.check_key,
          c.row.title,
          JSON.stringify(c.argv),
          c.row.cwd_rel,
          c.row.timeout_sec,
          c.row.mandatory,
          c.defSha,
        );
      for (const rk of c.linked) {
        store.db
          .query(
            "INSERT INTO check_requirements(contract_id,check_id,requirement_id) VALUES (?,?,?)",
          )
          .run(contractId, cid, reqIds.get(rk)!);
      }
    }

    store.db
      .query(
        "UPDATE contract_drafts SET status='sealed',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);

    const nextStage =
      task.lane === "patch"
        ? "building"
        : draft.research_waived === 1
          ? "planning"
          : "researching";

    if (revision >= 2) {
      store.db
        .query(
          "UPDATE check_runs SET status='canceled',error_code='CONTRACT_REVISED',summary='Canceled by contract revision',finished_at=? WHERE task_id=? AND status IN ('queued','running')",
        )
        .run(stamp, task.id);
      store.db
        .query(
          "UPDATE research_drafts SET status='abandoned',version=version+1,updated_at=? WHERE task_id=? AND status='editing'",
        )
        .run(stamp, task.id);
      store.db
        .query(
          "UPDATE plan_drafts SET status='abandoned',version=version+1,updated_at=? WHERE task_id=? AND status='editing'",
        )
        .run(stamp, task.id);
      store.db
        .query(
          "UPDATE review_draft_findings SET status='discarded' WHERE task_id=? AND status='open'",
        )
        .run(task.id);
    }

    store.db
      .query(
        "UPDATE tasks SET current_contract_id=?,current_plan_id=NULL,current_work_id=NULL,stage=?,version=version+1,updated_at=? WHERE id=?",
      )
      .run(contractId, nextStage, stamp, task.id);
    queueRoleHandoffNotice(store, {
      taskId: task.id,
      fromSessionId: session.id,
      nextStage,
      body:
        revision >= 2
          ? `Contract revised (${contractId} rev=${revision}); task restarted at ${nextStage}.`
          : `Contract sealed (${contractId}); ready for ${nextStage}.`,
      now: stamp,
    });
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.sealed",
      {
        contractId,
        revision,
        digest: contractDigest,
        nextStage,
      },
      stamp,
    );

    const sealed = store.db
      .query<ContractRow, [string]>("SELECT * FROM contracts WHERE id=?")
      .get(contractId)!;
    return { contract: sealed, task: getTaskChecked(store, task.id) };
  });
}

export type ContractDetails =
  | {
      mode: "sealed";
      contract: ContractRow;
      reqs: RequirementRow[];
      checks: AcceptanceCheckRow[];
      checkReqKeys: Record<string, string[]>;
    }
  | {
      mode: "draft";
      draft: ContractDraftRow;
      reqs: ContractDraftReqRow[];
      checks: ContractDraftCheckRow[];
    };

function loadSealedContractDetails(
  store: Store,
  contract: ContractRow,
): Extract<ContractDetails, { mode: "sealed" }> {
  const reqs = store.db
    .query<RequirementRow, [string]>(
      "SELECT * FROM requirements WHERE contract_id=? ORDER BY req_key",
    )
    .all(contract.id);
  const checks = store.db
    .query<AcceptanceCheckRow, [string]>(
      "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY check_key",
    )
    .all(contract.id);
  const reqKeyById = new Map(reqs.map((r) => [r.id, r.req_key]));
  const checkKeyById = new Map(checks.map((c) => [c.id, c.check_key]));
  const checkReqKeys: Record<string, string[]> = {};
  const links = store.db
    .query<{ check_id: string; requirement_id: string }, [string]>(
      "SELECT check_id, requirement_id FROM check_requirements WHERE contract_id=?",
    )
    .all(contract.id);
  for (const link of links) {
    const ck = checkKeyById.get(link.check_id);
    const rk = reqKeyById.get(link.requirement_id);
    if (!ck || !rk) continue;
    (checkReqKeys[ck] ??= []).push(rk);
  }
  for (const keys of Object.values(checkReqKeys)) keys.sort();
  return { mode: "sealed", contract, reqs, checks, checkReqKeys };
}

export function contractSummary(
  store: Store,
  taskId: string,
): ContractDetails | { mode: "none" } {
  const task = getTaskChecked(store, taskId);
  const draft = activeContractDraft(store, task.id);
  if (draft) {
    const reqs = store.db
      .query<ContractDraftReqRow, [string]>(
        "SELECT * FROM contract_draft_reqs WHERE draft_id=? ORDER BY req_key",
      )
      .all(draft.id);
    const checks = store.db
      .query<ContractDraftCheckRow, [string]>(
        "SELECT * FROM contract_draft_checks WHERE draft_id=? ORDER BY check_key",
      )
      .all(draft.id);
    return { mode: "draft", draft, reqs, checks };
  }
  if (task.current_contract_id) {
    const contract = store.db
      .query<ContractRow, [string]>("SELECT * FROM contracts WHERE id=?")
      .get(task.current_contract_id);
    if (contract) return loadSealedContractDetails(store, contract);
  }
  return { mode: "none" };
}

export function contractShowById(store: Store, id: string): ContractDetails {
  const cleanId = identifier(id, "contract id");
  if (cleanId.startsWith("CD-")) {
    const draft = store.db
      .query<ContractDraftRow, [string]>(
        "SELECT * FROM contract_drafts WHERE id=?",
      )
      .get(cleanId);
    ensure(draft, "NOT_FOUND", `Contract draft ${cleanId} not found`, 3);
    const reqs = store.db
      .query<ContractDraftReqRow, [string]>(
        "SELECT * FROM contract_draft_reqs WHERE draft_id=? ORDER BY req_key",
      )
      .all(draft.id);
    const checks = store.db
      .query<ContractDraftCheckRow, [string]>(
        "SELECT * FROM contract_draft_checks WHERE draft_id=? ORDER BY check_key",
      )
      .all(draft.id);
    return { mode: "draft", draft, reqs, checks };
  }
  const contract = store.db
    .query<ContractRow, [string]>("SELECT * FROM contracts WHERE id=?")
    .get(cleanId);
  ensure(contract, "NOT_FOUND", `Contract ${cleanId} not found`, 3);
  return loadSealedContractDetails(store, contract);
}

export function editContractRequirement(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    title?: string;
    text?: string;
    oldText?: string;
    newText?: string;
    mandatory?: boolean;
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const reqKey = keyName(input.key, "requirement key");
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(
      !TERMINAL_STAGES.has(task.stage),
      "WRONG_STAGE",
      "Task is terminal",
      4,
    );
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const row = store.db
      .query<ContractDraftReqRow, [string, string]>(
        "SELECT * FROM contract_draft_reqs WHERE draft_id=? AND req_key=?",
      )
      .get(draft.id, reqKey);
    ensure(
      row,
      "NOT_FOUND",
      `Requirement ${reqKey} not found in draft ${draft.id}`,
      3,
    );
    const nextTitle =
      input.title === undefined
        ? row.title
        : nonempty(input.title, "requirement title", 200);
    const nextDetail = applyTextEdit(
      row.detail,
      {
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.oldText === undefined ? {} : { oldText: input.oldText }),
        ...(input.newText === undefined ? {} : { newText: input.newText }),
      },
      `requirement ${reqKey}`,
      4000,
    );
    const nextMandatory =
      input.mandatory === undefined ? row.mandatory : input.mandatory ? 1 : 0;
    const stamp = utc();
    store.db
      .query(
        "UPDATE contract_draft_reqs SET title=?, detail=?, mandatory=? WHERE draft_id=? AND req_key=?",
      )
      .run(nextTitle, nextDetail, nextMandatory, draft.id, reqKey);
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1, updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.req_edited",
      { draftId: draft.id, reqKey },
      stamp,
    );
    return store.db
      .query<ContractDraftRow, [string]>(
        "SELECT * FROM contract_drafts WHERE id=?",
      )
      .get(draft.id)!;
  });
}

export function editContractCheck(
  store: Store,
  input: {
    task: string;
    session: string;
    key: string;
    title?: string;
    argv?: string[];
    cwd?: string;
    timeoutSec?: number;
    mandatory?: boolean;
    reqKeys?: string[];
    expectedDraftVersion?: number;
  },
): ContractDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const checkKey = keyName(input.key, "check key");
  return store.write(() => {
    const session = requireContractEditor(store, taskId, sessionId);
    const task = getTaskChecked(store, taskId);
    ensure(
      !TERMINAL_STAGES.has(task.stage),
      "WRONG_STAGE",
      "Task is terminal",
      4,
    );
    const draft = requireEditableDraft(
      store,
      task.id,
      input.expectedDraftVersion,
    );
    const row = store.db
      .query<ContractDraftCheckRow, [string, string]>(
        "SELECT * FROM contract_draft_checks WHERE draft_id=? AND check_key=?",
      )
      .get(draft.id, checkKey);
    ensure(
      row,
      "NOT_FOUND",
      `Check ${checkKey} not found in draft ${draft.id}`,
      3,
    );
    const nextTitle =
      input.title === undefined
        ? row.title
        : nonempty(input.title, "check title", 200);
    const nextArgvJson =
      input.argv && input.argv.length > 0
        ? JSON.stringify(checkArgv(input.argv))
        : row.argv_json;
    const nextCwd =
      input.cwd === undefined ? row.cwd_rel : relativeCwd(input.cwd);
    const nextTimeout =
      input.timeoutSec === undefined
        ? row.timeout_sec
        : nonnegativeInteger(input.timeoutSec, "timeout");
    const nextMandatory =
      input.mandatory === undefined ? row.mandatory : input.mandatory ? 1 : 0;
    let nextReqKeysJson = row.req_keys_json;
    if (input.reqKeys !== undefined) {
      const normalized = Array.from(
        new Set(input.reqKeys.map((k) => keyName(k, "requirement key"))),
      ).sort();
      for (const rk of normalized) {
        const req = store.db
          .query<{ req_key: string }, [string, string]>(
            "SELECT req_key FROM contract_draft_reqs WHERE draft_id=? AND req_key=?",
          )
          .get(draft.id, rk);
        ensure(
          req,
          "NOT_FOUND",
          `Requirement ${rk} not found in draft ${draft.id}`,
          3,
        );
      }
      nextReqKeysJson = JSON.stringify(normalized);
    }
    const stamp = utc();
    store.db
      .query(
        "UPDATE contract_draft_checks SET title=?, argv_json=?, cwd_rel=?, timeout_sec=?, mandatory=?, req_keys_json=? WHERE draft_id=? AND check_key=?",
      )
      .run(
        nextTitle,
        nextArgvJson,
        nextCwd,
        nextTimeout,
        nextMandatory,
        nextReqKeysJson,
        draft.id,
        checkKey,
      );
    store.db
      .query(
        "UPDATE contract_drafts SET version=version+1, updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "contract.check_edited",
      { draftId: draft.id, checkKey },
      stamp,
    );
    return store.db
      .query<ContractDraftRow, [string]>(
        "SELECT * FROM contract_drafts WHERE id=?",
      )
      .get(draft.id)!;
  });
}
