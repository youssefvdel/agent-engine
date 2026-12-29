import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const taskId = /task=(T-[a-f0-9]+)/.exec(startOut)![1]!;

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

  // Explorer: batch add 2 notes with auto-generated keys R1, R2 -> finish
  const notesFile = join(f.root, "notes.md");
  writeFileSync(
    notesFile,
    [
      "source: README.md",
      "req: REQ-1",
      "Repo baseline confirmed.",
      "---",
      "source: src/app.ts",
      "No existing handler found.",
    ].join("\n"),
  );
  const expAdd = await dispatchAsync(
    ["explore", "add", "--file", notesFile, "--session", sExp],
    f.home,
  );
  expect(expAdd).toContain("OK added=2");
  const expFin = await dispatchAsync(
    ["explore", "finish", "--summary", "Research done", "--session", sExp],
    f.home,
  );
  expect(expFin).toContain("stage=planning");

  // Planner: batch add 2 steps with auto-generated keys S1, S2 -> finish
  const planFile = join(f.root, "plan.md");
  writeFileSync(
    planFile,
    [
      "title: Add feature file",
      "reqs: REQ-1",
      "Create feature.txt with verified content.",
      "---",
      "title: Commit cleanly",
      "Stage and commit feature.txt.",
    ].join("\n"),
  );
  const planAdd = await dispatchAsync(
    ["plan", "add", "--file", planFile, "--session", sPlan],
    f.home,
  );
  expect(planAdd).toContain("OK added=2");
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
  const t1 = /task=(T-[a-f0-9]+)/.exec(t1Out)![1]!;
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
  const t2 = /task=(T-[a-f0-9]+)/.exec(t2Out)![1]!;

  writeFileSync(join(f.repo, "shared.ts"), "export const v = 1;\n");
  execFileSync("git", ["-C", f.repo, "add", "shared.ts"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "task a change"]);

  const sub1 = await dispatchAsync(
    [
      "build",
      "submit",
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
      "submit",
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
  const taskId = /task=(T-[a-f0-9]+)/.exec(startOut)![1]!;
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
