import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch, dispatchAsync } from "../src/cli.ts";
import { OPERATOR_SESSION, Store } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { BitDeskError, type ErrorCode } from "../src/errors.ts";
import type { Role } from "../src/validation.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-feature-"));
  const home = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Feature Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "feature@example.invalid",
  ]);
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "initial"]);
  const engine = new Engine(new Store({ home, initialize: true }));
  const fixture = { root, home, repo, engine };
  created.push(fixture);
  return fixture;
}

afterEach(() => {
  for (const f of created.splice(0)) {
    try {
      f.engine.close();
    } catch {
      // Already closed.
    }
    rmSync(f.root, { recursive: true, force: true });
  }
});

function errorCode(fn: () => unknown, code: ErrorCode): void {
  try {
    fn();
    throw new Error(`Expected ${code}, but operation succeeded`);
  } catch (error) {
    if (!(error instanceof BitDeskError)) throw error;
    expect(error.code).toBe(code);
  }
}

function field(output: string, key: string): string {
  const m = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(output);
  if (!m?.[1]) throw new Error(`Missing field ${key} in: ${output}`);
  return m[1];
}

function commitRepoFile(repo: string, name: string, content: string): void {
  writeFileSync(join(repo, name), content);
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", `update ${name}`]);
}

function setupTeam(f: Fixture, taskId: string, roles: Role[]) {
  const sessions: Partial<Record<Role, string>> = {};
  const agents: Partial<Record<Role, string>> = {};
  let version = f.engine.task(taskId).version;
  for (const r of roles) {
    const ag = f.engine.registerAgent({
      name: `Agent-${r}`,
      provider: r === "judge" ? "external" : "opencode",
    });
    const sess = f.engine.startSession({ agent: ag.id });
    f.engine.assign({
      task: taskId,
      session: sess.id,
      role: r,
      expectedVersion: version,
    });
    version++;
    f.engine.claim({ task: taskId, session: sess.id, role: r });
    version++;
    agents[r] = ag.id;
    sessions[r] = sess.id;
  }
  return {
    agents: agents as Record<Role, string>,
    sessions: sessions as Record<Role, string>,
    version,
  };
}

function setupFeatureContract(
  f: Fixture,
  opts: { waiveResearchReason?: string; extraOptionalReq?: boolean } = {},
) {
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Feature Project",
  }).project;
  const task = f.engine.createTask({
    project: project.id,
    title: "Implement feature",
    goal: "Full feature lane end-to-end",
    lane: "feature",
  });

  f.engine.startContractDraft({
    task: task.id,
    session: OPERATOR_SESSION,
    ...(opts.waiveResearchReason === undefined
      ? {}
      : { waiveResearchReason: opts.waiveResearchReason }),
  });
  let draftVer = 0;
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "Core behavior",
    detail: "Implement primary endpoint",
    expectedDraftVersion: draftVer++,
  });
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-2",
    title: "Edge handling",
    detail: "Handle edge inputs",
    expectedDraftVersion: draftVer++,
  });
  if (opts.extraOptionalReq) {
    f.engine.addContractRequirement({
      task: task.id,
      session: OPERATOR_SESSION,
      key: "REQ-OPT",
      title: "Nice to have",
      detail: "Optional telemetry",
      mandatory: false,
      expectedDraftVersion: draftVer++,
    });
  }
  f.engine.addContractCheck({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "Verify repository",
    argv: ["test", "-f", "app.ts"],
    reqKeys: ["REQ-1", "REQ-2"],
    expectedDraftVersion: draftVer++,
  });
  const sealed = f.engine.sealContract({
    task: task.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: draftVer,
    expectedVersion: 0,
  });
  return { project, task: sealed.task, contract: sealed.contract };
}

test("happy-path feature lane reaches delivered via CLI with <=4 line task next across all stages", async () => {
  const f = createFixture();
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Feature CLI",
  }).project;
  const task = f.engine.createTask({
    project: project.id,
    title: "Feature CLI",
    goal: "Run all 10 stages cleanly",
    lane: "feature",
  });
  const team = setupTeam(f, task.id, [
    "orchestrator",
    "explorer",
    "planner",
    "builder",
    "judge",
  ]);

  const checkNext = (session: string, expectedStage: string) => {
    const out = dispatch(["next", task.id, "--session", session], f.home);
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines[0]).toContain(`stage=${expectedStage}`);
    return out;
  };

  // Stage: draft
  expect(checkNext(team.sessions.orchestrator, "draft")).toContain("contract");
  expect(checkNext(team.sessions.builder, "draft")).toContain("WAIT");

  // Seal contract
  let tVer = f.engine.task(task.id).version;
  expect(
    dispatch(
      [
        "lead",
        "contract",
        "start",
        task.id,
        "--session",
        team.sessions.orchestrator,
      ],
      f.home,
    ),
  ).toContain("OK draft=");
  expect(
    dispatch(
      [
        "lead",
        "contract",
        "req",
        "add",
        task.id,
        "--key",
        "REQ-1",
        "--title",
        "Feature spec",
        "--text",
        "Deliver feature",
        "--if-draft-version",
        "0",
        "--session",
        team.sessions.orchestrator,
      ],
      f.home,
    ),
  ).toContain("version=1");
  expect(
    dispatch(
      [
        "lead",
        "contract",
        "check",
        "add",
        task.id,
        "--key",
        "ACC-1",
        "--title",
        "Pass check",
        "--reqs",
        "REQ-1",
        "--if-draft-version",
        "1",
        "--session",
        team.sessions.orchestrator,
        "--",
        "test",
        "-f",
        "feature.ts",
      ],
      f.home,
    ),
  ).toContain("version=2");
  expect(
    dispatch(
      [
        "lead",
        "contract",
        "seal",
        task.id,
        "--if-draft-version",
        "2",
        "--if-version",
        String(tVer),
        "--session",
        team.sessions.orchestrator,
      ],
      f.home,
    ),
  ).toContain("stage=researching");

  // Stage: researching
  expect(checkNext(team.sessions.explorer, "researching")).toContain(
    "research submit",
  );
  expect(checkNext(team.sessions.planner, "researching")).toContain("WAIT");
  const researchFile = join(f.root, "research.txt");
  writeFileSync(researchFile, "Inspected src/app.ts and module layout");
  expect(
    dispatch(
      [
        "explore",
        "add",
        task.id,
        "--key",
        "R1",
        "--source",
        "app.ts",
        "--text-file",
        researchFile,
        "--req",
        "REQ-1",
        "--session",
        team.sessions.explorer,
      ],
      f.home,
    ).split("\n")[0],
  ).toBe(
    `OK draft=${f.engine.store.db.query<{ id: string }, [string]>("SELECT id FROM research_drafts WHERE task_id=?").get(task.id)!.id} version=1`,
  );
  tVer = f.engine.task(task.id).version;
  const rsOut = dispatch(
    [
      "explore",
      "submit",
      task.id,
      "--summary",
      "Codebase ready for feature",
      "--if-version",
      String(tVer),
      "--if-draft-version",
      "1",
      "--session",
      team.sessions.explorer,
      "--key",
      "rs-1",
    ],
    f.home,
  );
  expect(rsOut).toContain("stage=planning");
  const rsId = field(rsOut, "research");
  const artReqsRs = f.engine.store.db
    .query<{ cnt: number }, [string]>(
      "SELECT count(*) AS cnt FROM artifact_requirements WHERE artifact_id=?",
    )
    .get(rsId);
  expect(artReqsRs?.cnt).toBe(1);

  // Stage: planning
  expect(checkNext(team.sessions.planner, "planning")).toContain("plan submit");
  expect(checkNext(team.sessions.builder, "planning")).toContain("WAIT");
  const stepFile = join(f.root, "step.txt");
  writeFileSync(stepFile, "Create feature.ts exporting featureOk = true");
  expect(
    dispatch(
      [
        "plan",
        "step",
        "add",
        task.id,
        "--key",
        "P-1",
        "--title",
        "Add feature module",
        "--text-file",
        stepFile,
        "--reqs",
        "REQ-1",
        "--session",
        team.sessions.planner,
      ],
      f.home,
    ),
  ).toContain("version=1");
  expect(dispatch(["plan", "step", "list", task.id], f.home)).toContain(
    'STEP P-1 "Add feature module" reqs=REQ-1',
  );
  tVer = f.engine.task(task.id).version;
  const plOut = dispatch(
    [
      "plan",
      "submit",
      task.id,
      "--summary",
      "Single-step feature plan",
      "--if-version",
      String(tVer),
      "--if-draft-version",
      "1",
      "--session",
      team.sessions.planner,
      "--key",
      "pl-1",
    ],
    f.home,
  );
  expect(plOut).toContain("stage=plan_review");
  const plId = field(plOut, "plan");
  // current_plan_id remains null until judge approves
  expect(f.engine.task(task.id).current_plan_id).toBeNull();
  const planShowTask = dispatch(["show", plId], f.home);
  expect(planShowTask.split("\n").length).toBeLessThanOrEqual(4);
  expect(planShowTask).toContain(`PLAN ${plId}`);
  const planShowStep = dispatch(["show", plId, "--step", "P-1"], f.home);
  expect(planShowStep.split("\n").length).toBeLessThanOrEqual(4);
  expect(planShowStep).toContain("step=P-1");

  // Stage: plan_review
  expect(checkNext(team.sessions.judge, "plan_review")).toContain(
    `show ${plId}`,
  );
  expect(checkNext(team.sessions.planner, "plan_review")).toContain("WAIT");
  expect(
    dispatch(["show", plId, "--session", team.sessions.judge], f.home),
  ).toContain(`ARTIFACT ${plId} kind=plan`);
  tVer = f.engine.task(task.id).version;
  expect(
    dispatch(
      [
        "review",
        "approve",
        plId,
        "--note",
        "Plan covers REQ-1 cleanly",
        "--if-version",
        String(tVer),
        "--session",
        team.sessions.judge,
      ],
      f.home,
    ),
  ).toContain("stage=building");
  expect(f.engine.task(task.id).current_plan_id).toBe(plId);

  // Stage: building
  expect(checkNext(team.sessions.builder, "building")).toContain("work submit");
  expect(checkNext(team.sessions.judge, "building")).toContain("WAIT");
  commitRepoFile(f.repo, "feature.ts", "export const featureOk = true;\n");
  tVer = f.engine.task(task.id).version;
  const workOut = dispatch(
    [
      "build",
      "submit",
      task.id,
      "--summary",
      "Implemented feature.ts",
      "--if-version",
      String(tVer),
      "--session",
      team.sessions.builder,
    ],
    f.home,
  );
  expect(workOut).toContain("stage=verifying");
  const workId = field(workOut, "work");
  const workArtifact = f.engine.store.db
    .query<{ plan_artifact_id: string | null }, [string]>(
      "SELECT plan_artifact_id FROM artifacts WHERE id=?",
    )
    .get(workId);
  expect(workArtifact?.plan_artifact_id).toBe(plId);

  // Stage: verifying
  expect(checkNext(team.sessions.builder, "verifying")).toContain("check run");
  expect(checkNext(team.sessions.explorer, "verifying")).toContain("WAIT");
  const checkOut = await dispatchAsync(
    [
      "build",
      "check",
      "run",
      task.id,
      "--all",
      "--session",
      team.sessions.builder,
    ],
    f.home,
  );
  expect(checkOut).toContain("stage=work_review");

  // Stage: work_review
  expect(checkNext(team.sessions.judge, "work_review")).toContain(
    `show ${workId}`,
  );
  expect(checkNext(team.sessions.builder, "work_review")).toContain("WAIT");
  tVer = f.engine.task(task.id).version;
  expect(
    dispatch(
      [
        "review",
        "approve",
        workId,
        "--note",
        "Feature verified",
        "--if-version",
        String(tVer),
        "--session",
        team.sessions.judge,
      ],
      f.home,
    ),
  ).toContain("stage=verified");

  // Stage: verified
  expect(checkNext(team.sessions.builder, "verified")).toContain("WAIT");
  expect(checkNext(OPERATOR_SESSION, "verified")).toContain("task deliver");

  // Stage: delivered
  tVer = f.engine.task(task.id).version;
  expect(
    dispatch(
      [
        "lead",
        "task",
        "deliver",
        task.id,
        "--kind",
        "handoff",
        "--ref",
        "refs/heads/main",
        "--note",
        "Delivered feature",
        "--if-version",
        String(tVer),
      ],
      f.home,
    ),
  ).toContain("stage=delivered");
  expect(checkNext(OPERATOR_SESSION, "delivered")).toContain("DONE");
  expect(checkNext(team.sessions.builder, "delivered")).toContain("DONE");
});

test("research_waived feature task skips researching directly to planning", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Well-understood existing module",
  });
  expect(task.stage).toBe("planning");
  const team = setupTeam(f, task.id, ["planner", "judge"]);
  const nextOut = dispatch(
    ["next", task.id, "--session", team.sessions.planner],
    f.home,
  );
  expect(nextOut).toContain("research=waived");
  expect(nextOut.split("\n").length).toBeLessThanOrEqual(4);
});

test("plan submit blocks when any mandatory contract requirement is unaddressed", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Known code",
    extraOptionalReq: true,
  });
  const team = setupTeam(f, task.id, ["planner"]);

  // Cover REQ-1 and REQ-OPT, but leave mandatory REQ-2 uncovered.
  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Only REQ-1",
    text: "Does REQ-1 and optional",
    reqKeys: ["REQ-1", "REQ-OPT"],
    session: team.sessions.planner,
  });

  errorCode(
    () =>
      f.engine.planSubmit({
        task: task.id,
        summary: "Incomplete plan",
        expectedVersion: f.engine.task(task.id).version,
        session: team.sessions.planner,
      }),
    "INVALID_INPUT",
  );

  // Add second step covering REQ-2 -> plan submit succeeds even if REQ-OPT wasn't required.
  f.engine.planStepAdd({
    task: task.id,
    key: "P-2",
    title: "Cover REQ-2",
    text: "Handles edge cases",
    reqKeys: ["REQ-2"],
    session: team.sessions.planner,
  });
  const submitted = f.engine.planSubmit({
    task: task.id,
    summary: "Complete plan",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.planner,
  });
  expect(submitted.task.stage).toBe("plan_review");
});

test("same-agent_id plan review is blocked across two separate sessions", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Skip research",
  });
  const sharedAgent = f.engine.registerAgent({
    name: "DualRoleAgent",
    provider: "opencode",
  });
  const plannerSess = f.engine.startSession({ agent: sharedAgent.id });
  const judgeSess = f.engine.startSession({ agent: sharedAgent.id });

  let ver = f.engine.task(task.id).version;
  f.engine.assign({
    task: task.id,
    session: plannerSess.id,
    role: "planner",
    expectedVersion: ver,
  });
  f.engine.claim({ task: task.id, session: plannerSess.id, role: "planner" });
  ver += 2;
  f.engine.assign({
    task: task.id,
    session: judgeSess.id,
    role: "judge",
    expectedVersion: ver,
  });
  f.engine.claim({ task: task.id, session: judgeSess.id, role: "judge" });

  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Step 1",
    text: "Cover all",
    reqKeys: ["REQ-1", "REQ-2"],
    session: plannerSess.id,
  });
  const submitted = f.engine.planSubmit({
    task: task.id,
    summary: "Plan by shared agent",
    expectedVersion: f.engine.task(task.id).version,
    session: plannerSess.id,
  });

  errorCode(
    () =>
      f.engine.reviewFindingAdd({
        artifactId: submitted.plan.id,
        severity: "major",
        text: "Self finding",
        session: judgeSess.id,
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: submitted.plan.id,
        note: "Self approve",
        expectedVersion: submitted.task.version,
        session: judgeSess.id,
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.reviewReject({
        artifactId: submitted.plan.id,
        note: "Self reject",
        expectedVersion: submitted.task.version,
        session: judgeSess.id,
      }),
    "ROLE_DENIED",
  );
});

test("plan review reject -> planning -> resolve -> new plan -> approve repair cycle", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Skip research",
  });
  const team = setupTeam(f, task.id, ["planner", "judge"]);

  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Initial plan",
    text: "Covers REQ-1 and REQ-2",
    reqKeys: ["REQ-1", "REQ-2"],
    session: team.sessions.planner,
  });
  const pl1 = f.engine.planSubmit({
    task: task.id,
    summary: "Plan rev 1",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.planner,
  });

  f.engine.reviewFindingAdd({
    artifactId: pl1.plan.id,
    severity: "blocker",
    text: "Missing rollback strategy",
    reqKey: "REQ-2",
    session: team.sessions.judge,
  });
  const rejected = f.engine.reviewReject({
    artifactId: pl1.plan.id,
    note: "Needs rollback details",
    expectedVersion: pl1.task.version,
    session: team.sessions.judge,
  });
  expect(rejected.task.stage).toBe("planning");
  expect(rejected.findingsCommitted).toBe(1);

  const findingRow = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM findings WHERE review_id=?",
    )
    .get(rejected.review.id)!;

  // task next in planning surfaces rejected review and unresolved finding
  const nextPlanning = dispatch(
    ["next", task.id, "--session", team.sessions.planner],
    f.home,
  );
  expect(nextPlanning).toContain(`FIX review=${rejected.review.id}`);
  expect(nextPlanning).toContain(findingRow.id);
  expect(nextPlanning.split("\n").length).toBeLessThanOrEqual(4);

  // Resolving against rejected PL-1 itself (same revision) must fail
  errorCode(
    () =>
      f.engine.reviewFindingResolve({
        findingId: findingRow.id,
        artifactId: pl1.plan.id,
        resolution: "fixed",
        text: "Cannot resolve against same revision",
        session: team.sessions.planner,
      }),
    "STALE_ARTIFACT",
  );

  // Submit revised plan PL-2
  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Revised plan",
    text: "Covers REQ-1, REQ-2, and rollback",
    reqKeys: ["REQ-1", "REQ-2"],
    session: team.sessions.planner,
  });
  const pl2 = f.engine.planSubmit({
    task: task.id,
    summary: "Plan rev 2 with rollback",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.planner,
  });
  expect(pl2.plan.revision).toBe(2);

  // Approval blocked until finding F-... is resolved
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: pl2.plan.id,
        note: "Try before resolve",
        expectedVersion: pl2.task.version,
        session: team.sessions.judge,
      }),
    "MISSING_EVIDENCE",
  );

  // Planner resolves finding as fixed on PL-2
  const resolvedOut = dispatch(
    [
      "review",
      "finding",
      "resolve",
      "--finding",
      findingRow.id,
      "--artifact",
      pl2.plan.id,
      "--resolution",
      "fixed",
      "--text",
      "Added rollback step to PL-2",
      "--session",
      team.sessions.planner,
    ],
    f.home,
  );
  expect(resolvedOut.split("\n")[0]).toBe(
    `OK resolved=${findingRow.id} artifact=${pl2.plan.id} resolution=fixed`,
  );

  // Now judge approves PL-2 -> building
  const approved = f.engine.reviewApprove({
    artifactId: pl2.plan.id,
    note: "Rollback addressed",
    expectedVersion: pl2.task.version,
    session: team.sessions.judge,
  });
  expect(approved.task.stage).toBe("building");
  expect(approved.task.current_plan_id).toBe(pl2.plan.id);
});

test("work review reject -> building -> resolve -> new work -> check -> approve + resolution role rules", async () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Skip research",
  });
  const team = setupTeam(f, task.id, ["planner", "builder", "judge"]);

  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Implement",
    text: "Do work",
    reqKeys: ["REQ-1", "REQ-2"],
    session: team.sessions.planner,
  });
  const pl1 = f.engine.planSubmit({
    task: task.id,
    summary: "Plan",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.planner,
  });
  f.engine.reviewApprove({
    artifactId: pl1.plan.id,
    note: "LGTM",
    expectedVersion: pl1.task.version,
    session: team.sessions.judge,
  });

  // Work 1 submitted and checked, then rejected with major finding
  commitRepoFile(f.repo, "work1.ts", "export const w = 1;\n");
  const w1 = f.engine.workSubmit({
    task: task.id,
    summary: "Work 1",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.builder,
  });
  await f.engine.checkRun({
    task: task.id,
    all: true,
    session: team.sessions.builder,
  });

  f.engine.reviewFindingAdd({
    artifactId: w1.work.id,
    severity: "major",
    text: "Missing error boundary",
    reqKey: "REQ-2",
    session: team.sessions.judge,
  });
  const rej = f.engine.reviewReject({
    artifactId: w1.work.id,
    note: "Fix error boundary",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.judge,
  });
  expect(rej.task.stage).toBe("building");
  const f1 = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM findings WHERE review_id=?",
    )
    .get(rej.review.id)!;

  // task next in building surfaces rejected review and finding
  const nextBuild = dispatch(
    ["next", task.id, "--session", team.sessions.builder],
    f.home,
  );
  expect(nextBuild).toContain(`FIX review=${rej.review.id}`);
  expect(nextBuild).toContain(f1.id);

  // Work 2 submitted and checked
  commitRepoFile(f.repo, "work2.ts", "export const w = 2;\n");
  const w2 = f.engine.workSubmit({
    task: task.id,
    summary: "Work 2 fixed",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.builder,
  });
  await f.engine.checkRun({
    task: task.id,
    all: true,
    session: team.sessions.builder,
  });

  // Builder cannot use not_reproducible or accepted_risk; kind mismatch also rejected
  errorCode(
    () =>
      f.engine.reviewFindingResolve({
        findingId: f1.id,
        artifactId: w2.work.id,
        resolution: "not_reproducible",
        text: "Builder cannot waive",
        session: team.sessions.builder,
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.reviewFindingResolve({
        findingId: f1.id,
        artifactId: w2.work.id,
        resolution: "accepted_risk",
        text: "Builder cannot accept risk",
        session: team.sessions.builder,
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.reviewFindingResolve({
        findingId: f1.id,
        artifactId: pl1.plan.id,
        resolution: "fixed",
        text: "Wrong kind",
        session: team.sessions.builder,
      }),
    "INVALID_INPUT",
  );

  // Unresolved finding blocks W-2 approval
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: w2.work.id,
        note: "Still blocked",
        expectedVersion: f.engine.task(task.id).version,
        session: team.sessions.judge,
      }),
    "MISSING_EVIDENCE",
  );

  // Judge can resolve with accepted_risk or not_reproducible (or builder with fixed)
  const resolved = f.engine.reviewFindingResolve({
    findingId: f1.id,
    artifactId: w2.work.id,
    resolution: "accepted_risk",
    text: "Bounded input guarantees safety",
    session: team.sessions.judge,
  });
  expect(resolved.resolution).toBe("accepted_risk");

  const approved = f.engine.reviewApprove({
    artifactId: w2.work.id,
    note: "Verified after resolution",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.judge,
  });
  expect(approved.task.stage).toBe("verified");
});

test("contract start --revise + seal rev>=2 invalidates plans/work, abandons drafts, and cancels live checks", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f, {
    waiveResearchReason: "Initial waiver",
  });
  const team = setupTeam(f, task.id, [
    "orchestrator",
    "planner",
    "builder",
    "judge",
  ]);

  // Approve plan & submit work (leaving queued check_run in verifying stage)
  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Plan 1",
    text: "Cover all",
    reqKeys: ["REQ-1", "REQ-2"],
    session: team.sessions.planner,
  });
  const pl1 = f.engine.planSubmit({
    task: task.id,
    summary: "Plan 1",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.planner,
  });
  f.engine.reviewApprove({
    artifactId: pl1.plan.id,
    note: "Approved",
    expectedVersion: pl1.task.version,
    session: team.sessions.judge,
  });
  commitRepoFile(f.repo, "rev1.ts", "export const r = 1;\n");
  const w1 = f.engine.workSubmit({
    task: task.id,
    summary: "Work 1",
    expectedVersion: f.engine.task(task.id).version,
    session: team.sessions.builder,
  });
  expect(w1.task.stage).toBe("verifying");

  // Planner cannot start contract revision; only OP or active orchestrator can.
  errorCode(
    () =>
      f.engine.startContractDraft({
        task: task.id,
        session: team.sessions.planner,
        revise: true,
        expectedVersion: w1.task.version,
      }),
    "ROLE_DENIED",
  );

  // Orchestrator starts contract revision via CLI
  const reviseOut = dispatch(
    [
      "lead",
      "contract",
      "start",
      task.id,
      "--revise",
      "--if-version",
      String(w1.task.version),
      "--session",
      team.sessions.orchestrator,
    ],
    f.home,
  );
  expect(reviseOut).toContain("version=0 status=editing");

  // task next surfaces active contract revision draft
  const nextDuringRevise = dispatch(
    ["next", task.id, "--session", team.sessions.orchestrator],
    f.home,
  );
  expect(nextDuringRevise).toContain("DRAFT contract=");
  expect(nextDuringRevise).toContain("contract seal");
  expect(nextDuringRevise.split("\n").length).toBeLessThanOrEqual(4);

  // Edit and seal rev=2 contract (without waiver -> resets to researching)
  f.engine.addContractRequirement({
    task: task.id,
    session: team.sessions.orchestrator,
    key: "REQ-NEW",
    title: "Updated req",
    detail: "New requirement",
    expectedDraftVersion: 0,
  });
  f.engine.addContractCheck({
    task: task.id,
    session: team.sessions.orchestrator,
    key: "ACC-NEW",
    title: "Updated check",
    argv: ["true"],
    reqKeys: ["REQ-NEW"],
    expectedDraftVersion: 1,
  });
  const rev2 = f.engine.sealContract({
    task: task.id,
    session: team.sessions.orchestrator,
    expectedDraftVersion: 2,
    expectedVersion: f.engine.task(task.id).version,
  });
  expect(rev2.contract.revision).toBe(2);
  expect(rev2.task.stage).toBe("researching");
  expect(rev2.task.current_plan_id).toBeNull();
  expect(rev2.task.current_work_id).toBeNull();

  // Queued check run from W-1 was canceled
  const oldRun = f.engine.store.db
    .query<{ status: string; error_code: string | null }, [string]>(
      "SELECT status, error_code FROM check_runs WHERE work_artifact_id=?",
    )
    .get(w1.work.id);
  expect(oldRun?.status).toBe("canceled");
  expect(oldRun?.error_code).toBe("CONTRACT_REVISED");

  // Also test abandoning editing research_draft on contract rev 3
  const expSession = f.engine.startSession({
    agent: f.engine.registerAgent({ name: "Exp", provider: "cli" }).id,
  });
  f.engine.assign({
    task: task.id,
    session: expSession.id,
    role: "explorer",
    expectedVersion: rev2.task.version,
  });
  f.engine.claim({ task: task.id, session: expSession.id, role: "explorer" });
  const rd = f.engine.researchAdd({
    task: task.id,
    key: "R1",
    source: "file.ts",
    text: "Draft research",
    session: expSession.id,
  });

  f.engine.startContractDraft({
    task: task.id,
    session: OPERATOR_SESSION,
    revise: true,
    expectedVersion: f.engine.task(task.id).version,
    waiveResearchReason: "Skip on rev 3",
  });
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-3",
    title: "Rev 3 req",
    detail: "Rev 3",
  });
  f.engine.addContractCheck({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "ACC-3",
    title: "Rev 3 check",
    argv: ["true"],
    reqKeys: ["REQ-3"],
  });
  const rev3 = f.engine.sealContract({
    task: task.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
    expectedVersion: f.engine.task(task.id).version,
  });
  expect(rev3.contract.revision).toBe(3);
  expect(rev3.task.stage).toBe("planning");
  const rdAfter = f.engine.store.db
    .query<{ status: string }, [string]>(
      "SELECT status FROM research_drafts WHERE id=?",
    )
    .get(rd.id);
  expect(rdAfter?.status).toBe("abandoned");

  // Paused and canceled task next outputs <=4 lines
  const paused = f.engine.setTaskPaused({
    task: task.id,
    paused: true,
    expectedVersion: rev3.task.version,
    reason: "hold",
  });
  const pausedNext = dispatch(
    ["next", task.id, "--session", team.sessions.builder],
    f.home,
  );
  expect(pausedNext).toContain("WAIT task is paused");
  expect(pausedNext.split("\n").length).toBeLessThanOrEqual(4);

  const canceled = f.engine.cancelTask({
    task: task.id,
    expectedVersion: paused.version,
    reason: "done testing",
  });
  expect(canceled.stage).toBe("canceled");
  const canceledNext = dispatch(
    ["next", task.id, "--session", OPERATOR_SESSION],
    f.home,
  );
  expect(canceledNext).toContain("DONE task is canceled");
  expect(canceledNext.split("\n").length).toBeLessThanOrEqual(4);
});

test("--key replay-before-auth on research submit and plan submit", () => {
  const f = createFixture();
  const { task } = setupFeatureContract(f);
  const team = setupTeam(f, task.id, ["explorer", "planner"]);

  f.engine.researchAdd({
    task: task.id,
    key: "R1",
    source: "app.ts",
    text: "Finding 1",
    session: team.sessions.explorer,
  });
  const rVer = f.engine.task(task.id).version;
  const rs1 = f.engine.researchSubmit({
    task: task.id,
    summary: "Research done",
    expectedVersion: rVer,
    session: team.sessions.explorer,
    key: "key-rs-1",
  });

  // Close explorer session and task is now in planning; replay must still succeed before auth!
  f.engine.closeSession(team.sessions.explorer, "done");
  const rsReplay = f.engine.researchSubmit({
    task: task.id,
    summary: "Research done",
    expectedVersion: rVer,
    session: team.sessions.explorer,
    key: "key-rs-1",
  });
  expect(rsReplay.replayed).toBe(true);
  expect(rsReplay.outputText).toBe(rs1.outputText);

  // Mismatched payload with same key throws IDEMPOTENCY_CONFLICT
  errorCode(
    () =>
      f.engine.researchSubmit({
        task: task.id,
        summary: "Different summary",
        expectedVersion: rVer,
        session: team.sessions.explorer,
        key: "key-rs-1",
      }),
    "IDEMPOTENCY_CONFLICT",
  );

  // Same for plan submit
  f.engine.planStepAdd({
    task: task.id,
    key: "P-1",
    title: "Plan step",
    text: "Cover all",
    reqKeys: ["REQ-1", "REQ-2"],
    session: team.sessions.planner,
  });
  const pVer = f.engine.task(task.id).version;
  const pl1 = f.engine.planSubmit({
    task: task.id,
    summary: "Plan done",
    expectedVersion: pVer,
    session: team.sessions.planner,
    key: "key-pl-1",
  });
  f.engine.closeSession(team.sessions.planner, "done");
  const plReplay = f.engine.planSubmit({
    task: task.id,
    summary: "Plan done",
    expectedVersion: pVer,
    session: team.sessions.planner,
    key: "key-pl-1",
  });
  expect(plReplay.replayed).toBe(true);
  expect(plReplay.outputText).toBe(pl1.outputText);
  errorCode(
    () =>
      f.engine.planSubmit({
        task: task.id,
        summary: "Other plan summary",
        expectedVersion: pVer,
        session: team.sessions.planner,
        key: "key-pl-1",
      }),
    "IDEMPOTENCY_CONFLICT",
  );
});
