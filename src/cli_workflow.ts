import {
  actorSession,
  callerSession,
  chooseSubTask,
  chooseTask,
  getFlag,
  resolveContractDraftVersion,
  resolveTask,
  resolveTaskVersion,
  sanitizeMultiline,
  usage,
  verifyFlags,
  type Parsed,
} from "./cli_parser.ts";
import { readLiveCheckLastLine } from "./checks.ts";
import type { ContractDetails } from "./contracts.ts";
import { collectFindings, formatFindingsText } from "./handoff.ts";
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import type { TaskRow } from "./model.ts";
import { ensureOrchestratorClaimed } from "./role_simple.ts";
import { nonnegativeInteger, preview, resolveTextInput } from "./validation.ts";

export function formatTaskNext(
  engine: Engine,
  caller: { task: TaskRow; role: string; sessionId: string },
): string {
  const ctx = engine.taskNextContext(caller.task);
  const head = `TASK ${caller.task.id} stage=${caller.task.stage} lane=${caller.task.lane} role=${caller.role} version=${caller.task.version}`;
  if (caller.task.stage === "delivered" || caller.task.stage === "canceled") {
    return `${head}\nDONE task is ${caller.task.stage}`;
  }
  const unmet = engine.unmetDependencies(caller.task.id);
  if (unmet.length > 0) {
    const waiting = unmet
      .slice(0, 3)
      .map((u) => `${u.dependsOnTaskId}(${u.actualStage})`)
      .join(",");
    return `${head}\nBLOCKED waiting on ${waiting}\nDO wait for upstream tasks to reach verified/delivered`;
  }
  if (caller.task.paused === 1) {
    if (caller.role === "operator") {
      return `${head}\nWAIT task is paused\nNEXT bk lead task resume ${caller.task.id} --reason "..."`;
    }
    return `${head}\nWAIT task is paused by operator\nDO wait for 'bk lead task resume'`;
  }
  if (caller.task.stage !== "draft" && ctx.activeContractDraft !== null) {
    const d = ctx.activeContractDraft;
    if (
      caller.role === "orchestrator" ||
      caller.role === "planner" ||
      caller.role === "operator"
    ) {
      return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nDO finish contract revision and seal\nNEXT bk lead finish ${caller.task.id} --session ${caller.sessionId}`;
    }
    return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nWAIT for contract revision draft to be sealed`;
  }
  if (caller.task.stage === "draft") {
    if (
      caller.role === "orchestrator" ||
      caller.role === "planner" ||
      caller.role === "operator"
    ) {
      return `${head}\nDO start/edit contract draft, add reqs and checks, then seal\nNEXT bk lead contract show ${caller.task.id}`;
    }
    return `${head}\nWAIT for sealed contract before work begins`;
  }
  if (caller.task.stage === "researching") {
    if (caller.role === "explorer" || caller.role === "operator") {
      return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"} draft=${ctx.activeResearchDraft?.id ?? "none"}\nDO gather findings with 'bk explore add' and finish\nNEXT bk explore finish ${caller.task.id} --summary "..." --session ${caller.sessionId}`;
    }
    return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT for explorer research submission`;
  }
  if (caller.task.stage === "planning") {
    if (caller.role === "planner" || caller.role === "operator") {
      const line2 = `CONTRACT ${caller.task.current_contract_id ?? "-"} research=${ctx.latestResearch?.id ?? "waived"} draft=${ctx.activePlanDraft?.id ?? "none"}`;
      const line3 = ctx.latestRejectPlanReview
        ? `FIX review=${ctx.latestRejectPlanReview.id} findings=${
            ctx.unresolvedPlanFindings
              .slice(0, 3)
              .map((f) => f.id)
              .join(",") || "-"
          }`
        : "DO add plan steps covering all mandatory reqs, then finish";
      return `${head}\n${line2}\n${line3}\nNEXT bk plan finish ${caller.task.id} --summary "..." --session ${caller.sessionId}`;
    }
    return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT for planner plan submission`;
  }
  if (caller.task.stage === "plan_review") {
    const planId = ctx.latestPlan?.id ?? "-";
    if (caller.role === "judge" || caller.role === "operator") {
      return `${head}\nREAD plan=${planId} contract=${caller.task.current_contract_id ?? "-"}\nDO review plan with 'bk review finish --approve|--reject'\nNEXT bk review show ${planId} --session ${caller.sessionId}`;
    }
    return `${head}\nREAD plan=${planId}\nWAIT for judge plan review`;
  }
  if (caller.task.stage === "building") {
    if (caller.role === "builder" || caller.role === "operator") {
      const line2 = `READ contract=${caller.task.current_contract_id ?? "-"} plan=${caller.task.current_plan_id ?? "-"}`;
      if (ctx.failedRun) {
        const suffix =
          ctx.unresolvedWorkFindings.length > 0
            ? ` findings=${ctx.unresolvedWorkFindings
                .slice(0, 3)
                .map((f) => f.id)
                .join(",")}`
            : "";
        return `${head}\n${line2}\nFIX check ${ctx.failedRun.check_key} (${ctx.failedRun.id}) status=${ctx.failedRun.status}${suffix}\nNEXT bk build finish ${caller.task.id} --summary "..." --session ${caller.sessionId}`;
      }
      if (ctx.latestRejectWorkReview) {
        const fids =
          ctx.unresolvedWorkFindings
            .slice(0, 3)
            .map((f) => f.id)
            .join(",") || "-";
        return `${head}\n${line2}\nFIX review=${ctx.latestRejectWorkReview.id} findings=${fids}\nNEXT bk build finish ${caller.task.id} --summary "..." --session ${caller.sessionId}`;
      }
      return `${head}\n${line2}\nDO implement changes, commit clean tree, and finish\nNEXT bk build finish ${caller.task.id} --summary "..." --session ${caller.sessionId}`;
    }
    return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT for builder work submission`;
  }
  if (caller.task.stage === "verifying") {
    const pending =
      ctx.pendingChecks
        .slice(0, 4)
        .map((c) => `${c.check_key}:${c.status}`)
        .join(",") || "-";
    if (
      caller.role === "builder" ||
      caller.role === "judge" ||
      caller.role === "orchestrator" ||
      caller.role === "operator"
    ) {
      if (ctx.staleRuns > 0) {
        return `${head}\nCHECK stale_runs=${ctx.staleRuns} pending=${pending}\nNEXT bk build check recover ${caller.task.id}`;
      }
      return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal} pending=${pending}\nNEXT bk build check run ${caller.task.id} --all --session ${caller.sessionId}`;
    }
    return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for verification checks`;
  }
  if (caller.task.stage === "work_review") {
    if (caller.role === "judge" || caller.role === "operator") {
      return `${head}\nREAD work=${caller.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nDO review work with 'bk review finish --approve|--reject'\nNEXT bk review show ${caller.task.current_work_id ?? ""} --session ${caller.sessionId}`;
    }
    return `${head}\nREAD work=${caller.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for judge work review`;
  }
  if (caller.task.stage === "verified") {
    if (caller.role === "operator") {
      return `${head}\nDO deliver verified work=${caller.task.current_work_id ?? "-"}\nNEXT bk lead finish ${caller.task.id} --kind handoff --ref main --note "..."`;
    }
    return `${head}\nWAIT for operator 'bk lead finish ${caller.task.id} --kind handoff --ref main --note "..."'`;
  }
  return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT stage ${caller.task.stage} workflow`;
}

export function formatContractDetails(s: ContractDetails): string {
  const lines: string[] = [];
  if (s.mode === "draft") {
    lines.push(
      `DRAFT ${s.draft.id} version=${s.draft.version} status=${s.draft.status} task=${s.draft.task_id}`,
    );
  } else {
    lines.push(
      `CONTRACT ${s.contract.id} rev=${s.contract.revision} task=${s.contract.task_id} digest=${s.contract.digest.slice(0, 12)}`,
    );
  }
  lines.push(`REQS ${s.reqs.length}`);
  for (const r of s.reqs) {
    const kind = r.mandatory === 1 ? "mandatory" : "optional";
    lines.push(`REQ ${r.req_key} [${kind}] ${sanitizeMultiline(r.title)}`);
    if (r.detail.trim().length > 0 && r.detail.trim() !== r.title.trim()) {
      lines.push(`  ${sanitizeMultiline(r.detail)}`);
    }
  }
  lines.push(`CHECKS ${s.checks.length}`);
  if (s.mode === "draft") {
    for (const c of s.checks) {
      const kind = c.mandatory === 1 ? "mandatory" : "optional";
      const timeout = c.timeout_sec === 0 ? "unlimited" : `${c.timeout_sec}s`;
      let reqs = "-";
      try {
        const parsed = JSON.parse(c.req_keys_json) as unknown;
        if (Array.isArray(parsed)) {
          const list = parsed.filter((x): x is string => typeof x === "string");
          if (list.length > 0) reqs = list.join(",");
        }
      } catch {
        // Leave default "-".
      }
      lines.push(
        `CHECK ${c.check_key} [${kind}] timeout=${timeout} cwd=${c.cwd_rel} reqs=${reqs} argv=${c.argv_json}`,
      );
    }
  } else {
    for (const c of s.checks) {
      const kind = c.mandatory === 1 ? "mandatory" : "optional";
      const timeout = c.timeout_sec === 0 ? "unlimited" : `${c.timeout_sec}s`;
      const reqs = s.checkReqKeys[c.check_key]?.join(",") || "-";
      lines.push(
        `CHECK ${c.check_key} [${kind}] timeout=${timeout} cwd=${c.cwd_rel} reqs=${reqs} argv=${c.argv_json}`,
      );
    }
  }
  return lines.join("\n");
}

function handleContract(
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (action === "start") {
    verifyFlags(
      p,
      ["task", "session", "waive-research", "revise", "if-version"],
      [2, 3],
    );
    const revise = p.bools.has("revise");
    if (revise && !p.flags.has("if-version")) {
      throw new BitDeskError("USAGE", "--revise requires --if-version", 2);
    }
    if (!revise && p.flags.has("if-version")) {
      throw new BitDeskError("USAGE", "--if-version requires --revise", 2);
    }
    const waive = p.flags.get("waive-research");
    const taskId = chooseTask(p.words, p.flags);
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskId, session);
    const r = engine.startContractDraft({
      task: taskId,
      session,
      ...(waive === undefined ? {} : { waiveResearchReason: waive }),
      ...(revise
        ? {
            revise: true,
            expectedVersion: nonnegativeInteger(
              getFlag(p.flags, "if-version"),
              "if-version",
            ),
          }
        : {}),
    });
    return `OK draft=${r.id} version=${r.version} status=${r.status}`;
  }
  if (action === "show") {
    verifyFlags(p, ["task", "session", "full"], [2, 3]);
    const s = engine.contractSummary(resolveTask(engine, p.words, p.flags));
    if (s.mode === "none") return "EMPTY contract";
    if (p.bools.has("full")) return formatContractDetails(s);
    if (s.mode === "draft") {
      const rk = s.reqs.map((r) => r.req_key).join(",") || "-";
      const ck = s.checks.map((c) => c.check_key).join(",") || "-";
      return `DRAFT ${s.draft.id} version=${s.draft.version} status=${s.draft.status}\nREQS ${s.reqs.length}: ${rk}\nCHECKS ${s.checks.length}: ${ck}`;
    }
    const rk = s.reqs.map((r) => r.req_key).join(",") || "-";
    const ck = s.checks.map((c) => c.check_key).join(",") || "-";
    return `CONTRACT ${s.contract.id} rev=${s.contract.revision} digest=${s.contract.digest.slice(0, 12)}\nREQS ${s.reqs.length}: ${rk}\nCHECKS ${s.checks.length}: ${ck}`;
  }
  if (action === "seal") {
    verifyFlags(
      p,
      ["task", "session", "if-draft-version", "if-version"],
      [2, 3],
    );
    const taskId = resolveTask(engine, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskId, session);
    const r = engine.sealContract({
      task: taskId,
      session,
      expectedDraftVersion: resolveContractDraftVersion(
        engine,
        taskId,
        p.flags,
      ),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
    });
    return `OK contract=${r.contract.id} rev=${r.contract.revision} stage=${r.task.stage} version=${r.task.version}`;
  }
  const sub = p.words[2];
  const taskArg = chooseSubTask(p.words, p.flags);
  if (action === "req" && sub === "add") {
    verifyFlags(
      p,
      [
        "task",
        "session",
        "key",
        "title",
        "text",
        "text-file",
        "optional",
        "if-draft-version",
      ],
      [3, 4],
    );
    usage(taskArg !== undefined, "Missing task ID");
    const detail = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "requirement detail",
      4000,
    );
    let key = p.flags.get("key");
    if (key === undefined) {
      const summary = engine.contractSummary(taskArg);
      const existing = new Set(
        summary.mode === "draft" ? summary.reqs.map((r) => r.req_key) : [],
      );
      let n = 1;
      while (existing.has(`REQ-${n}`)) n++;
      key = `REQ-${n}`;
    }
    const title = p.flags.get("title") ?? detail.split("\n")[0]!.slice(0, 80);
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.addContractRequirement({
      task: taskArg,
      session,
      key,
      title,
      detail,
      mandatory: !p.bools.has("optional"),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK key=${key} draft=${r.id} version=${r.version}`;
  }
  if (action === "req" && sub === "remove") {
    verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
    usage(taskArg !== undefined, "Missing task ID");
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.removeContractRequirement({
      task: taskArg,
      session,
      key: getFlag(p.flags, "key"),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK draft=${r.id} version=${r.version}`;
  }
  if (action === "req" && sub === "edit") {
    verifyFlags(
      p,
      [
        "task",
        "session",
        "key",
        "title",
        "text",
        "old",
        "new",
        "optional",
        "if-draft-version",
      ],
      [3, 4],
    );
    usage(taskArg !== undefined, "Missing task ID");
    const key = getFlag(p.flags, "key");
    const title = p.flags.get("title");
    const text = p.flags.get("text");
    const oldText = p.flags.get("old");
    const newText = p.flags.get("new");
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.editContractRequirement({
      task: taskArg,
      session,
      key,
      ...(title === undefined ? {} : { title }),
      ...(text === undefined ? {} : { text }),
      ...(oldText === undefined ? {} : { oldText }),
      ...(newText === undefined ? {} : { newText }),
      ...(p.bools.has("optional") ? { mandatory: false } : {}),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK edited key=${key} draft=${r.id} version=${r.version}`;
  }
  if (action === "check" && sub === "add") {
    verifyFlags(
      p,
      [
        "task",
        "session",
        "key",
        "title",
        "reqs",
        "cwd",
        "timeout",
        "optional",
        "if-draft-version",
      ],
      [3, 4],
      true,
    );
    usage(taskArg !== undefined, "Missing task ID");
    const summary = engine.contractSummary(taskArg);
    let key = p.flags.get("key");
    if (key === undefined) {
      const existing = new Set(
        summary.mode === "draft" ? summary.checks.map((c) => c.check_key) : [],
      );
      let n = 1;
      while (existing.has(`ACC-${n}`)) n++;
      key = `ACC-${n}`;
    }
    const reqKeys = p.flags.has("reqs")
      ? getFlag(p.flags, "reqs")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : summary.mode === "draft"
        ? summary.reqs.map((r) => r.req_key)
        : [];
    const title =
      p.flags.get("title") ?? (p.passthrough.join(" ").slice(0, 80) || key);
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.addContractCheck({
      task: taskArg,
      session,
      key,
      title,
      argv: p.passthrough,
      reqKeys,
      ...(p.flags.has("cwd") ? { cwd: getFlag(p.flags, "cwd") } : {}),
      ...(p.flags.has("timeout")
        ? {
            timeoutSec: nonnegativeInteger(
              getFlag(p.flags, "timeout"),
              "timeout",
            ),
          }
        : {}),
      mandatory: !p.bools.has("optional"),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK key=${key} draft=${r.id} version=${r.version}`;
  }
  if (action === "check" && sub === "remove") {
    verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
    usage(taskArg !== undefined, "Missing task ID");
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.removeContractCheck({
      task: taskArg,
      session,
      key: getFlag(p.flags, "key"),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK draft=${r.id} version=${r.version}`;
  }
  if (action === "check" && sub === "edit") {
    verifyFlags(
      p,
      [
        "task",
        "session",
        "key",
        "title",
        "reqs",
        "cwd",
        "timeout",
        "optional",
        "if-draft-version",
      ],
      [3, 4],
      true,
    );
    usage(taskArg !== undefined, "Missing task ID");
    const key = getFlag(p.flags, "key");
    const title = p.flags.get("title");
    const reqKeys = p.flags.has("reqs")
      ? getFlag(p.flags, "reqs")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const session = actorSession(p.flags);
    ensureOrchestratorClaimed(engine, taskArg, session);
    const r = engine.editContractCheck({
      task: taskArg,
      session,
      key,
      ...(title === undefined ? {} : { title }),
      ...(p.passthrough.length > 0 ? { argv: p.passthrough } : {}),
      ...(reqKeys === undefined ? {} : { reqKeys }),
      ...(p.flags.has("cwd") ? { cwd: getFlag(p.flags, "cwd") } : {}),
      ...(p.flags.has("timeout")
        ? {
            timeoutSec: nonnegativeInteger(
              getFlag(p.flags, "timeout"),
              "timeout",
            ),
          }
        : {}),
      ...(p.bools.has("optional") ? { mandatory: false } : {}),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
    });
    return `OK edited key=${key} draft=${r.id} version=${r.version}`;
  }
  return null;
}

function handleResearch(
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (action === "add") {
    verifyFlags(
      p,
      [
        "task",
        "key",
        "source",
        "text",
        "text-file",
        "req",
        "if-draft-version",
        "session",
      ],
      [2, 3],
    );
    const text = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "research summary",
      4000,
    );
    const reqKey = p.flags.get("req");
    const r = engine.researchAdd({
      task: resolveTask(engine, p.words, p.flags),
      key: getFlag(p.flags, "key"),
      source: getFlag(p.flags, "source"),
      text,
      ...(reqKey === undefined ? {} : { reqKey }),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
      session: actorSession(p.flags),
    });
    return `OK draft=${r.id} version=${r.version}`;
  }
  if (action === "submit") {
    verifyFlags(
      p,
      ["task", "summary", "if-version", "if-draft-version", "session", "key"],
      [2, 3],
    );
    const key = p.flags.get("key");
    const taskId = resolveTask(engine, p.words, p.flags);
    const r = engine.researchSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
      session: actorSession(p.flags),
      ...(key === undefined ? {} : { key }),
    });
    return r.outputText;
  }
  return null;
}

function handlePlan(
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (action === "submit") {
    verifyFlags(
      p,
      ["task", "summary", "if-version", "if-draft-version", "session", "key"],
      [2, 3],
    );
    const key = p.flags.get("key");
    const taskId = resolveTask(engine, p.words, p.flags);
    const r = engine.planSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      ...(p.flags.has("if-draft-version")
        ? {
            expectedDraftVersion: nonnegativeInteger(
              getFlag(p.flags, "if-draft-version"),
              "if-draft-version",
            ),
          }
        : {}),
      session: actorSession(p.flags),
      ...(key === undefined ? {} : { key }),
    });
    return r.outputText;
  }
  if (action === "step") {
    const sub = p.words[2];
    if (sub === "add") {
      verifyFlags(
        p,
        [
          "task",
          "key",
          "title",
          "text",
          "text-file",
          "reqs",
          "if-draft-version",
          "session",
        ],
        [3, 4],
      );
      const taskArg = resolveTask(engine, p.words, p.flags, 3);
      const detail = resolveTextInput(
        p.flags.get("text"),
        p.flags.get("text-file"),
        "plan step detail",
        4000,
      );
      const reqKeys = p.flags.has("reqs")
        ? getFlag(p.flags, "reqs")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const r = engine.planStepAdd({
        task: taskArg,
        key: getFlag(p.flags, "key"),
        title: getFlag(p.flags, "title"),
        text: detail,
        reqKeys,
        ...(p.flags.has("if-draft-version")
          ? {
              expectedDraftVersion: nonnegativeInteger(
                getFlag(p.flags, "if-draft-version"),
                "if-draft-version",
              ),
            }
          : {}),
        session: actorSession(p.flags),
      });
      return `OK draft=${r.id} version=${r.version}`;
    }
    if (sub === "list") {
      verifyFlags(p, ["task", "session"], [3, 4]);
      const taskArg = resolveTask(engine, p.words, p.flags, 3);
      const steps = engine.planStepList(taskArg);
      if (steps.length === 0) return "EMPTY steps";
      return steps
        .map(
          (s) =>
            `STEP ${s.key} "${preview(s.title, 60)}" reqs=${s.reqKeys.join(",") || "-"}`,
        )
        .join("\n");
    }
  }
  return null;
}

function handleCheck(
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (action === "list") {
    verifyFlags(p, ["task", "work", "session", "json"], [2, 3]);
    const workId = p.flags.get("work");
    const rows = engine.checkList({
      task: resolveTask(engine, p.words, p.flags),
      ...(workId === undefined ? {} : { workId }),
    });
    if (p.bools.has("json")) {
      return JSON.stringify(
        rows.map(({ check, latestRun }) => ({
          key: check.check_key,
          mandatory: check.mandatory === 1,
          timeoutSec: check.timeout_sec,
          cwd: check.cwd_rel,
          latestRun,
        })),
      );
    }
    if (rows.length === 0) return "EMPTY checks";
    return rows
      .map(({ check, latestRun }) => {
        if (!latestRun) {
          return `CHECK ${check.check_key} mandatory=${check.mandatory} status=none attempt=0 exit=- run=-`;
        }
        const elapsedMs =
          latestRun.duration_ms !== null
            ? latestRun.duration_ms
            : latestRun.started_at
              ? Math.max(0, Date.now() - Date.parse(latestRun.started_at))
              : 0;
        const lastLine =
          latestRun.status === "running"
            ? readLiveCheckLastLine(engine.store.directory, latestRun.id)
            : latestRun.summary
              ? preview(latestRun.summary, 80)
              : null;
        const lastPart = lastLine ? ` last="${lastLine}"` : "";
        return `CHECK ${check.check_key} mandatory=${check.mandatory} status=${latestRun.status} attempt=${latestRun.attempt} exit=${latestRun.exit_code ?? "-"} elapsed_ms=${elapsedMs} run=${latestRun.id}${lastPart}`;
      })
      .join("\n");
  }
  if (action === "tail") {
    verifyFlags(p, ["task", "lines", "stderr", "session", "json"], [2, 3]);
    const target = p.words[2] ?? resolveTask(engine, p.words, p.flags);
    const lines = p.flags.has("lines")
      ? nonnegativeInteger(getFlag(p.flags, "lines"), "lines", 5000)
      : 40;
    const res = engine.checkTail(target, {
      lines,
      stderr: p.bools.has("stderr"),
    });
    if (p.bools.has("json")) {
      return JSON.stringify({
        runId: res.run.id,
        key: res.check.check_key,
        status: res.run.status,
        stream: res.stream,
        live: res.live,
        elapsedMs: res.elapsedMs,
        totalLines: res.totalLines,
        text: res.text,
      });
    }
    const header = `CHECK_TAIL ${res.run.id} key=${res.check.check_key} status=${res.run.status} stream=${res.stream} live=${res.live ? 1 : 0} elapsed_ms=${res.elapsedMs} lines=${res.totalLines}`;
    return res.text.length > 0
      ? `${header}\n${sanitizeMultiline(res.text)}`
      : header;
  }
  if (action === "recover") {
    verifyFlags(p, ["task"], [2, 3]);
    const positional = p.words[2];
    const named = p.flags.get("task");
    usage(
      !(positional && named),
      "Provide task ID either as positional or --task, not both",
    );
    const count = engine.checkRecover(positional ?? named);
    return `OK recovered=${count}`;
  }
  if (action === "run") {
    throw new BitDeskError(
      "INTERNAL",
      "Use async CLI entrypoint for 'check run'",
      9,
    );
  }
  return null;
}

function handleReview(
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (action === "findings") {
    verifyFlags(p, ["task", "session", "json"], [2, 3]);
    const target = p.words[2] ?? resolveTask(engine, p.words, p.flags);
    const res = collectFindings(engine.store, target);
    if (p.bools.has("json")) {
      return JSON.stringify(res);
    }
    return formatFindingsText(res.items);
  }
  if (action === "finding" && p.words[2] === "add") {
    verifyFlags(p, ["severity", "text", "text-file", "req", "session"], 4);
    const text = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "finding description",
      4000,
    );
    const reqKey = p.flags.get("req");
    const r = engine.reviewFindingAdd({
      artifactId: p.words[3]!,
      severity: getFlag(p.flags, "severity"),
      text,
      ...(reqKey === undefined ? {} : { reqKey }),
      session: callerSession(p.flags),
    });
    return `OK finding=${r.id} artifact=${r.artifact_id} severity=${r.severity}`;
  }
  if (action === "finding" && p.words[2] === "resolve") {
    verifyFlags(
      p,
      ["finding", "artifact", "resolution", "text", "text-file", "session"],
      3,
    );
    const text = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "resolution explanation",
      2000,
    );
    const r = engine.reviewFindingResolve({
      findingId: getFlag(p.flags, "finding"),
      artifactId: getFlag(p.flags, "artifact"),
      resolution: getFlag(p.flags, "resolution"),
      text,
      session: actorSession(p.flags),
    });
    return `OK resolved=${r.finding_id} artifact=${r.resolving_artifact_id} resolution=${r.resolution}`;
  }
  if (action === "approve" || action === "reject") {
    verifyFlags(p, ["note", "if-version", "session", "key"], 3);
    const key = p.flags.get("key");
    const artifactId = p.words[2]!;
    const expectedVersion = p.flags.has("if-version")
      ? nonnegativeInteger(getFlag(p.flags, "if-version"), "if-version")
      : (() => {
          const row = engine.store.db
            .query<{ task_id: string }, [string]>(
              "SELECT task_id FROM artifacts WHERE id=?",
            )
            .get(artifactId);
          if (!row) {
            throw new BitDeskError(
              "NOT_FOUND",
              `Artifact ${artifactId} not found`,
              3,
            );
          }
          return engine.task(row.task_id).version;
        })();
    const input = {
      artifactId,
      note: getFlag(p.flags, "note"),
      expectedVersion,
      session: callerSession(p.flags),
      ...(key === undefined ? {} : { key }),
    };
    const r =
      action === "approve"
        ? engine.reviewApprove(input)
        : engine.reviewReject(input);
    return r.outputText;
  }
  return null;
}

export function dispatchWorkflowGroup(
  group: string,
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (group === "contract") return handleContract(action, p, engine);
  if (group === "research") return handleResearch(action, p, engine);
  if (group === "plan") return handlePlan(action, p, engine);
  if (group === "work" && action === "submit") {
    verifyFlags(
      p,
      ["task", "summary", "if-version", "session", "worktree", "key"],
      [2, 3],
    );
    const worktree = p.flags.get("worktree");
    const key = p.flags.get("key");
    const taskId = resolveTask(engine, p.words, p.flags);
    const r = engine.workSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session: callerSession(p.flags),
      ...(worktree === undefined ? {} : { worktree }),
      ...(key === undefined ? {} : { key }),
    });
    return r.outputText;
  }
  if (group === "check") return handleCheck(action, p, engine);
  if (group === "review") return handleReview(action, p, engine);
  return null;
}
