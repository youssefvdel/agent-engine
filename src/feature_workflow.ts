import { OPERATOR_SESSION, digest, utc, type Store } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { queueRoleHandoffNotice } from "./role_queues.ts";
import type {
  AcceptanceCheckRow,
  ArtifactRow,
  CheckRunRow,
  ContractDraftRow,
  FindingResolutionRow,
  FindingRow,
  PlanDraftRow,
  PlanDraftStepRow,
  RequirementRow,
  ResearchDraftItemRow,
  ResearchDraftRow,
  ReviewRow,
  TaskRow,
} from "./model.ts";
import {
  appendEvent,
  checkIdempotencyReplay,
  extractField,
  getSessionChecked,
  getTaskChecked,
  requireActiveRole,
  requireAnyActiveAssignment,
  saveIdempotencyRecord,
  touchSession,
} from "./workflow_common.ts";
import {
  applyTextEdit,
  identifier,
  keyName,
  nonempty,
  nonnegativeInteger,
  resolution,
} from "./validation.ts";

type StoredPlanStep = {
  key: string;
  order: number;
  title: string;
  detail: string;
  reqKeys: string[];
};

type StoredPlanBody = {
  summary?: string;
  steps?: StoredPlanStep[];
};

function findActiveResearchDraft(
  store: Store,
  taskId: string,
): ResearchDraftRow | null {
  return store.db
    .query<ResearchDraftRow, [string]>(
      "SELECT * FROM research_drafts WHERE task_id=? AND status='editing'",
    )
    .get(taskId);
}

function findActivePlanDraft(
  store: Store,
  taskId: string,
): PlanDraftRow | null {
  return store.db
    .query<PlanDraftRow, [string]>(
      "SELECT * FROM plan_drafts WHERE task_id=? AND status='editing'",
    )
    .get(taskId);
}

function parsePlanStepsFromBody(bodyJson: string): StoredPlanStep[] {
  const parsed = JSON.parse(bodyJson) as StoredPlanBody;
  if (!parsed || !Array.isArray(parsed.steps)) return [];
  return parsed.steps.map((s) => ({
    key: String(s.key),
    order: Number(s.order),
    title: String(s.title),
    detail: String(s.detail),
    reqKeys: Array.isArray(s.reqKeys) ? s.reqKeys.map(String) : [],
  }));
}

export function researchAdd(
  store: Store,
  input: {
    task: string;
    key: string;
    source: string;
    text: string;
    reqKey?: string;
    expectedDraftVersion?: number;
    session: string;
  },
): ResearchDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const itemKey = keyName(input.key, "research item key");
  const source = nonempty(input.source, "research source", 500);
  const summary = nonempty(input.text, "research summary", 4000);
  const reqKey =
    input.reqKey === undefined
      ? null
      : keyName(input.reqKey, "requirement key");
  const expectedDraftVer =
    input.expectedDraftVersion === undefined
      ? undefined
      : nonnegativeInteger(input.expectedDraftVersion, "if-draft-version");

  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "explorer");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "researching",
      "WRONG_STAGE",
      `Cannot add research in stage ${task.stage}`,
      4,
    );
    ensure(
      task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no sealed contract",
      4,
    );

    if (reqKey !== null) {
      const req = store.db
        .query<RequirementRow, [string, string]>(
          "SELECT * FROM requirements WHERE contract_id=? AND req_key=?",
        )
        .get(task.current_contract_id, reqKey);
      ensure(
        req,
        "NOT_FOUND",
        `Requirement ${reqKey} not found in contract ${task.current_contract_id}`,
        3,
      );
    }

    const stamp = utc();
    let draft = findActiveResearchDraft(store, task.id);
    if (!draft) {
      if (expectedDraftVer !== undefined && expectedDraftVer !== 0) {
        throw new BitDeskError(
          "STALE_DRAFT",
          `No active research draft yet; expected=${expectedDraftVer} actual=0`,
          5,
        );
      }
      const draftId = store.nextId("RD", "research_drafts");
      store.db
        .query(
          "INSERT INTO research_drafts(id,task_id,owner_session_id,contract_id,status,version,created_at,updated_at) VALUES (?,?,?,?,'editing',0,?,?)",
        )
        .run(
          draftId,
          task.id,
          session.id,
          task.current_contract_id,
          stamp,
          stamp,
        );
      appendEvent(
        store,
        task.id,
        session.id,
        "research.draft_started",
        { draftId, contractId: task.current_contract_id },
        stamp,
      );
      draft = findActiveResearchDraft(store, task.id)!;
    } else {
      ensure(
        draft.contract_id === task.current_contract_id,
        "STALE_DRAFT",
        `Research draft ${draft.id} belongs to an older contract`,
        5,
      );
      if (
        expectedDraftVer !== undefined &&
        draft.version !== expectedDraftVer
      ) {
        throw new BitDeskError(
          "STALE_DRAFT",
          `draft=${draft.id} expected=${expectedDraftVer} actual=${draft.version}`,
          5,
        );
      }
    }

    const existing = store.db
      .query<{ item_key: string }, [string, string]>(
        "SELECT item_key FROM research_draft_items WHERE draft_id=? AND item_key=?",
      )
      .get(draft.id, itemKey);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Research item ${itemKey} already exists in draft ${draft.id}`,
        4,
      );
    }

    store.db
      .query(
        "INSERT INTO research_draft_items(draft_id,item_key,source,summary,req_key) VALUES (?,?,?,?,?)",
      )
      .run(draft.id, itemKey, source, summary, reqKey);
    store.db
      .query(
        "UPDATE research_drafts SET version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "research.item_added",
      { draftId: draft.id, itemKey, reqKey },
      stamp,
    );
    return findActiveResearchDraft(store, task.id)!;
  });
}

export type ResearchSubmitResult = {
  replayed: boolean;
  outputText: string;
  research: ArtifactRow;
  task: TaskRow;
};

export function researchSubmit(
  store: Store,
  input: {
    task: string;
    summary: string;
    expectedVersion: number;
    expectedDraftVersion?: number;
    session: string;
    key?: string;
    nextStep?: string;
  },
): ResearchSubmitResult {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const summary = nonempty(input.summary, "research summary", 12_000);
  const nextStep =
    input.nextStep === undefined
      ? undefined
      : nonempty(input.nextStep, "next-step", 2000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const expectedDraftVer =
    input.expectedDraftVersion === undefined
      ? undefined
      : nonnegativeInteger(input.expectedDraftVersion, "if-draft-version");
  const payload = {
    operation: "research.submit",
    task: taskId,
    expectedVersion: expectedVer,
    expectedDraftVersion: expectedDraftVer ?? null,
    summary,
    ...(nextStep === undefined ? {} : { nextStep }),
  };

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "research.submit",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const rsid = extractField(replay.outputText, "research") ?? "";
      return {
        replayed: true,
        outputText: replay.outputText,
        research: store.db
          .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
          .get(rsid)!,
        task: getTaskChecked(store, taskId),
      };
    }

    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "explorer");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "researching",
      "WRONG_STAGE",
      `Cannot submit research in stage ${task.stage}`,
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

    const draft = findActiveResearchDraft(store, task.id);
    ensure(
      draft,
      "NOT_FOUND",
      `No active research draft for task ${task.id}; run 'research add' first`,
      3,
    );
    ensure(
      draft.contract_id === task.current_contract_id,
      "STALE_DRAFT",
      `Research draft ${draft.id} belongs to an older contract`,
      5,
    );
    if (expectedDraftVer !== undefined && draft.version !== expectedDraftVer) {
      throw new BitDeskError(
        "STALE_DRAFT",
        `draft=${draft.id} expected=${expectedDraftVer} actual=${draft.version}`,
        5,
      );
    }

    const items = store.db
      .query<ResearchDraftItemRow, [string]>(
        "SELECT * FROM research_draft_items WHERE draft_id=? ORDER BY item_key",
      )
      .all(draft.id);
    ensure(
      items.length > 0,
      "INVALID_INPUT",
      "Research draft must contain at least one item before submitting",
      2,
    );

    const reqRows = store.db
      .query<RequirementRow, [string]>(
        "SELECT * FROM requirements WHERE contract_id=?",
      )
      .all(task.current_contract_id);
    const reqByKey = new Map(reqRows.map((r) => [r.req_key, r.id]));
    const linkedReqIds = new Set<string>();
    for (const item of items) {
      if (item.req_key !== null) {
        const rid = reqByKey.get(item.req_key);
        ensure(
          rid,
          "NOT_FOUND",
          `Unknown requirement key ${item.req_key} in research draft`,
          3,
        );
        linkedReqIds.add(rid);
      }
    }

    const stamp = utc();
    store.db
      .query(
        "UPDATE research_drafts SET status='sealed',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);

    const revRow = store.db
      .query<{ next_rev: number }, [string]>(
        "SELECT COALESCE(MAX(revision),0)+1 AS next_rev FROM artifacts WHERE task_id=? AND kind='research'",
      )
      .get(task.id);
    const revision = revRow?.next_rev ?? 1;
    const researchId = store.nextId("RS", "artifacts");
    const bodyObj = {
      summary,
      ...(nextStep === undefined ? {} : { nextStep }),
      items: items.map((item) => ({
        key: item.item_key,
        source: item.source,
        summary: item.summary,
        reqKey: item.req_key,
      })),
    };
    const bodyJson = JSON.stringify(bodyObj);
    const bodySha256 = digest(bodyJson);

    store.db
      .query(
        "INSERT INTO artifacts(id,task_id,kind,revision,contract_id,plan_artifact_id,snapshot_id,created_by_session_id,summary,body_json,body_sha256,created_at) VALUES (?,?,'research',?,?,NULL,NULL,?,?,?,?,?)",
      )
      .run(
        researchId,
        task.id,
        revision,
        task.current_contract_id,
        session.id,
        summary.length > 2000 ? summary.slice(0, 2000) : summary,
        bodyJson,
        bodySha256,
        stamp,
      );

    for (const reqId of linkedReqIds) {
      store.db
        .query(
          "INSERT INTO artifact_requirements(artifact_id,requirement_id,relation) VALUES (?,?,'addresses')",
        )
        .run(researchId, reqId);
    }

    store.db
      .query(
        "UPDATE tasks SET stage='planning',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, task.id);
    queueRoleHandoffNotice(store, {
      taskId: task.id,
      fromSessionId: session.id,
      nextStage: "planning",
      body: `Research submitted (${researchId}); ready for planning.`,
      now: stamp,
    });

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "research.submitted",
      {
        researchId,
        revision,
        itemCount: items.length,
        contractId: task.current_contract_id,
      },
      stamp,
    );

    const updatedTask = getTaskChecked(store, task.id);
    const outputText = `OK research=${researchId} rev=${revision} stage=planning version=${updatedTask.version}`;
    saveIdempotencyRecord(store, {
      sessionId: session.id,
      operation: "research.submit",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      research: store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(researchId)!,
      task: updatedTask,
    };
  });
}

export function planStepAdd(
  store: Store,
  input: {
    task: string;
    key: string;
    title: string;
    text: string;
    reqKeys: string[];
    expectedDraftVersion?: number;
    session: string;
  },
): PlanDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const stepKey = keyName(input.key, "plan step key");
  const title = nonempty(input.title, "plan step title", 200);
  const detail = nonempty(input.text, "plan step detail", 4000);
  const reqKeys = Array.from(
    new Set(input.reqKeys.map((k) => keyName(k, "requirement key"))),
  ).sort();
  const reqKeysJson = JSON.stringify(reqKeys);
  ensure(
    reqKeysJson.length <= 2048,
    "INVALID_INPUT",
    "Linked requirement keys exceed 2048-byte limit",
    2,
  );
  const expectedDraftVer =
    input.expectedDraftVersion === undefined
      ? undefined
      : nonnegativeInteger(input.expectedDraftVersion, "if-draft-version");

  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "planner");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "planning",
      "WRONG_STAGE",
      `Cannot add plan step in stage ${task.stage}`,
      4,
    );
    ensure(
      task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no sealed contract",
      4,
    );

    const knownRows = store.db
      .query<{ req_key: string }, [string]>(
        "SELECT req_key FROM requirements WHERE contract_id=?",
      )
      .all(task.current_contract_id);
    const knownReqs = new Set(knownRows.map((r) => r.req_key));
    for (const rk of reqKeys) {
      ensure(
        knownReqs.has(rk),
        "NOT_FOUND",
        `Unknown requirement key ${rk} in contract ${task.current_contract_id}`,
        3,
      );
    }

    const stamp = utc();
    let draft = findActivePlanDraft(store, task.id);
    if (!draft) {
      if (expectedDraftVer !== undefined && expectedDraftVer !== 0) {
        throw new BitDeskError(
          "STALE_DRAFT",
          `No active plan draft yet; expected=${expectedDraftVer} actual=0`,
          5,
        );
      }
      const draftId = store.nextId("PD", "plan_drafts");
      store.db
        .query(
          "INSERT INTO plan_drafts(id,task_id,owner_session_id,contract_id,status,version,created_at,updated_at) VALUES (?,?,?,?,'editing',0,?,?)",
        )
        .run(
          draftId,
          task.id,
          session.id,
          task.current_contract_id,
          stamp,
          stamp,
        );
      appendEvent(
        store,
        task.id,
        session.id,
        "plan.draft_started",
        { draftId, contractId: task.current_contract_id },
        stamp,
      );
      draft = findActivePlanDraft(store, task.id)!;
    } else {
      ensure(
        draft.contract_id === task.current_contract_id,
        "STALE_DRAFT",
        `Plan draft ${draft.id} belongs to an older contract`,
        5,
      );
      if (
        expectedDraftVer !== undefined &&
        draft.version !== expectedDraftVer
      ) {
        throw new BitDeskError(
          "STALE_DRAFT",
          `draft=${draft.id} expected=${expectedDraftVer} actual=${draft.version}`,
          5,
        );
      }
    }

    const existing = store.db
      .query<{ step_key: string }, [string, string]>(
        "SELECT step_key FROM plan_draft_steps WHERE draft_id=? AND step_key=?",
      )
      .get(draft.id, stepKey);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Plan step ${stepKey} already exists in draft ${draft.id}`,
        4,
      );
    }

    const orderRow = store.db
      .query<{ next_order: number }, [string]>(
        "SELECT COALESCE(MAX(sort_order),0)+1 AS next_order FROM plan_draft_steps WHERE draft_id=?",
      )
      .get(draft.id);
    const sortOrder = orderRow?.next_order ?? 1;

    store.db
      .query(
        "INSERT INTO plan_draft_steps(draft_id,step_key,sort_order,title,detail,req_keys_json) VALUES (?,?,?,?,?,?)",
      )
      .run(draft.id, stepKey, sortOrder, title, detail, reqKeysJson);
    store.db
      .query("UPDATE plan_drafts SET version=version+1,updated_at=? WHERE id=?")
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "plan.step_added",
      { draftId: draft.id, stepKey, sortOrder, reqKeys },
      stamp,
    );
    return findActivePlanDraft(store, task.id)!;
  });
}

export function planStepList(
  store: Store,
  taskId: string,
): Array<{ key: string; order: number; title: string; reqKeys: string[] }> {
  const task = getTaskChecked(store, taskId);
  const draft = findActivePlanDraft(store, task.id);
  if (draft) {
    const steps = store.db
      .query<PlanDraftStepRow, [string]>(
        "SELECT * FROM plan_draft_steps WHERE draft_id=? ORDER BY sort_order ASC, step_key ASC LIMIT 20",
      )
      .all(draft.id);
    return steps.map((s) => {
      const parsed = JSON.parse(s.req_keys_json) as unknown;
      const reqKeys = Array.isArray(parsed) ? parsed.map(String) : [];
      return {
        key: s.step_key,
        order: s.sort_order,
        title: s.title,
        reqKeys,
      };
    });
  }

  let plan: ArtifactRow | null;
  if (task.stage === "plan_review" && task.current_contract_id) {
    plan = store.db
      .query<ArtifactRow, [string, string]>(
        "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' AND contract_id=? ORDER BY revision DESC LIMIT 1",
      )
      .get(task.id, task.current_contract_id);
  } else if (task.current_plan_id) {
    plan = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(task.current_plan_id);
  } else {
    plan = store.db
      .query<ArtifactRow, [string]>(
        "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' ORDER BY revision DESC LIMIT 1",
      )
      .get(task.id);
  }
  if (!plan) return [];
  return parsePlanStepsFromBody(plan.body_json)
    .slice(0, 20)
    .map((s) => ({
      key: s.key,
      order: s.order,
      title: s.title,
      reqKeys: s.reqKeys,
    }));
}

export type PlanSubmitResult = {
  replayed: boolean;
  outputText: string;
  plan: ArtifactRow;
  task: TaskRow;
};

export function planSubmit(
  store: Store,
  input: {
    task: string;
    summary: string;
    expectedVersion: number;
    expectedDraftVersion?: number;
    session: string;
    key?: string;
    nextStep?: string;
  },
): PlanSubmitResult {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const summary = nonempty(input.summary, "plan summary", 12_000);
  const nextStep =
    input.nextStep === undefined
      ? undefined
      : nonempty(input.nextStep, "next-step", 2000);
  const expectedVer = nonnegativeInteger(input.expectedVersion, "if-version");
  const expectedDraftVer =
    input.expectedDraftVersion === undefined
      ? undefined
      : nonnegativeInteger(input.expectedDraftVersion, "if-draft-version");
  const payload = {
    operation: "plan.submit",
    task: taskId,
    expectedVersion: expectedVer,
    expectedDraftVersion: expectedDraftVer ?? null,
    summary,
    ...(nextStep === undefined ? {} : { nextStep }),
  };

  return store.write(() => {
    const replay = checkIdempotencyReplay(store, {
      sessionId,
      operation: "plan.submit",
      key: input.key,
      payload,
    });
    if (replay.hit) {
      const pid = extractField(replay.outputText, "plan") ?? "";
      return {
        replayed: true,
        outputText: replay.outputText,
        plan: store.db
          .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
          .get(pid)!,
        task: getTaskChecked(store, taskId),
      };
    }

    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "planner");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "planning",
      "WRONG_STAGE",
      `Cannot submit plan in stage ${task.stage}`,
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

    const draft = findActivePlanDraft(store, task.id);
    ensure(
      draft,
      "NOT_FOUND",
      `No active plan draft for task ${task.id}; run 'plan step add' first`,
      3,
    );
    ensure(
      draft.contract_id === task.current_contract_id,
      "STALE_DRAFT",
      `Plan draft ${draft.id} belongs to an older contract`,
      5,
    );
    if (expectedDraftVer !== undefined && draft.version !== expectedDraftVer) {
      throw new BitDeskError(
        "STALE_DRAFT",
        `draft=${draft.id} expected=${expectedDraftVer} actual=${draft.version}`,
        5,
      );
    }

    const steps = store.db
      .query<PlanDraftStepRow, [string]>(
        "SELECT * FROM plan_draft_steps WHERE draft_id=? ORDER BY sort_order ASC, step_key ASC",
      )
      .all(draft.id);
    ensure(
      steps.length > 0,
      "INVALID_INPUT",
      "Plan draft must contain at least one step before submitting",
      2,
    );

    const reqRows = store.db
      .query<RequirementRow, [string]>(
        "SELECT * FROM requirements WHERE contract_id=? ORDER BY req_key",
      )
      .all(task.current_contract_id);
    const reqByKey = new Map(reqRows.map((r) => [r.req_key, r]));
    const coveredReqKeys = new Set<string>();
    const coveredReqIds = new Set<string>();

    const parsedSteps = steps.map((s) => {
      const raw: unknown = JSON.parse(s.req_keys_json);
      if (!Array.isArray(raw)) {
        throw new BitDeskError(
          "INVALID_INPUT",
          `Plan step ${s.step_key} has invalid requirement list`,
          2,
        );
      }
      const reqKeys = Array.from(
        new Set(raw.map((k) => keyName(k, "requirement key"))),
      ).sort();
      for (const rk of reqKeys) {
        const req = reqByKey.get(rk);
        ensure(
          req,
          "NOT_FOUND",
          `Plan step ${s.step_key} references unknown requirement ${rk}`,
          3,
        );
        coveredReqKeys.add(rk);
        coveredReqIds.add(req.id);
      }
      return { step: s, reqKeys };
    });

    const uncoveredMandatory = reqRows
      .filter((r) => r.mandatory === 1 && !coveredReqKeys.has(r.req_key))
      .map((r) => r.req_key);
    if (uncoveredMandatory.length > 0) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `Mandatory contract requirements not covered by plan: ${uncoveredMandatory.join(", ")}`,
        2,
      );
    }

    const stamp = utc();
    store.db
      .query(
        "UPDATE plan_drafts SET status='sealed',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);

    const revRow = store.db
      .query<{ next_rev: number }, [string]>(
        "SELECT COALESCE(MAX(revision),0)+1 AS next_rev FROM artifacts WHERE task_id=? AND kind='plan'",
      )
      .get(task.id);
    const revision = revRow?.next_rev ?? 1;
    const planId = store.nextId("PL", "artifacts");
    const bodyObj = {
      summary,
      ...(nextStep === undefined ? {} : { nextStep }),
      steps: parsedSteps.map((s) => ({
        key: s.step.step_key,
        order: s.step.sort_order,
        title: s.step.title,
        detail: s.step.detail,
        reqKeys: s.reqKeys,
      })),
    };
    const bodyJson = JSON.stringify(bodyObj);
    const bodySha256 = digest(bodyJson);

    store.db
      .query(
        "INSERT INTO artifacts(id,task_id,kind,revision,contract_id,plan_artifact_id,snapshot_id,created_by_session_id,summary,body_json,body_sha256,created_at) VALUES (?,?,'plan',?,?,NULL,NULL,?,?,?,?,?)",
      )
      .run(
        planId,
        task.id,
        revision,
        task.current_contract_id,
        session.id,
        summary.length > 2000 ? summary.slice(0, 2000) : summary,
        bodyJson,
        bodySha256,
        stamp,
      );

    for (const reqId of coveredReqIds) {
      store.db
        .query(
          "INSERT INTO artifact_requirements(artifact_id,requirement_id,relation) VALUES (?,?,'addresses')",
        )
        .run(planId, reqId);
    }

    // Leave tasks.current_plan_id unchanged until judge approves in plan_review.
    store.db
      .query(
        "UPDATE tasks SET stage='plan_review',version=version+1,updated_at=? WHERE id=?",
      )
      .run(stamp, task.id);
    queueRoleHandoffNotice(store, {
      taskId: task.id,
      fromSessionId: session.id,
      nextStage: "plan_review",
      body: `Plan submitted (${planId}); ready for review.`,
      now: stamp,
    });

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "plan.submitted",
      {
        planId,
        revision,
        stepCount: parsedSteps.length,
        contractId: task.current_contract_id,
      },
      stamp,
    );

    const updatedTask = getTaskChecked(store, task.id);
    const outputText = `OK plan=${planId} rev=${revision} stage=plan_review version=${updatedTask.version}`;
    saveIdempotencyRecord(store, {
      sessionId: session.id,
      operation: "plan.submit",
      key: input.key,
      inputSha: replay.inputSha,
      outputText,
      createdAt: stamp,
    });

    return {
      replayed: false,
      outputText,
      plan: store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(planId)!,
      task: updatedTask,
    };
  });
}

export function planShow(
  store: Store,
  input: { id: string; stepKey?: string },
): {
  plan: ArtifactRow;
  steps: StoredPlanStep[];
  selectedStep: StoredPlanStep | null;
  coveredReqs: string[];
} {
  const id = identifier(input.id, "plan or task id");
  const stepKey =
    input.stepKey === undefined
      ? null
      : keyName(input.stepKey, "plan step key");

  let plan: ArtifactRow | null;
  const directArtifact = store.db
    .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
    .get(id);
  if (directArtifact) {
    ensure(
      directArtifact.kind === "plan",
      "INVALID_INPUT",
      `Artifact ${id} is kind=${directArtifact.kind}, expected plan`,
      2,
    );
    plan = directArtifact;
  } else {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(id);
    ensure(task, "NOT_FOUND", `Plan or task ${id} not found`, 3);
    if (task.stage === "plan_review" && task.current_contract_id) {
      plan = store.db
        .query<ArtifactRow, [string, string]>(
          "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' AND contract_id=? ORDER BY revision DESC LIMIT 1",
        )
        .get(task.id, task.current_contract_id);
    } else if (task.current_plan_id) {
      plan = store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(task.current_plan_id);
    } else {
      plan = store.db
        .query<ArtifactRow, [string]>(
          "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' ORDER BY revision DESC LIMIT 1",
        )
        .get(task.id);
    }
    ensure(plan, "NOT_FOUND", `No sealed plan found for task ${task.id}`, 3);
  }

  const steps = parsePlanStepsFromBody(plan.body_json);
  const coveredReqs = Array.from(
    new Set(steps.flatMap((s) => s.reqKeys)),
  ).sort();
  let selectedStep: StoredPlanStep | null = null;
  if (stepKey !== null) {
    selectedStep = steps.find((s) => s.key === stepKey) ?? null;
    ensure(
      selectedStep,
      "NOT_FOUND",
      `Step ${stepKey} not found in plan ${plan.id}`,
      3,
    );
  }
  return { plan, steps, selectedStep, coveredReqs };
}

export function reviewFindingResolve(
  store: Store,
  input: {
    findingId: string;
    artifactId: string;
    resolution: string;
    text: string;
    session: string;
  },
): FindingResolutionRow {
  const findingId = identifier(input.findingId, "finding");
  const artifactId = identifier(input.artifactId, "artifact");
  const res = resolution(input.resolution);
  const explanation = nonempty(input.text, "resolution explanation", 2000);
  const sessionId = identifier(input.session, "session");

  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const finding = store.db
      .query<FindingRow, [string]>("SELECT * FROM findings WHERE id=?")
      .get(findingId);
    ensure(finding, "NOT_FOUND", `Finding ${findingId} not found`, 3);

    const review = store.db
      .query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?")
      .get(finding.review_id)!;
    const rejectedArtifact = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(review.artifact_id)!;
    const resolvingArtifact = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(artifactId);
    ensure(
      resolvingArtifact,
      "NOT_FOUND",
      `Artifact ${artifactId} not found`,
      3,
    );

    const task = getTaskChecked(store, rejectedArtifact.task_id);
    if (session.id !== OPERATOR_SESSION) {
      const assignment = requireAnyActiveAssignment(store, task.id, session.id);
      if (res === "fixed") {
        ensure(
          assignment.role === "builder" ||
            assignment.role === "planner" ||
            assignment.role === "judge",
          "ROLE_DENIED",
          "Only builder, planner, judge, or operator can resolve findings as fixed",
          6,
        );
      } else {
        ensure(
          assignment.role === "judge",
          "ROLE_DENIED",
          `Resolution '${res}' is restricted to judge or operator`,
          6,
        );
      }
    }

    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage !== "delivered" && task.stage !== "canceled",
      "WRONG_STAGE",
      `Cannot resolve findings on terminal task in stage ${task.stage}`,
      4,
    );
    ensure(
      resolvingArtifact.task_id === rejectedArtifact.task_id,
      "INVALID_INPUT",
      "Resolving artifact must belong to the same task as the finding",
      2,
    );
    ensure(
      resolvingArtifact.kind === rejectedArtifact.kind,
      "INVALID_INPUT",
      `Resolving artifact kind (${resolvingArtifact.kind}) must match rejected artifact kind (${rejectedArtifact.kind})`,
      2,
    );
    ensure(
      resolvingArtifact.contract_id === rejectedArtifact.contract_id,
      "STALE_ARTIFACT",
      "Resolving artifact must belong to the same contract revision as the finding",
      5,
    );
    ensure(
      resolvingArtifact.contract_id === task.current_contract_id,
      "STALE_ARTIFACT",
      "Finding belongs to an older contract revision",
      5,
    );
    ensure(
      resolvingArtifact.revision > rejectedArtifact.revision,
      "STALE_ARTIFACT",
      `Resolving artifact revision (${resolvingArtifact.revision}) must be newer than rejected revision (${rejectedArtifact.revision})`,
      5,
    );

    const existing = store.db
      .query<FindingResolutionRow, [string, string]>(
        "SELECT * FROM finding_resolutions WHERE finding_id=? AND resolving_artifact_id=?",
      )
      .get(finding.id, resolvingArtifact.id);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Finding ${finding.id} already resolved against ${resolvingArtifact.id}`,
        4,
      );
    }

    const stamp = utc();
    store.db
      .query(
        "INSERT INTO finding_resolutions(finding_id,resolving_artifact_id,resolution,explanation,resolved_by_session_id,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        finding.id,
        resolvingArtifact.id,
        res,
        explanation,
        session.id,
        stamp,
      );

    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "review.finding_resolved",
      {
        findingId: finding.id,
        resolvingArtifactId: resolvingArtifact.id,
        resolution: res,
      },
      stamp,
    );

    return store.db
      .query<FindingResolutionRow, [string, string]>(
        "SELECT * FROM finding_resolutions WHERE finding_id=? AND resolving_artifact_id=?",
      )
      .get(finding.id, resolvingArtifact.id)!;
  });
}

export type TaskNextContext = {
  activeContractDraft: ContractDraftRow | null;
  activeResearchDraft: ResearchDraftRow | null;
  activePlanDraft: PlanDraftRow | null;
  latestResearch: ArtifactRow | null;
  latestPlan: ArtifactRow | null;
  failedRun: (CheckRunRow & { check_key: string }) | null;
  pendingChecks: Array<{ check_key: string; status: string }>;
  staleRuns: number;
  mandatoryPassed: number;
  mandatoryTotal: number;
  latestRejectWorkReview: ReviewRow | null;
  latestRejectPlanReview: ReviewRow | null;
  unresolvedWorkFindings: FindingRow[];
  unresolvedPlanFindings: FindingRow[];
};

export function getTaskNextContext(
  store: Store,
  task: TaskRow,
): TaskNextContext {
  const activeContractDraft = store.db
    .query<ContractDraftRow, [string]>(
      "SELECT * FROM contract_drafts WHERE task_id=? AND status='editing'",
    )
    .get(task.id);
  const activeResearchDraft = findActiveResearchDraft(store, task.id);
  const activePlanDraft = findActivePlanDraft(store, task.id);

  const latestResearch = task.current_contract_id
    ? store.db
        .query<ArtifactRow, [string, string]>(
          "SELECT * FROM artifacts WHERE task_id=? AND kind='research' AND contract_id=? ORDER BY revision DESC LIMIT 1",
        )
        .get(task.id, task.current_contract_id)
    : null;

  const latestPlan = task.current_contract_id
    ? store.db
        .query<ArtifactRow, [string, string]>(
          "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' AND contract_id=? ORDER BY revision DESC LIMIT 1",
        )
        .get(task.id, task.current_contract_id)
    : null;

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

  const latestRejectWorkReview = task.current_contract_id
    ? store.db
        .query<ReviewRow, [string, string]>(
          `SELECT r.* FROM reviews r
           JOIN artifacts a ON a.id=r.artifact_id
           WHERE r.task_id=? AND a.contract_id=? AND a.kind='work' AND r.verdict='reject'
           ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
        )
        .get(task.id, task.current_contract_id)
    : null;

  const latestRejectPlanReview = task.current_contract_id
    ? store.db
        .query<ReviewRow, [string, string]>(
          `SELECT r.* FROM reviews r
           JOIN artifacts a ON a.id=r.artifact_id
           WHERE r.task_id=? AND a.contract_id=? AND a.kind='plan' AND r.verdict='reject'
           ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
        )
        .get(task.id, task.current_contract_id)
    : null;

  const unresolvedWorkFindings = task.current_contract_id
    ? store.db
        .query<FindingRow, [string, string]>(
          `SELECT f.* FROM findings f
           JOIN reviews r ON r.id=f.review_id
           JOIN artifacts a ON a.id=r.artifact_id
           WHERE a.task_id=? AND a.contract_id=? AND a.kind='work'
             AND f.severity IN ('blocker','major')
             AND NOT EXISTS (SELECT 1 FROM finding_resolutions fr WHERE fr.finding_id=f.id)
           ORDER BY f.created_at DESC, f.id`,
        )
        .all(task.id, task.current_contract_id)
    : [];

  const unresolvedPlanFindings = task.current_contract_id
    ? store.db
        .query<FindingRow, [string, string]>(
          `SELECT f.* FROM findings f
           JOIN reviews r ON r.id=f.review_id
           JOIN artifacts a ON a.id=r.artifact_id
           WHERE a.task_id=? AND a.contract_id=? AND a.kind='plan'
             AND f.severity IN ('blocker','major')
             AND NOT EXISTS (SELECT 1 FROM finding_resolutions fr WHERE fr.finding_id=f.id)
           ORDER BY f.created_at DESC, f.id`,
        )
        .all(task.id, task.current_contract_id)
    : [];

  return {
    activeContractDraft,
    activeResearchDraft,
    activePlanDraft,
    latestResearch,
    latestPlan,
    failedRun,
    pendingChecks,
    staleRuns,
    mandatoryPassed,
    mandatoryTotal,
    latestRejectWorkReview,
    latestRejectPlanReview,
    unresolvedWorkFindings,
    unresolvedPlanFindings,
  };
}

export function researchEdit(
  store: Store,
  input: {
    task: string;
    key: string;
    source?: string;
    text?: string;
    oldText?: string;
    newText?: string;
    reqKey?: string;
    session: string;
  },
): ResearchDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const itemKey = keyName(input.key, "research item key");
  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "explorer");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "researching",
      "WRONG_STAGE",
      `Cannot edit research in stage ${task.stage}`,
      4,
    );
    const draft = findActiveResearchDraft(store, task.id);
    ensure(
      draft,
      "NOT_FOUND",
      `No active research draft for task ${task.id}`,
      3,
    );
    const row = store.db
      .query<ResearchDraftItemRow, [string, string]>(
        "SELECT * FROM research_draft_items WHERE draft_id=? AND item_key=?",
      )
      .get(draft.id, itemKey);
    ensure(
      row,
      "NOT_FOUND",
      `Research item ${itemKey} not found in draft ${draft.id}`,
      3,
    );
    const nextSource =
      input.source === undefined
        ? row.source
        : nonempty(input.source, "research source", 500);
    const nextSummary = applyTextEdit(
      row.summary,
      {
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.oldText === undefined ? {} : { oldText: input.oldText }),
        ...(input.newText === undefined ? {} : { newText: input.newText }),
      },
      `research item ${itemKey}`,
      4000,
    );
    let nextReqKey = row.req_key;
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
      nextReqKey = rk;
    }
    const stamp = utc();
    store.db
      .query(
        "UPDATE research_draft_items SET source=?, summary=?, req_key=? WHERE draft_id=? AND item_key=?",
      )
      .run(nextSource, nextSummary, nextReqKey, draft.id, itemKey);
    store.db
      .query(
        "UPDATE research_drafts SET version=version+1, updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "research.item_edited",
      { draftId: draft.id, itemKey },
      stamp,
    );
    return findActiveResearchDraft(store, task.id)!;
  });
}

export function planStepEdit(
  store: Store,
  input: {
    task: string;
    key: string;
    title?: string;
    text?: string;
    oldText?: string;
    newText?: string;
    reqKeys?: string[];
    session: string;
  },
): PlanDraftRow {
  const taskId = identifier(input.task, "task");
  const sessionId = identifier(input.session, "session");
  const stepKey = keyName(input.key, "plan step key");
  return store.write(() => {
    const session = getSessionChecked(store, sessionId);
    const task = getTaskChecked(store, taskId);
    if (session.id !== OPERATOR_SESSION) {
      requireActiveRole(store, task.id, session.id, "planner");
    }
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "planning",
      "WRONG_STAGE",
      `Cannot edit plan in stage ${task.stage}`,
      4,
    );
    const draft = findActivePlanDraft(store, task.id);
    ensure(draft, "NOT_FOUND", `No active plan draft for task ${task.id}`, 3);
    const row = store.db
      .query<PlanDraftStepRow, [string, string]>(
        "SELECT * FROM plan_draft_steps WHERE draft_id=? AND step_key=?",
      )
      .get(draft.id, stepKey);
    ensure(
      row,
      "NOT_FOUND",
      `Plan step ${stepKey} not found in draft ${draft.id}`,
      3,
    );
    const nextTitle =
      input.title === undefined
        ? row.title
        : nonempty(input.title, "plan step title", 200);
    const nextDetail = applyTextEdit(
      row.detail,
      {
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.oldText === undefined ? {} : { oldText: input.oldText }),
        ...(input.newText === undefined ? {} : { newText: input.newText }),
      },
      `plan step ${stepKey}`,
      4000,
    );
    let nextReqKeysJson = row.req_keys_json;
    if (input.reqKeys !== undefined) {
      const normalized = Array.from(
        new Set(input.reqKeys.map((k) => keyName(k, "requirement key"))),
      ).sort();
      ensure(
        task.current_contract_id !== null,
        "WRONG_STAGE",
        "Task has no sealed contract",
        4,
      );
      for (const rk of normalized) {
        const req = store.db
          .query<RequirementRow, [string, string]>(
            "SELECT * FROM requirements WHERE contract_id=? AND req_key=?",
          )
          .get(task.current_contract_id, rk);
        ensure(req, "NOT_FOUND", `Requirement ${rk} not found in contract`, 3);
      }
      nextReqKeysJson = JSON.stringify(normalized);
    }
    const stamp = utc();
    store.db
      .query(
        "UPDATE plan_draft_steps SET title=?, detail=?, req_keys_json=? WHERE draft_id=? AND step_key=?",
      )
      .run(nextTitle, nextDetail, nextReqKeysJson, draft.id, stepKey);
    store.db
      .query(
        "UPDATE plan_drafts SET version=version+1, updated_at=? WHERE id=?",
      )
      .run(stamp, draft.id);
    touchSession(store, session.id, stamp);
    appendEvent(
      store,
      task.id,
      session.id,
      "plan.step_edited",
      { draftId: draft.id, stepKey },
      stamp,
    );
    return findActivePlanDraft(store, task.id)!;
  });
}

export type ResearchShowItem = {
  key: string;
  source: string;
  summary: string;
  reqKey: string | null;
};

export type ResearchShowResult =
  | {
      kind: "artifact";
      artifact: ArtifactRow;
      summary: string;
      nextStep: string | null;
      items: ResearchShowItem[];
    }
  | {
      kind: "draft";
      draft: ResearchDraftRow;
      items: ResearchShowItem[];
    };

export function researchShow(store: Store, id: string): ResearchShowResult {
  const cleanId = identifier(id, "research id");
  if (cleanId.startsWith("RD-")) {
    const draft = store.db
      .query<ResearchDraftRow, [string]>(
        "SELECT * FROM research_drafts WHERE id=?",
      )
      .get(cleanId);
    ensure(draft, "NOT_FOUND", `Research draft ${cleanId} not found`, 3);
    const rows = store.db
      .query<ResearchDraftItemRow, [string]>(
        "SELECT * FROM research_draft_items WHERE draft_id=? ORDER BY item_key",
      )
      .all(draft.id);
    return {
      kind: "draft",
      draft,
      items: rows.map((row) => ({
        key: row.item_key,
        source: row.source,
        summary: row.summary,
        reqKey: row.req_key,
      })),
    };
  }
  const artifact = store.db
    .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
    .get(cleanId);
  ensure(artifact, "NOT_FOUND", `Research artifact ${cleanId} not found`, 3);
  ensure(
    artifact.kind === "research",
    "INVALID_INPUT",
    `Artifact ${cleanId} is kind=${artifact.kind}, expected research`,
    2,
  );
  const parsed = JSON.parse(artifact.body_json) as {
    summary?: unknown;
    nextStep?: unknown;
    items?: unknown;
  };
  const items: ResearchShowItem[] = Array.isArray(parsed.items)
    ? parsed.items.map((item) => {
        const rec = (item ?? {}) as Record<string, unknown>;
        return {
          key: typeof rec.key === "string" ? rec.key : "",
          source: typeof rec.source === "string" ? rec.source : "",
          summary: typeof rec.summary === "string" ? rec.summary : "",
          reqKey: typeof rec.reqKey === "string" ? rec.reqKey : null,
        };
      })
    : [];
  return {
    kind: "artifact",
    artifact,
    summary:
      typeof parsed.summary === "string" ? parsed.summary : artifact.summary,
    nextStep: typeof parsed.nextStep === "string" ? parsed.nextStep : null,
    items,
  };
}
