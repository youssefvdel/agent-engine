import {
  actorSession,
  callerSession,
  chooseSubTask,
  chooseTask,
  getFlag,
  sanitizeMultiline,
  usage,
  verifyFlags,
  type Parsed,
} from "./cli_parser.ts";
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import type { TaskRow } from "./model.ts";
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
      return `${head}\nWAIT task is paused\nNEXT bk task resume ${caller.task.id} --if-version ${caller.task.version} --reason "..."`;
    }
    return `${head}\nWAIT task is paused by operator\nDO wait for 'task resume'`;
  }
  if (caller.task.stage !== "draft" && ctx.activeContractDraft !== null) {
    const d = ctx.activeContractDraft;
    if (
      caller.role === "orchestrator" ||
      caller.role === "planner" ||
      caller.role === "operator"
    ) {
      return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nDO finish contract revision and seal\nNEXT bk contract seal ${caller.task.id} --if-draft-version ${d.version} --if-version ${caller.task.version} --session ${caller.sessionId}`;
    }
    return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nWAIT for contract revision draft to be sealed`;
  }
  if (caller.task.stage === "draft") {
    if (
      caller.role === "orchestrator" ||
      caller.role === "planner" ||
      caller.role === "operator"
    ) {
      return `${head}\nDO start/edit contract draft, add reqs and checks, then seal\nNEXT bk contract show ${caller.task.id}`;
    }
    return `${head}\nWAIT for sealed contract before work begins`;
  }
  if (caller.task.stage === "researching") {
    if (caller.role === "explorer" || caller.role === "operator") {
      return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"} draft=${ctx.activeResearchDraft?.id ?? "none"}\nDO gather findings with 'research add' and submit\nNEXT bk research submit ${caller.task.id} --summary "..." --if-version ${caller.task.version} --session ${caller.sessionId}`;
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
        : "DO add plan steps covering all mandatory reqs, then submit";
      return `${head}\n${line2}\n${line3}\nNEXT bk plan submit ${caller.task.id} --summary "..." --if-version ${caller.task.version} --session ${caller.sessionId}`;
    }
    return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT for planner plan submission`;
  }
  if (caller.task.stage === "plan_review") {
    const planId = ctx.latestPlan?.id ?? "-";
    if (caller.role === "judge" || caller.role === "operator") {
      return `${head}\nREAD plan=${planId} contract=${caller.task.current_contract_id ?? "-"}\nDO review plan and approve or reject\nNEXT bk review show ${planId} --session ${caller.sessionId}`;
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
        return `${head}\n${line2}\nFIX check ${ctx.failedRun.check_key} (${ctx.failedRun.id}) status=${ctx.failedRun.status}${suffix}\nNEXT bk work submit ${caller.task.id} --summary "..." --if-version ${caller.task.version} --session ${caller.sessionId}`;
      }
      if (ctx.latestRejectWorkReview) {
        const fids =
          ctx.unresolvedWorkFindings
            .slice(0, 3)
            .map((f) => f.id)
            .join(",") || "-";
        return `${head}\n${line2}\nFIX review=${ctx.latestRejectWorkReview.id} findings=${fids}\nNEXT bk work submit ${caller.task.id} --summary "..." --if-version ${caller.task.version} --session ${caller.sessionId}`;
      }
      return `${head}\n${line2}\nDO implement changes, commit clean tree, and submit work\nNEXT bk work submit ${caller.task.id} --summary "..." --if-version ${caller.task.version} --session ${caller.sessionId}`;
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
        return `${head}\nCHECK stale_runs=${ctx.staleRuns} pending=${pending}\nNEXT bk check recover ${caller.task.id}`;
      }
      return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal} pending=${pending}\nNEXT bk check run ${caller.task.id} --all --session ${caller.sessionId}`;
    }
    return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for verification checks`;
  }
  if (caller.task.stage === "work_review") {
    if (caller.role === "judge" || caller.role === "operator") {
      return `${head}\nREAD work=${caller.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nDO review work and approve or reject\nNEXT bk review show ${caller.task.current_work_id ?? ""} --session ${caller.sessionId}`;
    }
    return `${head}\nREAD work=${caller.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for judge work review`;
  }
  if (caller.task.stage === "verified") {
    if (caller.role === "operator") {
      return `${head}\nDO deliver verified work=${caller.task.current_work_id ?? "-"}\nNEXT bk task deliver ${caller.task.id} --kind handoff --ref ... --note "..." --if-version ${caller.task.version}`;
    }
    return `${head}\nWAIT for operator 'task deliver ${caller.task.id} --kind handoff --ref ... --note ... --if-version ${caller.task.version}'`;
  }
  return `${head}\nCONTRACT ${caller.task.current_contract_id ?? "-"}\nWAIT stage ${caller.task.stage} workflow`;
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
    const r = engine.startContractDraft({
      task: chooseTask(p.words, p.flags),
      session: actorSession(p.flags),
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
    verifyFlags(p, ["task"], [2, 3]);
    const s = engine.contractSummary(chooseTask(p.words, p.flags));
    if (s.mode === "none") return "EMPTY contract";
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
    const r = engine.sealContract({
      task: chooseTask(p.words, p.flags),
      session: actorSession(p.flags),
      expectedDraftVersion: nonnegativeInteger(
        getFlag(p.flags, "if-draft-version"),
        "if-draft-version",
      ),
      expectedVersion: nonnegativeInteger(
        getFlag(p.flags, "if-version"),
        "if-version",
      ),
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
    const r = engine.addContractRequirement({
      task: taskArg,
      session: actorSession(p.flags),
      key: getFlag(p.flags, "key"),
      title: getFlag(p.flags, "title"),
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
    return `OK draft=${r.id} version=${r.version}`;
  }
  if (action === "req" && sub === "remove") {
    verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
    usage(taskArg !== undefined, "Missing task ID");
    const r = engine.removeContractRequirement({
      task: taskArg,
      session: actorSession(p.flags),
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
    const reqKeys = getFlag(p.flags, "reqs")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const r = engine.addContractCheck({
      task: taskArg,
      session: actorSession(p.flags),
      key: getFlag(p.flags, "key"),
      title: getFlag(p.flags, "title"),
      argv: p.passthrough,
      reqKeys,
      ...(p.flags.has("cwd") ? { cwd: getFlag(p.flags, "cwd") } : {}),
      ...(p.flags.has("timeout")
        ? {
            timeoutSec: nonnegativeInteger(
              getFlag(p.flags, "timeout"),
              "timeout",
              600,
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
    return `OK draft=${r.id} version=${r.version}`;
  }
  if (action === "check" && sub === "remove") {
    verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
    usage(taskArg !== undefined, "Missing task ID");
    const r = engine.removeContractCheck({
      task: taskArg,
      session: actorSession(p.flags),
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
      task: chooseTask(p.words, p.flags),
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
    const r = engine.researchSubmit({
      task: chooseTask(p.words, p.flags),
      summary: getFlag(p.flags, "summary"),
      expectedVersion: nonnegativeInteger(
        getFlag(p.flags, "if-version"),
        "if-version",
      ),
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
    const r = engine.planSubmit({
      task: chooseTask(p.words, p.flags),
      summary: getFlag(p.flags, "summary"),
      expectedVersion: nonnegativeInteger(
        getFlag(p.flags, "if-version"),
        "if-version",
      ),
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
  if (action === "show") {
    verifyFlags(p, ["step"], 3);
    const stepKey = p.flags.get("step");
    const r = engine.planShow({
      id: p.words[2]!,
      ...(stepKey === undefined ? {} : { stepKey }),
    });
    if (r.selectedStep) {
      return [
        `PLAN ${r.plan.id} rev=${r.plan.revision} task=${r.plan.task_id} step=${r.selectedStep.key} order=${r.selectedStep.order}`,
        `TITLE ${preview(r.selectedStep.title, 120)}`,
        `REQS ${r.selectedStep.reqKeys.join(",") || "-"}`,
        `DETAIL ${preview(r.selectedStep.detail, 240)}`,
      ].join("\n");
    }
    return [
      `PLAN ${r.plan.id} rev=${r.plan.revision} task=${r.plan.task_id} contract=${r.plan.contract_id}`,
      `STEPS ${r.steps.length} REQS ${r.coveredReqs.join(",") || "-"}`,
      `SUMMARY ${preview(r.plan.summary, 140)}`,
    ].join("\n");
  }
  if (action === "step") {
    const sub = p.words[2];
    const taskArg = chooseSubTask(p.words, p.flags);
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
      usage(taskArg !== undefined, "Missing task ID");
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
      verifyFlags(p, ["task"], [3, 4]);
      usage(taskArg !== undefined, "Missing task ID");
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
    verifyFlags(p, ["task", "work"], [2, 3]);
    const workId = p.flags.get("work");
    const rows = engine.checkList({
      task: chooseTask(p.words, p.flags),
      ...(workId === undefined ? {} : { workId }),
    });
    if (rows.length === 0) return "EMPTY checks";
    return rows
      .map(
        ({ check, latestRun }) =>
          `CHECK ${check.check_key} mandatory=${check.mandatory} status=${latestRun?.status ?? "none"} attempt=${latestRun?.attempt ?? 0} exit=${latestRun?.exit_code ?? "-"} run=${latestRun?.id ?? "-"}`,
      )
      .join("\n");
  }
  if (action === "show") {
    verifyFlags(p, [], 3);
    const { run, check } = engine.checkShow(p.words[2]!);
    return [
      `CHECK_RUN ${run.id} key=${check.check_key} status=${run.status} attempt=${run.attempt} exit=${run.exit_code ?? "-"} duration_ms=${run.duration_ms ?? "-"}`,
      `TASK ${run.task_id} work=${run.work_artifact_id} snapshot=${run.snapshot_id} error=${run.error_code ?? "-"}`,
      `OBJECTS stdout=${run.stdout_sha256 ? run.stdout_sha256.slice(0, 12) : "-"} stderr=${run.stderr_sha256 ? run.stderr_sha256.slice(0, 12) : "-"}`,
      `SUMMARY ${preview(run.summary ?? "-", 140)}`,
    ].join("\n");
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
  if (action === "show") {
    verifyFlags(p, ["session"], 3);
    const sessionId = p.flags.get("session") ?? process.env.BITDESK_SESSION;
    const r = engine.reviewShow({
      artifactId: p.words[2]!,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    return [
      `ARTIFACT ${r.artifact.id} kind=${r.artifact.kind} rev=${r.artifact.revision} task=${r.artifact.task_id} author=${r.authorAgentId}`,
      `CONTRACT ${r.artifact.contract_id} snapshot=${r.artifact.snapshot_id ?? "-"} checks=${r.passedMandatory}/${r.totalMandatory}`,
      `OPEN_FINDINGS ${r.openFindings}`,
      `SUMMARY ${preview(r.artifact.summary, 140)}`,
    ].join("\n");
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
    const input = {
      artifactId: p.words[2]!,
      note: getFlag(p.flags, "note"),
      expectedVersion: nonnegativeInteger(
        getFlag(p.flags, "if-version"),
        "if-version",
      ),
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
    const r = engine.workSubmit({
      task: chooseTask(p.words, p.flags),
      summary: getFlag(p.flags, "summary"),
      expectedVersion: nonnegativeInteger(
        getFlag(p.flags, "if-version"),
        "if-version",
      ),
      session: callerSession(p.flags),
      ...(worktree === undefined ? {} : { worktree }),
      ...(key === undefined ? {} : { key }),
    });
    return r.outputText;
  }
  if (group === "check") return handleCheck(action, p, engine);
  if (group === "evidence" && action === "show") {
    verifyFlags(p, ["lines"], 3);
    const maxLines = p.flags.has("lines")
      ? nonnegativeInteger(getFlag(p.flags, "lines"), "lines", 200)
      : 40;
    const res = engine.evidenceShow(p.words[2]!, maxLines);
    const header = `OBJECT ${res.row.sha256.slice(0, 12)} bytes=${res.row.byte_size} truncated=${res.truncated ? 1 : 0}`;
    return res.excerpt.length > 0
      ? `${header}\n${sanitizeMultiline(res.excerpt)}`
      : header;
  }
  if (group === "review") return handleReview(action, p, engine);
  return null;
}
