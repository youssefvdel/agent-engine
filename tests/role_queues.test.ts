import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch, dispatchAsync } from "../src/cli.ts";
import { Store } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import {
  allRoleQueues,
  roleInboxNotice,
  roleQueue,
} from "../src/role_queues.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  store: Store;
  engine: Engine;
};
const created: Fixture[] = [];

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-roles-"));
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

test("role-scoped namespaces hand off tasks automatically with tail inbox notices", async () => {
  const f = makeFixture();
  const a1 = f.engine.registerAgent({ name: "agent-1", provider: "local" });
  const a2 = f.engine.registerAgent({ name: "agent-2", provider: "local" });
  const a3 = f.engine.registerAgent({ name: "agent-3", provider: "local" });
  const a4 = f.engine.registerAgent({ name: "agent-4", provider: "local" });
  const sExp = f.engine.startSession({ agent: a1.id, adapter: "cli" });
  const sPlan = f.engine.startSession({ agent: a2.id, adapter: "cli" });
  const sBuild = f.engine.startSession({ agent: a3.id, adapter: "cli" });
  const sJudge = f.engine.startSession({ agent: a4.id, adapter: "cli" });

  // Feature task starts in researching via `bk lead start`
  const startOut = await dispatchAsync(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Feature X",
      "--goal",
      "Ship feature X cleanly",
      "--lane",
      "feature",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const taskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;

  // Explorer sees task in `bk explore inbox`
  const expInbox = await dispatchAsync(["explore", "inbox"], f.home);
  expect(expInbox).toContain(`QUEUE ${taskId} stage=researching`);

  // Assign planner + builder + judge so automatic handoff task_notice fires
  f.engine.assign({
    task: taskId,
    session: sExp.id,
    role: "explorer",
    expectedVersion: f.engine.task(taskId).version,
  });
  f.engine.assign({
    task: taskId,
    session: sPlan.id,
    role: "planner",
    expectedVersion: f.engine.task(taskId).version,
  });
  f.engine.assign({
    task: taskId,
    session: sBuild.id,
    role: "builder",
    expectedVersion: f.engine.task(taskId).version,
  });
  f.engine.assign({
    task: taskId,
    session: sJudge.id,
    role: "judge",
    expectedVersion: f.engine.task(taskId).version,
  });

  // Explorer adds research (auto-claims) and finishes -> task moves to planning AND notifies planner inbox!
  await dispatchAsync(
    [
      "explore",
      "add",
      "--key",
      "R1",
      "--source",
      "README.md",
      "--text",
      "Baseline repo",
      "--session",
      sExp.id,
    ],
    f.home,
  );
  await dispatchAsync(
    ["explore", "finish", "--summary", "Research done", "--session", sExp.id],
    f.home,
  );

  // Planner sees BOTH live queue item AND unread auto-handoff message!
  const planInbox = await dispatchAsync(
    ["plan", "inbox", "--session", sPlan.id],
    f.home,
  );
  expect(planInbox).toContain(`QUEUE ${taskId} stage=planning`);
  expect(planInbox).toContain("Research submitted");

  // Planner adds step (auto-claims) and finishes -> tail notice warns judge queue, moves to plan_review!
  const stepOut = await dispatchAsync(
    [
      "plan",
      "add",
      "--key",
      "S1",
      "--title",
      "Implement",
      "--text",
      "Write code",
      "--reqs",
      "REQ-1",
      "--session",
      sPlan.id,
    ],
    f.home,
  );
  expect(stepOut).toContain("INBOX role=plan");
  await dispatchAsync(
    ["plan", "finish", "--summary", "Plan ready", "--session", sPlan.id],
    f.home,
  );

  // Judge sees plan_review queue + unread handoff notice!
  const judgeInbox = await dispatchAsync(
    ["review", "inbox", "--session", sJudge.id],
    f.home,
  );
  expect(judgeInbox).toContain(`QUEUE ${taskId} stage=plan_review`);
  expect(judgeInbox).toContain("Plan submitted");

  // Verify roleQueue & notice helpers directly
  expect(roleQueue(f.store, "review")).toHaveLength(1);
  expect(allRoleQueues(f.store).review).toHaveLength(1);
  expect(roleInboxNotice(f.store, "review", sJudge.id).text).toContain(
    "INBOX role=review waiting=1 unread=1 -> bk review inbox",
  );

  // Help menus show role-scoped instructions
  expect(dispatch(["lead", "help"], f.home)).toContain("bk lead <command>");
  expect(dispatch(["plan", "help"], f.home)).toContain("bk plan <command>");
  expect(dispatch(["build", "help"], f.home)).toContain("bk build <command>");
  expect(dispatch(["review", "help"], f.home)).toContain("bk review <command>");
  expect(dispatch(["explore", "help"], f.home)).toContain(
    "bk explore <command>",
  );
});

test("legacy flat commands and removed redundant verbs are rejected with redirects", async () => {
  const f = makeFixture();
  for (const [legacy, expectedHint] of [
    ["start", "bk lead start"],
    ["task", "bk lead task"],
    ["contract", "bk lead contract"],
    ["project", "bk lead project"],
    ["research", "bk explore"],
    ["work", "bk build"],
    ["check", "bk build check"],
  ] as const) {
    expect(() => dispatch([legacy], f.home)).toThrow(expectedHint);
    await expect(dispatchAsync([legacy], f.home)).rejects.toThrow(expectedHint);
  }
  expect(() => dispatch(["lead", "contract", "seal"], f.home)).toThrow(
    "bk lead finish",
  );
  expect(() => dispatch(["lead", "task", "deliver"], f.home)).toThrow(
    "bk lead finish",
  );
  expect(() => dispatch(["build", "submit"], f.home)).toThrow(
    "bk build finish",
  );
  expect(() => dispatch(["review", "approve"], f.home)).toThrow(
    "bk review finish --approve",
  );
  expect(() => dispatch(["plan", "step", "add"], f.home)).toThrow(
    "bk plan add",
  );
  expect(() => dispatch(["lead", "graph"], f.home)).toThrow("Unknown command");
  expect(() => dispatch(["lead", "assign"], f.home)).toThrow("Unknown command");
  expect(() => dispatch(["lead", "deliver"], f.home)).toThrow(
    "Unknown command",
  );
});
