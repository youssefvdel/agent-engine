import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchAsync } from "../src/cli.ts";
import { Store } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { parseAddBlocks } from "../src/role_simple.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  store: Store;
  engine: Engine;
};
const created: Fixture[] = [];

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-simple-"));
  const home = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "BitDesk Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "test@example.invalid",
  ]);
  writeFileSync(join(repo, "README.md"), "# demo\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  const store = new Store({ home, initialize: true });
  const engine = new Engine(store);
  const f = { root, home, repo, store, engine };
  created.push(f);
  return f;
}

afterEach(() => {
  while (created.length > 0) {
    const f = created.pop()!;
    try {
      f.store.close();
    } catch {
      // ignore
    }
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("parseAddBlocks parses single and multi-block --- notes and rejects empty blocks", () => {
  const blocks = parseAddBlocks(
    [
      "source: src/auth.ts:10",
      "req: REQ-1",
      "Expiry checked here.",
      "---",
      "source: tests/auth.test.ts",
      "No expiry skew test yet.",
    ].join("\n"),
  );
  expect(blocks).toHaveLength(2);
  expect(blocks[0]?.headers.get("source")).toBe("src/auth.ts:10");
  expect(blocks[0]?.headers.get("req")).toBe("REQ-1");
  expect(blocks[0]?.body).toBe("Expiry checked here.");
  expect(blocks[1]?.headers.get("source")).toBe("tests/auth.test.ts");
  expect(blocks[1]?.body).toBe("No expiry skew test yet.");

  expect(() => parseAddBlocks("   \n---\n  ")).toThrow("no items");
  expect(() => parseAddBlocks("source: only-header.ts")).toThrow(
    "missing body text",
  );
  // Unknown label lines stay in body text rather than being eaten as headers.
  const prose = parseAddBlocks("note: keep this line in body");
  expect(prose[0]?.headers.size).toBe(0);
  expect(prose[0]?.body).toBe("note: keep this line in body");
});

test("full feature lane runs end-to-end with only inbox / add / finish", async () => {
  const f = makeFixture();
  const aExp = f.engine.registerAgent({ name: "exp", provider: "local" });
  const aPlan = f.engine.registerAgent({ name: "plan", provider: "local" });
  const aBuild = f.engine.registerAgent({ name: "build", provider: "local" });
  const aJudge = f.engine.registerAgent({ name: "judge", provider: "local" });
  const sExp = f.engine.startSession({ agent: aExp.id, adapter: "cli" }).id;
  const sPlan = f.engine.startSession({ agent: aPlan.id, adapter: "cli" }).id;
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const sJudge = f.engine.startSession({ agent: aJudge.id, adapter: "cli" }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Simple feature",
      "--goal",
      "Prove unified inbox/add/finish",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Offer roles (agents never have to run `claim` manually!)
  for (const [role, session] of [
    ["explorer", sExp],
    ["planner", sPlan],
    ["builder", sBuild],
    ["judge", sJudge],
  ] as const) {
    f.engine.assign({
      task: taskId,
      session,
      role,
      expectedVersion: f.engine.task(taskId).version,
    });
  }

  // Explorer: batch add 2 notes inline with --text + --- (no temp file!) -> finish
  const expAdd = await dispatchAsync(
    [
      "explore",
      "add",
      "--text",
      [
        "source: README.md",
        "req: REQ-1",
        "Repo baseline confirmed.",
        "---",
        "source: src/app.ts",
        "No existing handler found.",
      ].join("\n"),
      "--session",
      sExp,
    ],
    f.home,
  );
  expect(expAdd).toContain("OK added=2 keys=R1,R2");
  const expFin = await dispatchAsync(
    ["explore", "finish", "--summary", "Research done", "--session", sExp],
    f.home,
  );
  expect(expFin).toContain("stage=planning");

  // Planner: batch add 2 steps inline with --text + --- -> finish
  const planAdd = await dispatchAsync(
    [
      "plan",
      "add",
      "--text",
      [
        "title: Add feature file",
        "reqs: REQ-1",
        "Create feature.txt with verified content.",
        "---",
        "title: Commit cleanly",
        "Stage and commit feature.txt.",
      ].join("\n"),
      "--session",
      sPlan,
    ],
    f.home,
  );
  expect(planAdd).toContain("OK added=2 keys=S1,S2");
  const planFin = await dispatchAsync(
    ["plan", "finish", "--summary", "Two-step plan", "--session", sPlan],
    f.home,
  );
  expect(planFin).toContain("stage=plan_review");

  // Judge approves plan (no artifact ID or version needed!)
  const revPlan = await dispatchAsync(
    [
      "review",
      "finish",
      "--approve",
      "--note",
      "Looks solid",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(revPlan).toContain("stage=building");

  // Builder commits and runs `build finish` (submit + detached checks in 1 call!)
  writeFileSync(join(f.repo, "feature.txt"), "done\n");
  execFileSync("git", ["-C", f.repo, "add", "feature.txt"]);
  execFileSync("git", [
    "-C",
    f.repo,
    "commit",
    "-q",
    "-m",
    "feat: add feature",
  ]);
  const buildFin = await dispatchAsync(
    [
      "build",
      "finish",
      "--summary",
      "Implemented feature.txt",
      "--worktree",
      f.repo,
      "--session",
      sBuild,
    ],
    f.home,
  );
  expect(buildFin).toContain("stage=verifying");
  expect(buildFin).toContain("passed=1 failed=0 stage=work_review");

  // Judge adds a minor finding with `review add`, then approves with `review finish`
  const addFind = await dispatchAsync(
    [
      "review",
      "add",
      "--severity",
      "minor",
      "--text",
      "Could add extra comment later",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(addFind).toContain("severity=minor");
  const revWork = await dispatchAsync(
    [
      "review",
      "finish",
      "--approve",
      "--note",
      "Checks green",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(revWork).toContain("stage=verified");

  // Lead finishes -> delivered!
  const leadFin = await dispatchAsync(
    ["lead", "finish", "--kind", "merge", "--ref", "main", "--note", "Shipped"],
    f.home,
  );
  expect(leadFin).toContain("stage=delivered");
});

test("workSubmit detects overlapping Git files across active tasks without manual dependencies", async () => {
  const f = makeFixture();
  const a1 = f.engine.registerAgent({ name: "b1", provider: "local" });
  const a2 = f.engine.registerAgent({ name: "b2", provider: "local" });
  const s1 = f.engine.startSession({ agent: a1.id, adapter: "cli" }).id;
  const s2 = f.engine.startSession({ agent: a2.id, adapter: "cli" }).id;

  const t1Out = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Task A",
      "--goal",
      "Edit shared.ts",
      "--to",
      s1,
      "--role",
      "builder",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const t1 = /task=(T-[A-Za-z0-9]+)/.exec(t1Out)![1]!;
  const t2Out = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Task B",
      "--goal",
      "Also edit shared.ts",
      "--to",
      s2,
      "--role",
      "builder",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const t2 = /task=(T-[A-Za-z0-9]+)/.exec(t2Out)![1]!;

  writeFileSync(join(f.repo, "shared.ts"), "export const v = 1;\n");
  execFileSync("git", ["-C", f.repo, "add", "shared.ts"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "task a change"]);

  const sub1 = await dispatchAsync(
    [
      "build",
      "finish",
      t1,
      "--summary",
      "Touched shared.ts",
      "--worktree",
      f.repo,
      "--session",
      s1,
    ],
    f.home,
  );
  expect(sub1).not.toContain("CONFLICT");

  writeFileSync(join(f.repo, "shared.ts"), "export const v = 2;\n");
  execFileSync("git", ["-C", f.repo, "add", "shared.ts"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "task b change"]);

  const sub2 = await dispatchAsync(
    [
      "build",
      "finish",
      t2,
      "--summary",
      "Also touched shared.ts",
      "--worktree",
      f.repo,
      "--session",
      s2,
    ],
    f.home,
  );
  expect(sub2).toContain("CONFLICT files=shared.ts");
  expect(sub2).toContain(`with=${t1}`);
});

test("message send auto-routes when --to and --task are omitted", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const aJudge = f.engine.registerAgent({ name: "j", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const sJudge = f.engine.startSession({ agent: aJudge.id, adapter: "cli" }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Auto route msg",
      "--goal",
      "Verify optional --to",
      "--to",
      sBuild,
      "--role",
      "builder",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  f.engine.claim({ task: taskId, session: sBuild, role: "builder" });
  f.engine.assign({
    task: taskId,
    session: sJudge,
    role: "judge",
    expectedVersion: f.engine.task(taskId).version,
  });

  const sent = await dispatchAsync(
    ["message", "send", "--text", "Ready for your eyes", "--session", sBuild],
    f.home,
  );
  expect(sent).toContain(`to=${sJudge}`);
  expect(f.engine.inbox(sJudge)[0]?.body).toBe("Ready for your eyes");
});

test("pull-based feature lane runs with zero assign and zero claim calls, and enforces exclusivity", async () => {
  const f = makeFixture();
  const aExp = f.engine.registerAgent({ name: "exp", provider: "local" });
  const aPlan = f.engine.registerAgent({ name: "plan", provider: "local" });
  const aBuild = f.engine.registerAgent({ name: "build", provider: "local" });
  const aJudge = f.engine.registerAgent({ name: "judge", provider: "local" });
  const aOther = f.engine.registerAgent({ name: "other", provider: "local" });
  const sExp = f.engine.startSession({ agent: aExp.id, adapter: "cli" }).id;
  const sPlan = f.engine.startSession({ agent: aPlan.id, adapter: "cli" }).id;
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const sJudge = f.engine.startSession({ agent: aJudge.id, adapter: "cli" }).id;
  const sOther = f.engine.startSession({ agent: aOther.id, adapter: "cli" }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Zero assign feature",
      "--goal",
      "Agents pull work straight from role queues",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Explorer pulls directly from unassigned queue — no `assign` or `claim`!
  const expAdd = await dispatchAsync(
    [
      "explore",
      "add",
      "--source",
      "README.md",
      "--text",
      "Initial survey",
      "--session",
      sExp,
    ],
    f.home,
  );
  expect(expAdd).toContain("OK draft=");
  // Another session cannot steal the claimed explorer role.
  await expect(
    dispatchAsync(
      ["explore", "add", taskId, "--text", "Hijack", "--session", sOther],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "ROLE_DENIED" });
  const expFin = await dispatchAsync(
    ["explore", "finish", "--summary", "Survey done", "--session", sExp],
    f.home,
  );
  expect(expFin).toContain("stage=planning");

  // Same explorer session cannot self-claim a second live role on the same task.
  await expect(
    dispatchAsync(
      [
        "plan",
        "add",
        taskId,
        "--reqs",
        "REQ-1",
        "--text",
        "Conflict",
        "--session",
        sExp,
      ],
      f.home,
    ),
  ).rejects.toThrow("already holds live role explorer");

  // Planner pulls directly from unassigned queue.
  await dispatchAsync(
    [
      "plan",
      "add",
      "--title",
      "Write output",
      "--reqs",
      "REQ-1",
      "--text",
      "Create out.txt",
      "--session",
      sPlan,
    ],
    f.home,
  );
  const planFin = await dispatchAsync(
    ["plan", "finish", "--summary", "Plan ready", "--session", sPlan],
    f.home,
  );
  expect(planFin).toContain("stage=plan_review");

  // Judge pulls directly from unassigned queue and approves plan.
  const revPlan = await dispatchAsync(
    [
      "review",
      "finish",
      "--approve",
      "--note",
      "Plan good",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(revPlan).toContain("stage=building");

  // Builder pulls directly and runs build finish (submit + runAllChecks).
  writeFileSync(join(f.repo, "out.txt"), "ok\n");
  execFileSync("git", ["-C", f.repo, "add", "out.txt"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "feat: out"]);
  const buildFin = await dispatchAsync(
    [
      "build",
      "finish",
      "--summary",
      "Added out.txt",
      "--worktree",
      f.repo,
      "--session",
      sBuild,
    ],
    f.home,
  );
  expect(buildFin).toContain("stage=work_review");

  // runAllChecks MUST have dropped a handoff notice into the judge's inbox!
  const judgeMsgs = f.engine.inbox(sJudge);
  expect(judgeMsgs.some((m) => m.body.includes("ready for work review"))).toBe(
    true,
  );

  // Rejecting with a finding includes the finding summary in the builder's notice!
  await dispatchAsync(
    [
      "review",
      "add",
      "--severity",
      "blocker",
      "--text",
      "Missing edge case guard for empty file",
      "--session",
      sJudge,
    ],
    f.home,
  );
  const rej = await dispatchAsync(
    [
      "review",
      "finish",
      "--reject",
      "--note",
      "Please fix blocker",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(rej).toContain("stage=building");
  const buildMsgs = f.engine.inbox(sBuild);
  expect(
    buildMsgs.some((m) =>
      m.body.includes("[blocker] Missing edge case guard for empty file"),
    ),
  ).toBe(true);
});

test("lead task assign supports optional --if-version and --role while rejecting stale explicit version", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Optional flags",
      "--goal",
      "Infer role and version",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Explicit stale --if-version still fails with VERSION_CONFLICT.
  await expect(
    dispatchAsync(
      ["lead", "task", "assign", taskId, "--to", sBuild, "--if-version", "99"],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

  // Omitting both --role and --if-version infers builder (for building stage) and current version.
  const out = await dispatchAsync(
    ["lead", "task", "assign", taskId, "--to", sBuild],
    f.home,
  );
  expect(out).toContain("role=builder");
  expect(out).toContain("status=offered");
});

test("Git cwd auto-detects project for inbox, add, finish, and lead task list (including subdirs)", async () => {
  const f = makeFixture();
  const repoB = join(f.root, "repo-b");
  const subB = join(repoB, "src");
  mkdirSync(subB, { recursive: true });
  execFileSync("git", ["init", "-q", repoB]);
  execFileSync("git", ["-C", repoB, "config", "user.name", "BitDesk Test"]);
  execFileSync("git", [
    "-C",
    repoB,
    "config",
    "user.email",
    "test@example.invalid",
  ]);
  writeFileSync(join(repoB, "README.md"), "# repo b\n");
  execFileSync("git", ["-C", repoB, "add", "README.md"]);
  execFileSync("git", ["-C", repoB, "commit", "-q", "-m", "init b"]);

  const aExp = f.engine.registerAgent({ name: "exp", provider: "local" });
  const sExp = f.engine.startSession({ agent: aExp.id, adapter: "cli" }).id;

  const tAOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Task in Repo A",
      "--goal",
      "Feature A",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const tA = /task=(T-[A-Za-z0-9]+)/.exec(tAOut)![1]!;
  const tBOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      repoB,
      "--title",
      "Task in Repo B",
      "--goal",
      "Feature B",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const tB = /task=(T-[A-Za-z0-9]+)/.exec(tBOut)![1]!;

  const prevCwd = process.cwd();
  try {
    process.chdir(subB);
    // Inbox auto-filters to repo B only.
    const inboxB = await dispatchAsync(["explore", "inbox"], f.home);
    expect(inboxB).toContain(tB);
    expect(inboxB).not.toContain(tA);

    // lead task list omits --project and still lists repo B only.
    const listB = await dispatchAsync(["lead", "task", "list"], f.home);
    expect(listB).toContain(tB);
    expect(listB).not.toContain(tA);

    // explore add omits <TASK> and lands on repo B's task automatically.
    const addB = await dispatchAsync(
      ["explore", "add", "--text", "Found entry in src/", "--session", sExp],
      f.home,
    );
    expect(addB).toContain("OK draft=");
    const draft = f.engine.store.db
      .query<{ task_id: string }, []>("SELECT task_id FROM research_drafts")
      .get();
    expect(draft?.task_id).toBe(tB);

    // lead task new + contract req/check add auto-detect project and auto-generate REQ-*/ACC-*/title/reqs.
    const newOut = await dispatchAsync(
      ["lead", "task", "new", "--title", "Auto keys", "--goal", "Zero IDs"],
      f.home,
    );
    const tNew = /task=(T-[A-Za-z0-9]+)/.exec(newOut)![1]!;
    await dispatchAsync(["lead", "contract", "start", tNew], f.home);
    const r1 = await dispatchAsync(
      ["lead", "contract", "req", "add", tNew, "--text", "First requirement"],
      f.home,
    );
    expect(r1).toContain("key=REQ-1");
    const c1 = await dispatchAsync(
      ["lead", "contract", "check", "add", tNew, "--", "echo", "ok"],
      f.home,
    );
    expect(c1).toContain("key=ACC-1");
    const sealed = await dispatchAsync(["lead", "finish", tNew], f.home);
    expect(sealed).toContain("stage=researching");
  } finally {
    process.chdir(prevCwd);
  }
});

test("moving/renaming a registered repo folder auto-rebinds via .git/config marker", async () => {
  const f = makeFixture();
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Movable task",
      "--goal",
      "Survive folder rename",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  const projectId = /project=(P-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Move/rename the repository directory.
  const moved = join(f.root, "repo-renamed");
  const movedSub = join(moved, "nested");
  renameSync(f.repo, moved);
  mkdirSync(movedSub, { recursive: true });

  const prevCwd = process.cwd();
  try {
    process.chdir(movedSub);
    // Zero manual commands: inbox & task list auto-rebind and find the same project/task!
    const inbox = await dispatchAsync(["explore", "inbox"], f.home);
    expect(inbox).toContain(taskId);
    const list = await dispatchAsync(["lead", "task", "list"], f.home);
    expect(list).toContain(taskId);
    expect(f.engine.ensureProject({ path: moved }).id).toBe(projectId);
    // Doctor now reports the moved repo as healthy!
    const doc = await dispatchAsync(["doctor"], f.home);
    expect(doc).toContain("repos=1/1");
  } finally {
    process.chdir(prevCwd);
  }
});

test("OpenCode-style edit updates draft req/check/explore/plan/review items cleanly", async () => {
  const f = makeFixture();
  const aExp = f.engine.registerAgent({ name: "exp", provider: "local" });
  const aPlan = f.engine.registerAgent({ name: "plan", provider: "local" });
  const aJudge = f.engine.registerAgent({ name: "judge", provider: "local" });
  const sExp = f.engine.startSession({ agent: aExp.id, adapter: "cli" }).id;
  const sPlan = f.engine.startSession({ agent: aPlan.id, adapter: "cli" }).id;
  const sJudge = f.engine.startSession({ agent: aJudge.id, adapter: "cli" }).id;

  // Contract req edit & check edit
  const newOut = await dispatchAsync(
    [
      "lead",
      "task",
      "new",
      "--project",
      f.engine.ensureProject({ path: f.repo }).id,
      "--title",
      "Edit test",
      "--goal",
      "Verify in-place draft edits",
      "--lane",
      "feature",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(newOut)![1]!;
  await dispatchAsync(["lead", "contract", "start", taskId], f.home);
  await dispatchAsync(
    [
      "lead",
      "contract",
      "req",
      "add",
      taskId,
      "--text",
      "Handle token expiry cleanly",
    ],
    f.home,
  );
  const reqEdited = await dispatchAsync(
    [
      "lead",
      "contract",
      "req",
      "edit",
      taskId,
      "--key",
      "REQ-1",
      "--old",
      "expiry",
      "--new",
      "expiry with 30s skew",
    ],
    f.home,
  );
  expect(reqEdited).toContain("OK edited key=REQ-1");
  await dispatchAsync(
    ["lead", "contract", "check", "add", taskId, "--", "echo", "v1"],
    f.home,
  );
  const chkEdited = await dispatchAsync(
    [
      "lead",
      "contract",
      "check",
      "edit",
      taskId,
      "--key",
      "ACC-1",
      "--title",
      "Updated check",
      "--",
      "echo",
      "v2",
    ],
    f.home,
  );
  expect(chkEdited).toContain("OK edited key=ACC-1");
  await dispatchAsync(["lead", "finish", taskId], f.home);

  // Explore edit (unique replace + missing --old rejection)
  await dispatchAsync(
    [
      "explore",
      "add",
      taskId,
      "--text",
      "auth.ts checks exp directly without skew",
      "--session",
      sExp,
    ],
    f.home,
  );
  await expect(
    dispatchAsync(
      [
        "explore",
        "edit",
        "R1",
        "--old",
        "nonexistent",
        "--new",
        "x",
        "--session",
        sExp,
      ],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const expEdited = await dispatchAsync(
    [
      "explore",
      "edit",
      "R1",
      "--old",
      "without skew",
      "--new",
      "with 30s skew needed",
      "--session",
      sExp,
    ],
    f.home,
  );
  expect(expEdited).toContain("OK edited key=R1");
  await dispatchAsync(
    ["explore", "finish", taskId, "--summary", "done", "--session", sExp],
    f.home,
  );

  // Plan edit
  await dispatchAsync(
    [
      "plan",
      "add",
      taskId,
      "--reqs",
      "REQ-1",
      "--text",
      "Update auth.ts check",
      "--session",
      sPlan,
    ],
    f.home,
  );
  const planEdited = await dispatchAsync(
    [
      "plan",
      "edit",
      "S1",
      "--title",
      "Add skew guard",
      "--text",
      "Update auth.ts check with 30s skew",
      "--session",
      sPlan,
    ],
    f.home,
  );
  expect(planEdited).toContain("OK edited key=S1");
  await dispatchAsync(
    ["plan", "finish", taskId, "--summary", "done", "--session", sPlan],
    f.home,
  );

  // Review finding edit (open draft finding)
  const fAdd = await dispatchAsync(
    [
      "review",
      "add",
      "--severity",
      "major",
      "--text",
      "Check missing edge case",
      "--session",
      sJudge,
    ],
    f.home,
  );
  const rfId = /finding=(RF-[A-Za-z0-9]+)/.exec(fAdd)![1]!;
  const rfEdited = await dispatchAsync(
    [
      "review",
      "edit",
      rfId,
      "--severity",
      "minor",
      "--old",
      "missing edge case",
      "--new",
      "skew boundary test",
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(rfEdited).toContain(`OK edited finding=${rfId}`);
  expect(rfEdited).toContain("severity=minor");
});

test("orchestrator auto-claims offered role, --role lead alias works, and check timeout supports 1500s (max 3600s)", async () => {
  const f = makeFixture();
  const aLead = f.engine.registerAgent({ name: "lead", provider: "local" });
  const sLead = f.engine.startSession({ agent: aLead.id, adapter: "cli" }).id;
  const project = f.engine.ensureProject({ path: f.repo });
  const taskOut = await dispatchAsync(
    [
      "lead",
      "task",
      "new",
      "--project",
      project.id,
      "--title",
      "Long cargo test",
      "--goal",
      "Allow 1500s timeout and orchestrator auto-claim",
      "--lane",
      "patch",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(taskOut)![1]!;

  // `--role lead` alias works for assigning orchestrator.
  const assigned = await dispatchAsync(
    ["lead", "task", "assign", taskId, "--to", sLead, "--role", "lead"],
    f.home,
  );
  expect(assigned).toContain("role=orchestrator");
  expect(assigned).toContain("status=offered");

  // Running `bk lead contract start` with --session S-lead auto-claims the offered orchestrator role!
  const cs = await dispatchAsync(
    ["lead", "contract", "start", taskId, "--session", sLead],
    f.home,
  );
  expect(cs).toContain("status=editing");
  await dispatchAsync(
    [
      "lead",
      "contract",
      "req",
      "add",
      taskId,
      "--text",
      "Run cargo test",
      "--session",
      sLead,
    ],
    f.home,
  );

  // Default omitted --timeout is 0 (unlimited), and huge explicit values like 86400s are accepted with no cap.
  const ckDefault = await dispatchAsync(
    [
      "lead",
      "contract",
      "check",
      "add",
      taskId,
      "--session",
      sLead,
      "--",
      "echo",
      "default-unlimited",
    ],
    f.home,
  );
  expect(ckDefault).toContain("key=ACC-1");
  const defaultRow = f.engine.store.db
    .query<{ timeout_sec: number }, [string]>(
      "SELECT timeout_sec FROM contract_draft_checks WHERE check_key=?",
    )
    .get("ACC-1");
  expect(defaultRow?.timeout_sec).toBe(0);

  const ckHuge = await dispatchAsync(
    [
      "lead",
      "contract",
      "check",
      "add",
      taskId,
      "--timeout",
      "86400",
      "--session",
      sLead,
      "--",
      "echo",
      "day-long",
    ],
    f.home,
  );
  expect(ckHuge).toContain("key=ACC-2");
  const hugeRow = f.engine.store.db
    .query<{ timeout_sec: number }, [string]>(
      "SELECT timeout_sec FROM contract_draft_checks WHERE check_key=?",
    )
    .get("ACC-2");
  expect(hugeRow?.timeout_sec).toBe(86400);

  // Sealing via `bk lead finish --session S-lead` succeeds cleanly!
  const sealed = await dispatchAsync(
    ["lead", "finish", taskId, "--session", sLead],
    f.home,
  );
  expect(sealed).toContain("stage=building");

  // Revising a contract while task.stage === 'building' can also be sealed via `bk lead finish`!
  const revStart = await dispatchAsync(
    [
      "lead",
      "contract",
      "start",
      taskId,
      "--revise",
      "--if-version",
      String(f.engine.task(taskId).version),
      "--session",
      sLead,
    ],
    f.home,
  );
  expect(revStart).toContain("status=editing");
  await dispatchAsync(
    [
      "lead",
      "contract",
      "req",
      "add",
      taskId,
      "--text",
      "Revised requirement",
      "--session",
      sLead,
    ],
    f.home,
  );
  await dispatchAsync(
    [
      "lead",
      "contract",
      "check",
      "add",
      taskId,
      "--timeout",
      "1500",
      "--session",
      sLead,
      "--",
      "echo",
      "v2",
    ],
    f.home,
  );
  const revSealed = await dispatchAsync(
    ["lead", "finish", taskId, "--session", sLead],
    f.home,
  );
  expect(revSealed).toContain("rev=2 stage=building");
});

test("build finish --in-repo runs checks in primary repo tree so gitignored fixtures work safely", async () => {
  const f = makeFixture();
  writeFileSync(join(f.repo, ".gitignore"), "local-fixture.dat\n");
  execFileSync("git", ["-C", f.repo, "add", ".gitignore"]);
  execFileSync("git", [
    "-C",
    f.repo,
    "commit",
    "-q",
    "-m",
    "gitignore fixture",
  ]);
  // Gitignored local fixture exists ONLY in primary repo tree, not in detached worktree.
  writeFileSync(join(f.repo, "local-fixture.dat"), "artifact-data\n");

  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "In-repo check",
      "--goal",
      "Read gitignored fixture",
      "--",
      "test",
      "-f",
      "local-fixture.dat",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Default detached worktree does NOT have gitignored file -> CHECK_FAILED.
  await expect(
    dispatchAsync(
      [
        "build",
        "finish",
        taskId,
        "--summary",
        "try detached",
        "--session",
        sBuild,
      ],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "CHECK_FAILED" });

  // First failed check moved task back to building; re-running with --in-repo passes!
  const ok = await dispatchAsync(
    [
      "build",
      "finish",
      taskId,
      "--summary",
      "run in repo",
      "--in-repo",
      "--session",
      sBuild,
    ],
    f.home,
  );
  expect(ok).toContain("passed=1 failed=0 stage=work_review");
});

test("bk show RS-*/RD-*, full PL-*/W-* summaries, T-* links/events, and status title", async () => {
  const f = makeFixture();

  const aExp = f.engine.registerAgent({ name: "exp", provider: "local" });
  const aPlan = f.engine.registerAgent({ name: "plan", provider: "local" });
  const aBuild = f.engine.registerAgent({ name: "build", provider: "local" });
  const sExp = f.engine.startSession({ agent: aExp.id, adapter: "cli" }).id;
  const sPlan = f.engine.startSession({ agent: aPlan.id, adapter: "cli" }).id;
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--lane",
      "feature",
      "--title",
      "Full show visibility",
      "--goal",
      "Ensure no role content is truncated",
      "--",
      "sh",
      "-c",
      "seq 1 260",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Draft research RD-*
  const rAdd = await dispatchAsync(
    [
      "explore",
      "add",
      taskId,
      "--source",
      "src/auth.ts:12",
      "--req",
      "REQ-1",
      "--text",
      "Explorer found token expiry gap",
      "--session",
      sExp,
    ],
    f.home,
  );
  const draftId = /draft=(RD-[A-Za-z0-9]+)/.exec(rAdd)![1]!;
  const showDraft = await dispatchAsync(["show", draftId], f.home);
  expect(showDraft).toContain(`RESEARCH_DRAFT ${draftId}`);
  expect(showDraft).toContain("ITEM R1 source=src/auth.ts:12 req=REQ-1");
  expect(showDraft).toContain("Explorer found token expiry gap");

  // Sealed research RS-*
  const longResearchSummary = `RESEARCH_SUM ${"alpha ".repeat(40)}TAIL_RS`;
  const rFin = await dispatchAsync(
    [
      "explore",
      "finish",
      taskId,
      "--summary",
      longResearchSummary,
      "--session",
      sExp,
    ],
    f.home,
  );
  const rsId = /research=(RS-[A-Za-z0-9]+)/.exec(rFin)![1]!;
  const showRs = await dispatchAsync(["show", rsId], f.home);
  expect(showRs).toContain(`RESEARCH ${rsId}`);
  expect(showRs).toContain("TAIL_RS");
  expect(showRs).toContain("ITEM R1 source=src/auth.ts:12 req=REQ-1");
  expect(showRs).toContain("Explorer found token expiry gap");

  // Plan PL-* with long summary + long step detail
  const longPlanDetail = `PLAN_DETAIL ${"beta ".repeat(65)}TAIL_DETAIL`;
  await dispatchAsync(
    [
      "plan",
      "add",
      taskId,
      "--title",
      "Patch auth validator",
      "--reqs",
      "REQ-1",
      "--text",
      longPlanDetail,
      "--session",
      sPlan,
    ],
    f.home,
  );
  const longPlanSummary = `PLAN_SUM ${"gamma ".repeat(40)}TAIL_PL`;
  const pFin = await dispatchAsync(
    [
      "plan",
      "finish",
      taskId,
      "--summary",
      longPlanSummary,
      "--session",
      sPlan,
    ],
    f.home,
  );
  const plId = /plan=(PL-[A-Za-z0-9]+)/.exec(pFin)![1]!;
  const showPl = await dispatchAsync(["show", plId], f.home);
  expect(showPl).toContain("TAIL_PL");
  expect(showPl).toContain(
    "STEP S1 order=1 reqs=REQ-1 title=Patch auth validator",
  );
  const showPlStep = await dispatchAsync(
    ["show", plId, "--step", "S1"],
    f.home,
  );
  expect(showPlStep).toContain("TAIL_DETAIL");

  // Judge approves plan so builder can finish
  const aJudge = f.engine.registerAgent({
    name: "judge",
    provider: "external",
  });
  const sJudge = f.engine.startSession({ agent: aJudge.id, adapter: "cli" }).id;
  await dispatchAsync(
    [
      "review",
      "finish",
      plId,
      "--approve",
      "--note",
      "ok",
      "--session",
      sJudge,
    ],
    f.home,
  );

  // Builder commits a file and finishes with a long summary (>200 chars)
  writeFileSync(join(f.repo, "feature.txt"), "hello\n");
  execFileSync("git", ["-C", f.repo, "add", "feature.txt"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "add feature"]);
  const longWorkSummary = `WORK_SUM ${"delta ".repeat(45)}TAIL_W`;
  const bFin = await dispatchAsync(
    [
      "build",
      "finish",
      taskId,
      "--summary",
      longWorkSummary,
      "--session",
      sBuild,
    ],
    f.home,
  );
  const wId = /work=(W-[A-Za-z0-9]+)/.exec(bFin)![1]!;
  const showW = await dispatchAsync(["show", wId], f.home);
  expect(showW).toContain("TAIL_W");
  expect(showW).toContain("COMMIT ");
  expect(showW).toContain("FILES feature.txt");

  // Check status includes active task title
  const statusOut = await dispatchAsync(
    ["status", "--session", sBuild],
    f.home,
  );
  expect(statusOut).toContain(`ACTIVE ${taskId} "Full show visibility"`);

  // Check bk show T-* includes LINKS, TITLE, GOAL, EVENTS
  const showT = await dispatchAsync(["show", taskId], f.home);
  expect(showT).toContain(`LINKS contract=`);
  expect(showT).toContain(`plan=${plId}`);
  expect(showT).toContain(`work=${wId}`);
  expect(showT).toContain("TITLE Full show visibility");
  expect(showT).toContain("GOAL Ensure no role content is truncated");
  expect(showT).toContain("EVENTS");

  // Check bk show <sha64> --lines 260 and --offset 250
  const checks = f.engine.checkList({ task: taskId });
  const stdoutSha = checks[0]!.latestRun!.stdout_sha256!;
  const full260 = await dispatchAsync(
    ["show", stdoutSha, "--lines", "260"],
    f.home,
  );
  expect(full260).toContain("truncated=0");
  expect(full260).toContain("\n260");
  const paged = await dispatchAsync(
    ["show", stdoutSha, "--lines", "5", "--offset", "250"],
    f.home,
  );
  expect(paged).toContain("offset=250");
  expect(paged).toContain("251");
  expect(paged).toContain("255");
  expect(paged).not.toContain("\n256");
});

test("touchSession refreshes active non-expired assignment leases only", async () => {
  const f = makeFixture();

  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Lease refresh",
      "--goal",
      "Keep active leases alive",
      "--to",
      sBuild,
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  f.engine.claim({ task: taskId, role: "builder", session: sBuild });

  // Set lease to expire 5 minutes from now (still active, not expired).
  const soon = new Date(Date.now() + 5 * 60_000).toISOString();
  f.engine.store.db
    .query(
      "UPDATE assignments SET lease_expires_at=? WHERE task_id=? AND session_id=?",
    )
    .run(soon, taskId, sBuild);

  // Calling send touches session -> extends active lease to ~30m from now.
  f.engine.send({
    task: taskId,
    from: sBuild,
    to: "S-operator",
    body: "still working",
  });
  const afterRefresh = f.engine.store.db
    .query<{ lease_expires_at: string }, [string, string]>(
      "SELECT lease_expires_at FROM assignments WHERE task_id=? AND session_id=?",
    )
    .get(taskId, sBuild)!;
  expect(Date.parse(afterRefresh.lease_expires_at)).toBeGreaterThan(
    Date.now() + 20 * 60_000,
  );

  // Set lease to the past (expired) -> touchSession must NOT resurrect it.
  const past = new Date(Date.now() - 60_000).toISOString();
  f.engine.store.db
    .query(
      "UPDATE assignments SET lease_expires_at=? WHERE task_id=? AND session_id=?",
    )
    .run(past, taskId, sBuild);
  expect(() =>
    f.engine.send({
      task: taskId,
      from: sBuild,
      to: "S-operator",
      body: "too late",
    }),
  ).toThrow("Assignment expired");
  const afterExpired = f.engine.store.db
    .query<{ lease_expires_at: string }, [string, string]>(
      "SELECT lease_expires_at FROM assignments WHERE task_id=? AND session_id=?",
    )
    .get(taskId, sBuild)!;
  expect(afterExpired.lease_expires_at).toBe(past);
});

test("check capture appends explicit truncation marker past 8MiB", async () => {
  const f = makeFixture();

  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Big output",
      "--goal",
      "Mark truncated capture",
      "--",
      "sh",
      "-c",
      "head -c 8388700 /dev/zero | tr '\\0' 'a'",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  await dispatchAsync(
    ["build", "finish", taskId, "--summary", "emit 8MiB+", "--session", sBuild],
    f.home,
  );
  const sha = f.engine.checkList({ task: taskId })[0]!.latestRun!
    .stdout_sha256!;
  const obj = f.engine.evidenceShow(sha, 10, 0, 9 * 1024 * 1024);
  expect(obj.excerpt).toContain("[output truncated at 8MiB]");
});

test("bk show C-*/CD-*, contract show --full, CR-* full sha/--stdout/--stderr, and sha prefix", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const projectId = f.engine.ensureProject({ path: f.repo }).id;

  const newOut = await dispatchAsync(
    [
      "lead",
      "task",
      "new",
      "--project",
      projectId,
      "--title",
      "Contract show test",
      "--goal",
      "Expose full contract & CR logs",
      "--lane",
      "patch",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(newOut)![1]!;
  const startDraft = await dispatchAsync(
    ["lead", "contract", "start", taskId],
    f.home,
  );
  const draftId = /draft=(CD-[A-Za-z0-9]+)/.exec(startDraft)![1]!;
  await dispatchAsync(
    [
      "lead",
      "contract",
      "req",
      "add",
      taskId,
      "--title",
      "Preserve error detail",
      "--text",
      "Return full stderr context when validation fails",
    ],
    f.home,
  );
  await dispatchAsync(
    [
      "lead",
      "contract",
      "check",
      "add",
      taskId,
      "--reqs",
      "REQ-1",
      "--timeout",
      "120",
      "--",
      "sh",
      "-c",
      "printf 'line1\\nline2\\nline3\\nline4\\n'",
    ],
    f.home,
  );

  // Draft contract printable via bk show CD-* and bk lead contract show --full
  const showCd = await dispatchAsync(["show", draftId], f.home);
  expect(showCd).toContain(`DRAFT ${draftId}`);
  expect(showCd).toContain("REQ REQ-1 [mandatory] Preserve error detail");
  expect(showCd).toContain("Return full stderr context when validation fails");
  expect(showCd).toContain(
    "CHECK ACC-1 [mandatory] timeout=120s cwd=. reqs=REQ-1",
  );
  expect(showCd).toContain('argv=["sh","-c","printf');

  const sealedOut = await dispatchAsync(["lead", "finish", taskId], f.home);
  const contractId = /contract=(C-[A-Za-z0-9]+)/.exec(sealedOut)![1]!;

  // Sealed contract printable via bk show C-* and contract show --full
  const showC = await dispatchAsync(["show", contractId], f.home);
  expect(showC).toContain(`CONTRACT ${contractId}`);
  expect(showC).toContain("REQ REQ-1 [mandatory] Preserve error detail");
  expect(showC).toContain(
    "CHECK ACC-1 [mandatory] timeout=120s cwd=. reqs=REQ-1",
  );
  const fullContract = await dispatchAsync(
    ["lead", "contract", "show", taskId, "--full"],
    f.home,
  );
  expect(fullContract).toBe(showC);

  // Default contract show stays compact (3 lines)
  const compactContract = await dispatchAsync(
    ["lead", "contract", "show", taskId],
    f.home,
  );
  expect(compactContract.split("\n").length).toBe(3);

  // Build finish produces CR-* with full 64-hex stdout sha
  await dispatchAsync(
    ["build", "finish", taskId, "--summary", "done", "--session", sBuild],
    f.home,
  );
  const crId = f.engine.checkList({ task: taskId })[0]!.latestRun!.id;
  const fullSha = f.engine.checkList({ task: taskId })[0]!.latestRun!
    .stdout_sha256!;
  expect(fullSha.length).toBe(64);

  const showCr = await dispatchAsync(["show", crId], f.home);
  expect(showCr).toContain(`stdout=${fullSha}`);

  // Prefix lookup works (>=7 hex chars)
  const showPrefix = await dispatchAsync(
    ["show", fullSha.slice(0, 12)],
    f.home,
  );
  expect(showPrefix).toContain("line1");
  expect(showPrefix).toContain("line4");

  // Direct --stdout (with paging) and --stderr on CR-*
  const crStdout = await dispatchAsync(
    ["show", crId, "--stdout", "--lines", "2", "--offset", "1"],
    f.home,
  );
  expect(crStdout).toContain("line2");
  expect(crStdout).toContain("line3");
  expect(crStdout).not.toContain("line1");
  expect(crStdout).not.toContain("line4");
  expect(await dispatchAsync(["show", crId, "--stderr"], f.home)).toBe(
    "EMPTY stderr",
  );
  await expect(
    dispatchAsync(["show", crId, "--stdout", "--stderr"], f.home),
  ).rejects.toMatchObject({ code: "USAGE" });
});

test("offered assignment does not expire while waiting; 30m lease starts on claim", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Long offline build",
      "--goal",
      "Keep offered role alive until first bk call",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  await dispatchAsync(
    ["lead", "task", "assign", taskId, "--to", sBuild, "--role", "builder"],
    f.home,
  );
  const offered = f.engine.store.db
    .query<{ status: string; lease_expires_at: string }, [string, string]>(
      "SELECT status, lease_expires_at FROM assignments WHERE task_id=? AND session_id=?",
    )
    .get(taskId, sBuild)!;
  expect(offered.status).toBe("offered");
  expect(offered.lease_expires_at).toBe("9999-12-31T23:59:59.000Z");

  // Auto-claim on first build finish starts the real 30-min active lease.
  await dispatchAsync(
    ["build", "finish", taskId, "--summary", "done", "--session", sBuild],
    f.home,
  );
  const active = f.engine.store.db
    .query<{ status: string; lease_expires_at: string }, [string, string]>(
      "SELECT status, lease_expires_at FROM assignments WHERE task_id=? AND session_id=?",
    )
    .get(taskId, sBuild)!;
  expect(active.status).toBe("active");
  expect(Date.parse(active.lease_expires_at)).toBeGreaterThan(
    Date.now() + 20 * 60_000,
  );
  expect(Date.parse(active.lease_expires_at)).toBeLessThan(
    Date.now() + 45 * 60_000,
  );
});

test("A: project-level check mode (in-repo default + --detached override)", async () => {
  const f = makeFixture();
  writeFileSync(join(f.repo, ".gitignore"), "fixture.bin\n");
  execFileSync("git", ["-C", f.repo, "add", ".gitignore"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "ignore fixture"]);
  writeFileSync(join(f.repo, "fixture.bin"), "data\n");

  const addOut = await dispatchAsync(
    [
      "lead",
      "project",
      "add",
      f.repo,
      "--name",
      "sidecar",
      "--checks",
      "in-repo",
    ],
    f.home,
  );
  expect(addOut).toContain("checks=in-repo");
  const projectId = /project=(P-[A-Za-z0-9]+)/.exec(addOut)![1]!;
  expect(await dispatchAsync(["show", projectId], f.home)).toContain(
    "checks=in-repo",
  );

  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Auto in-repo",
      "--goal",
      "Use project check mode",
      "--",
      "test",
      "-f",
      "fixture.bin",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // --detached overrides project in-repo -> fails because fixture is gitignored.
  await expect(
    dispatchAsync(
      [
        "build",
        "finish",
        taskId,
        "--summary",
        "force worktree",
        "--detached",
        "--session",
        sBuild,
      ],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "CHECK_FAILED" });

  // No flag honors project check_mode='in-repo' -> passes!
  const ok = await dispatchAsync(
    [
      "build",
      "finish",
      taskId,
      "--summary",
      "project default",
      "--session",
      sBuild,
    ],
    f.home,
  );
  expect(ok).toContain("passed=1 failed=0 stage=work_review");

  // Flip via project set
  const setOut = await dispatchAsync(
    ["lead", "project", "set", projectId, "--checks", "worktree"],
    f.home,
  );
  expect(setOut).toContain("checks=worktree");
});

test("B/D/E/F/G: check tail, status operator view, review waive, evidence attach, external_ref, and C: auto-backup", async () => {
  const f = makeFixture();
  const prevKeep = process.env.BITDESK_AUTO_BACKUP_KEEP;
  process.env.BITDESK_AUTO_BACKUP_KEEP = "2";
  try {
    const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
    const sBuild = f.engine.startSession({
      agent: aBuild.id,
      adapter: "cli",
      externalRef: "t3-thread-abc",
    }).id;

    // G: external_ref in bk status --session
    const stSession = await dispatchAsync(
      ["status", "--session", sBuild],
      f.home,
    );
    expect(stSession).toContain("ref=t3-thread-abc");

    const startOut = await dispatchAsync(
      [
        "lead",
        "start",
        "--path",
        f.repo,
        "--title",
        "Decode slice",
        "--goal",
        "Attach evidence and waive review",
        "--",
        "sh",
        "-c",
        "printf 'step1\\nstep2\\nstep3\\n'",
      ],
      f.home,
    );
    const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

    // Commit evidence file inside repo
    writeFileSync(join(f.repo, "evidence.txt"), "decoded-ok\n");
    execFileSync("git", ["-C", f.repo, "add", "evidence.txt"]);
    execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "add evidence"]);

    // F: reject path traversal in --evidence
    await expect(
      dispatchAsync(
        [
          "build",
          "finish",
          taskId,
          "--summary",
          "bad evidence",
          "--evidence",
          "../outside.txt",
          "--session",
          sBuild,
        ],
        f.home,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // F: attach valid evidence file
    const bFin = await dispatchAsync(
      [
        "build",
        "finish",
        taskId,
        "--summary",
        "decoded cleanly",
        "--evidence",
        "evidence.txt",
        "--session",
        sBuild,
      ],
      f.home,
    );
    const workId = /work=(W-[A-Za-z0-9]+)/.exec(bFin)![1]!;
    const showW = await dispatchAsync(["show", workId], f.home);
    expect(showW).toContain("EVIDENCE evidence.txt sha=");
    const evSha = /EVIDENCE evidence\.txt sha=([0-9a-f]{64})/.exec(showW)![1]!;
    expect(await dispatchAsync(["show", evSha], f.home)).toContain(
      "decoded-ok",
    );

    // B: check list shows elapsed_ms + last, check tail reads stored/live output
    const cList = await dispatchAsync(
      ["build", "check", "list", taskId],
      f.home,
    );
    expect(cList).toContain("elapsed_ms=");
    expect(cList).toContain("last=");
    const crId = /run=(CR-[A-Za-z0-9]+)/.exec(cList)![1]!;
    const tailOut = await dispatchAsync(
      ["build", "check", "tail", crId, "--lines", "2"],
      f.home,
    );
    expect(tailOut).toContain(`CHECK_TAIL ${crId}`);
    expect(tailOut).toContain("step2");
    expect(tailOut).toContain("step3");
    expect(tailOut).not.toContain("step1");

    // D: bk show T-* includes CHECKS line; bk status without session shows operator overview
    const showT = await dispatchAsync(["show", taskId], f.home);
    expect(showT).toContain("CHECKS 1/1 (ACC-1:passed)");
    const opStatus = await dispatchAsync(["status"], f.home);
    expect(opStatus).toContain("STATUS operator open=1");
    expect(opStatus).toContain(`TASK ${taskId} stage=work_review`);
    expect(opStatus).toContain("INBOX unread=");

    // G: external_ref in bk show M-*
    const sendOut = await dispatchAsync(
      [
        "message",
        "send",
        "--to",
        "S-operator",
        "--task",
        taskId,
        "--text",
        "ready for waive",
        "--session",
        sBuild,
      ],
      f.home,
    );
    const msgId = /message=(M-[A-Za-z0-9]+)/.exec(sendOut)![1]!;
    const showM = await dispatchAsync(
      ["show", msgId, "--session", "S-operator"],
      f.home,
    );
    expect(showM).toContain(`from=${sBuild} (ref=t3-thread-abc)`);

    // E: --waive-review requires --reason
    await expect(
      dispatchAsync(["lead", "finish", taskId, "--waive-review"], f.home),
    ).rejects.toMatchObject({ code: "USAGE" });

    // E + C: waive review delivers & triggers auto-backup
    const waived = await dispatchAsync(
      [
        "lead",
        "finish",
        taskId,
        "--waive-review",
        "--reason",
        "decode-only evidence slice",
      ],
      f.home,
    );
    expect(waived).toContain(`OK waived=${taskId}`);
    expect(waived).toContain("stage=delivered");
    expect(waived).toContain("backup=");
    const logOut = await dispatchAsync(
      ["log", taskId, "--limit", "10"],
      f.home,
    );
    expect(logOut).toContain("review.waived");
  } finally {
    if (prevKeep === undefined) delete process.env.BITDESK_AUTO_BACKUP_KEEP;
    else process.env.BITDESK_AUTO_BACKUP_KEEP = prevKeep;
  }
});

test("H1-H8: brief (<=40 lines plain text), attachments (message/review), findings, summary-file, role recipient, export/import, watch/wait, minified json", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const aJudge = f.engine.registerAgent({ name: "j", provider: "external" });
  const sBuild = f.engine.startSession({
    agent: aBuild.id,
    adapter: "cli",
    externalRef: "builder-ref",
  }).id;
  const sJudge = f.engine.startSession({
    agent: aJudge.id,
    adapter: "cli",
    externalRef: "judge-ref",
  }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Handoff test",
      "--goal",
      "Verify agent-to-agent handoff core",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // H6: --summary-file with > 2000 chars (up to 12000)
  const summaryPath = join(f.root, "summary.txt");
  const longSummary = `HANDOFF_LONG ${"detail ".repeat(400)}END_LONG`;
  expect(longSummary.length).toBeGreaterThan(2000);
  writeFileSync(summaryPath, longSummary);

  const bFin = await dispatchAsync(
    [
      "build",
      "finish",
      taskId,
      "--summary-file",
      summaryPath,
      "--session",
      sBuild,
    ],
    f.home,
  );
  const workId = /work=(W-[A-Za-z0-9]+)/.exec(bFin)![1]!;

  // H3: review add --file + message send --file + H8: --to role:builder
  const notePath = join(f.root, "handoff-note.txt");
  writeFileSync(notePath, "attached-handoff-payload\n");
  const revFile = join(f.root, "review-trace.txt");
  writeFileSync(revFile, "trace-line-1\n");
  await dispatchAsync(
    [
      "review",
      "add",
      workId,
      "--severity",
      "major",
      "--text",
      "Add edge-case test for empty input",
      "--file",
      revFile,
      "--session",
      sJudge,
    ],
    f.home,
  );
  const msgOut = await dispatchAsync(
    [
      "message",
      "send",
      "--to",
      "role:builder",
      "--task",
      taskId,
      "--text",
      "Please see attached review notes",
      "--file",
      notePath,
      "--session",
      sJudge,
    ],
    f.home,
  );
  expect(msgOut).toContain(`to=${sBuild}`);
  const msgId = /message=(M-[A-Za-z0-9]+)/.exec(msgOut)![1]!;
  const msgText = await dispatchAsync(
    ["show", msgId, "--session", sBuild],
    f.home,
  );
  expect(msgText).toContain("ref=judge-ref");
  const attSha = /sha=([0-9a-f]{64})/.exec(msgText)![1]!;

  // H3: bk show <sha> --out <file>
  const outPath = join(f.root, "extracted.txt");
  const exportObjOut = await dispatchAsync(
    ["show", attSha, "--out", outPath],
    f.home,
  );
  expect(exportObjOut).toContain("OK object=");
  expect(readFileSync(outPath, "utf8")).toBe("attached-handoff-payload\n");

  // H5: bk review findings + open findings in bk show W-*
  const findingsText = await dispatchAsync(
    ["review", "findings", workId],
    f.home,
  );
  expect(findingsText).toContain("Add edge-case test for empty input");
  expect(findingsText).toContain("[attachment:review-trace.txt sha=");
  const findingsRaw = await dispatchAsync(
    ["review", "findings", taskId, "--json"],
    f.home,
  );
  expect(findingsRaw).not.toContain("\n"); // minified single-line JSON
  const findingsJson = JSON.parse(findingsRaw) as {
    items: Array<{ text: string }>;
  };
  expect(findingsJson.items.length).toBeGreaterThanOrEqual(1);
  const showWork = await dispatchAsync(["show", workId], f.home);
  expect(showWork).toContain("Add edge-case test for empty input");
  expect(showWork).toContain("END_LONG");

  // H2: bk brief (plain text, <= 40 lines, no --json) + --since
  const briefText = await dispatchAsync(
    ["brief", taskId, "--session", sBuild],
    f.home,
  );
  expect(briefText.split("\n").length).toBeLessThanOrEqual(40);
  expect(briefText).toContain(`BRIEF ${taskId}`);
  expect(briefText).toContain("CHECKS 1/1 ACC-1:passed");
  expect(briefText).toContain("Add edge-case test for empty input");
  expect(briefText).toContain("Please see attached review notes");
  expect(briefText).toContain("EVENTS ");
  const briefSince = await dispatchAsync(
    ["brief", taskId, "--session", sBuild, "--since", "0"],
    f.home,
  );
  expect(briefSince.split("\n").length).toBeLessThanOrEqual(40);
  await expect(
    dispatchAsync(["brief", taskId, "--json"], f.home),
  ).rejects.toMatchObject({ code: "USAGE" });
  await expect(
    dispatchAsync(["show", taskId, "--json"], f.home),
  ).rejects.toMatchObject({ code: "USAGE" });

  // H1: opt-in minified single-line --json on narrow commands
  const stOpRaw = await dispatchAsync(["status", "--json"], f.home);
  expect(stOpRaw).not.toContain("\n");
  expect((JSON.parse(stOpRaw) as { mode: string }).mode).toBe("operator");
  expect(
    (
      JSON.parse(
        await dispatchAsync(["status", "--session", sBuild, "--json"], f.home),
      ) as { mode: string }
    ).mode,
  ).toBe("session");
  expect(
    (
      JSON.parse(
        await dispatchAsync(
          ["next", taskId, "--session", sBuild, "--json"],
          f.home,
        ),
      ) as { role: string }
    ).role,
  ).toBe("builder");
  expect(
    Array.isArray(
      (
        JSON.parse(await dispatchAsync(["log", taskId, "--json"], f.home)) as {
          items: unknown[];
        }
      ).items,
    ),
  ).toBe(true);
  expect(
    Array.isArray(
      JSON.parse(
        await dispatchAsync(
          ["build", "check", "list", taskId, "--json"],
          f.home,
        ),
      ) as unknown[],
    ),
  ).toBe(true);
  expect(
    (
      JSON.parse(await dispatchAsync(["build", "inbox", "--json"], f.home)) as {
        role: string;
      }
    ).role,
  ).toBe("build");

  // H4: bk export / bk import cross-DB bundle roundtrip (with blobs)
  const bundlePath = join(f.root, "task-bundle.json");
  const expOut = await dispatchAsync(
    ["export", taskId, "--out", bundlePath],
    f.home,
  );
  expect(expOut).toContain(`OK exported=${taskId}`);
  const home2 = join(f.root, "home2");
  await dispatchAsync(["init"], home2);
  const impOut = await dispatchAsync(["import", bundlePath], home2);
  expect(impOut).toContain(`OK imported=${taskId}`);
  expect(await dispatchAsync(["show", taskId], home2)).toContain(
    "Handoff test",
  );
  expect(await dispatchAsync(["show", attSha], home2)).toContain(
    "attached-handoff-payload",
  );
  // Re-importing same task fails cleanly
  await expect(
    dispatchAsync(["import", bundlePath], home2),
  ).rejects.toMatchObject({
    code: "ALREADY_EXISTS",
  });

  // H7: bk inbox --wait returns immediately when unread message exists; bk watch --since 0 returns NDJSON
  const waited = await dispatchAsync(
    ["inbox", "--wait", "--timeout", "1", "--session", sBuild, "--json"],
    f.home,
  );
  expect(waited).not.toContain("\n");
  expect(
    (JSON.parse(waited) as { items: unknown[] }).items.length,
  ).toBeGreaterThanOrEqual(1);
  const watched = await dispatchAsync(
    ["watch", taskId, "--since", "0", "--timeout", "1", "--json"],
    f.home,
  );
  expect(watched.split("\n").length).toBeGreaterThanOrEqual(1);
  expect(() => {
    JSON.parse(watched.split("\n")[0]!) as unknown;
  }).not.toThrow();
});

test("bk brief on unassigned session shows open stage role and NEXT (read-only) and touches last_seen_at", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const aPeek = f.engine.registerAgent({ name: "p", provider: "external" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const sPeek = f.engine.startSession({ agent: aPeek.id, adapter: "cli" }).id;

  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Brief role resolution",
      "--goal",
      "Fresh builder sees NEXT instead of WAIT",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Backdate last_seen_at to confirm brief refreshes it.
  const oldTs = "2000-01-01T00:00:00.000Z";
  f.engine.store.db
    .query("UPDATE sessions SET last_seen_at=? WHERE id=?")
    .run(oldTs, sBuild);

  // Unassigned builder gets role=builder(unclaimed) + actionable NEXT, without claiming prematurely.
  const briefOpen = await dispatchAsync(
    ["brief", taskId, "--session", sBuild],
    f.home,
  );
  expect(briefOpen).toContain("role=builder(unclaimed)");
  expect(briefOpen).toContain(`NEXT bk build finish ${taskId}`);
  expect(briefOpen).not.toContain("WAIT for builder");
  const seenAfter = f.engine.store.db
    .query<{ last_seen_at: string }, [string]>(
      "SELECT last_seen_at FROM sessions WHERE id=?",
    )
    .get(sBuild)!;
  expect(seenAfter.last_seen_at).not.toBe(oldTs);
  const assignCount = f.engine.store.db
    .query<{ cnt: number }, [string]>(
      "SELECT count(*) AS cnt FROM assignments WHERE task_id=?",
    )
    .get(taskId)!;
  expect(assignCount.cnt).toBe(0);

  // Once offered to sBuild, sBuild sees role=builder(offered) + NEXT, while sPeek sees role=observer + WAIT.
  await dispatchAsync(
    ["lead", "task", "assign", taskId, "--to", sBuild, "--role", "builder"],
    f.home,
  );
  const briefOffered = await dispatchAsync(
    ["brief", taskId, "--session", sBuild],
    f.home,
  );
  expect(briefOffered).toContain("role=builder(offered)");
  expect(briefOffered).toContain(`NEXT bk build finish ${taskId}`);

  const briefOther = await dispatchAsync(
    ["brief", taskId, "--session", sPeek],
    f.home,
  );
  expect(briefOther).toContain("role=observer");
  expect(briefOther).toContain("WAIT for builder");
});

test("#12: --next-step and --next-step-file stored in body_json, surfaced in brief/show/export/import", async () => {
  const f = makeFixture();
  const aBuild = f.engine.registerAgent({ name: "b", provider: "local" });
  const sBuild = f.engine.startSession({ agent: aBuild.id, adapter: "cli" }).id;
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Next step field",
      "--goal",
      "Make brief self-contained with next slice proposal",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  const nextStepFile = join(f.root, "next-step.md");
  writeFileSync(
    nextStepFile,
    "Slice 448: wire descriptor table and run targeted unit tests.\n",
  );
  const bFin = await dispatchAsync(
    [
      "build",
      "finish",
      taskId,
      "--summary",
      "Decoded table layout",
      "--next-step-file",
      nextStepFile,
      "--session",
      sBuild,
    ],
    f.home,
  );
  const workId = /work=(W-[A-Za-z0-9]+)/.exec(bFin)![1]!;

  const brief = await dispatchAsync(
    ["brief", taskId, "--session", sBuild],
    f.home,
  );
  expect(brief.split("\n").length).toBeLessThanOrEqual(40);
  expect(brief).toContain(
    "NEXT_STEP Slice 448: wire descriptor table and run targeted unit tests.",
  );
  expect(await dispatchAsync(["show", workId], f.home)).toContain(
    "NEXT_STEP Slice 448: wire descriptor table and run targeted unit tests.",
  );
  expect(await dispatchAsync(["show", taskId], f.home)).toContain(
    "NEXT_STEP Slice 448: wire descriptor table and run targeted unit tests.",
  );

  // Survives export/import verbatim via body_json
  const bundlePath = join(f.root, "next-step-bundle.json");
  await dispatchAsync(["export", taskId, "--out", bundlePath], f.home);
  const home2 = join(f.root, "home-next-step");
  await dispatchAsync(["init"], home2);
  await dispatchAsync(["import", bundlePath], home2);
  expect(await dispatchAsync(["show", workId], home2)).toContain(
    "NEXT_STEP Slice 448: wire descriptor table and run targeted unit tests.",
  );
});
