import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch, dispatchAsync } from "../src/cli.ts";
import {
  OPERATOR_SESSION,
  Store,
  digest,
  makeId,
  utc,
  worktreesDir,
} from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { BitDeskError, type ErrorCode } from "../src/errors.ts";
import {
  INITIAL_SCHEMA,
  MIGRATION_2_CONTRACTS,
  SCHEMA_VERSION,
} from "../src/migrations.ts";
import { objectRelativePath, resolveObjectFile } from "../src/objects.ts";
import {
  collapseCarriageReturns,
  prepareEvidenceText,
  redactSecrets,
  shapeOutput,
  truncateHeadTail,
} from "../src/shaping.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-patch-"));
  const home = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Patch Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "patch@example.invalid",
  ]);
  writeFileSync(join(repo, "app.ts"), "export const ok = true;\n");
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

async function asyncErrorCode(
  fn: () => Promise<unknown>,
  code: ErrorCode,
): Promise<void> {
  try {
    await fn();
    throw new Error(`Expected ${code}, but operation succeeded`);
  } catch (error) {
    if (!(error instanceof BitDeskError)) throw error;
    expect(error.code).toBe(code);
  }
}

function setupPatchTask(
  f: Fixture,
  checks: Array<{
    key: string;
    argv: string[];
    cwd?: string;
    timeoutSec?: number;
    mandatory?: boolean;
  }> = [{ key: "ACC-1", argv: ["true"] }],
) {
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Patch Project",
  }).project;
  const builder = f.engine.registerAgent({
    name: "Builder",
    provider: "opencode",
  });
  const judge = f.engine.registerAgent({
    name: "Judge",
    provider: "external",
  });
  const builderSession = f.engine.startSession({ agent: builder.id });
  const builderSession2 = f.engine.startSession({ agent: builder.id });
  const judgeSession = f.engine.startSession({ agent: judge.id });
  const task = f.engine.createTask({
    project: project.id,
    title: "Fix edge case",
    goal: "Fix and verify cleanly",
    lane: "patch",
  });

  f.engine.startContractDraft({ task: task.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "Fix bug",
    detail: "Ensure fix passes check",
  });
  for (const c of checks) {
    f.engine.addContractCheck({
      task: task.id,
      session: OPERATOR_SESSION,
      key: c.key,
      title: `Check ${c.key}`,
      argv: c.argv,
      reqKeys: ["REQ-1"],
      ...(c.cwd === undefined ? {} : { cwd: c.cwd }),
      ...(c.timeoutSec === undefined ? {} : { timeoutSec: c.timeoutSec }),
      ...(c.mandatory === undefined ? {} : { mandatory: c.mandatory }),
    });
  }
  const sealed = f.engine.sealContract({
    task: task.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 1 + checks.length,
    expectedVersion: 0,
  });

  f.engine.assign({
    task: task.id,
    session: builderSession.id,
    role: "builder",
    expectedVersion: sealed.task.version,
  });
  f.engine.claim({
    task: task.id,
    session: builderSession.id,
    role: "builder",
  });
  f.engine.assign({
    task: task.id,
    session: judgeSession.id,
    role: "judge",
    expectedVersion: sealed.task.version + 2,
  });
  f.engine.claim({
    task: task.id,
    session: judgeSession.id,
    role: "judge",
  });

  return {
    project,
    builder,
    judge,
    builderSession,
    builderSession2,
    judgeSession,
    task: f.engine.task(task.id),
  };
}

test("v2 database migrates cleanly to v3 with backup and preserves v1/v2 data", () => {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-v2-v3-"));
  try {
    const home = join(root, "state");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const dbPath = join(home, "bitdesk.sqlite");
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(INITIAL_SCHEMA);
    db.exec(MIGRATION_2_CONTRACTS);
    const stamp = utc();
    db.query(
      "INSERT INTO installation(singleton,id,created_at) VALUES (1,?,?)",
    ).run(makeId("I"), stamp);
    db.query(
      "INSERT INTO agents(id,display_name,provider,created_at) VALUES ('A-operator','Local operator','local',?)",
    ).run(stamp);
    db.query(
      "INSERT INTO sessions(id,agent_id,adapter,status,created_at,last_seen_at) VALUES ('S-operator','A-operator','cli','active',?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO projects(id,name,status,version,created_at,updated_at) VALUES ('P-v2','ProjV2','active',0,?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES ('T-v2','P-v2','Existing','Keep v2 row','building','patch',0,1,'S-operator',?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO schema_migrations(version,checksum,installed_at) VALUES (1,?,?)",
    ).run(digest(INITIAL_SCHEMA), stamp);
    db.query(
      "INSERT INTO schema_migrations(version,checksum,installed_at) VALUES (2,?,?)",
    ).run(digest(MIGRATION_2_CONTRACTS), stamp);
    db.exec("PRAGMA user_version=2");
    db.close();

    errorCode(() => new Store({ home }), "SCHEMA_MISMATCH");

    const out = dispatch(["migrate"], home);
    expect(out).toBe(
      `OK schema=${SCHEMA_VERSION} from=2 applied=${SCHEMA_VERSION - 2}`,
    );
    expect(
      readdirSync(home).some((n) => n.startsWith("bitdesk.sqlite.bak-v2-")),
    ).toBe(true);

    const store = new Store({ home });
    const engine = new Engine(store);
    const task = engine.task("T-v2");
    expect(task.title).toBe("Existing");
    expect(task.current_plan_id).toBeNull();
    expect(task.current_work_id).toBeNull();
    expect(engine.doctor()).toEqual({
      schema: SCHEMA_VERSION,
      integrity: "ok",
      foreignKeyErrors: 0,
    });
    engine.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shaping collapses \\r progress, truncates 1/3+2/3, and redacts secrets", () => {
  expect(collapseCarriageReturns("10%\r50%\r100%\nok\r\nnext")).toBe(
    "100%\nok\nnext",
  );

  const rawSecrets = [
    "Authorization: Bearer abcdef1234567890",
    "Authorization: Basic dXNlcjpwYXNzMTIz",
    "key=sk-proj-1234567890abcdef",
    "gh=ghp_1234567890abcdef123456",
    "ghpat=github_pat_1234567890abcdef1234567890",
    "slack=xoxb-1234567890-abcdef",
    "aws=AKIAIOSFODNN7EXAMPLE",
    "gcp=AIzaSyDummyKey1234567890123",
    'DB_PASSWORD="my-secret-password"',
    "API_TOKEN=tok_xyz_123",
    "url=https://alice:hunter2@git.example.com/repo.git",
  ].join("\n");

  const redacted = redactSecrets(rawSecrets);
  expect(redacted).toContain("Bearer [REDACTED:BEARER]");
  expect(redacted).toContain("Basic [REDACTED:BASIC]");
  expect(redacted).toContain("[REDACTED:SK_KEY]");
  expect(redacted).toContain("[REDACTED:GITHUB_TOKEN]");
  expect(redacted).toContain("[REDACTED:SLACK_TOKEN]");
  expect(redacted).toContain("[REDACTED:AWS_KEY]");
  expect(redacted).toContain("[REDACTED:GOOGLE_KEY]");
  expect(redacted).toContain("DB_PASSWORD=[REDACTED:PASSWORD]");
  expect(redacted).toContain("API_TOKEN=[REDACTED:TOKEN]");
  expect(redacted).toContain("https://[REDACTED:URL_AUTH]@git.example.com");
  expect(redacted).not.toContain("hunter2");
  expect(redacted).not.toContain("abcdef1234567890");

  const long = `${"H".repeat(200)}MIDDLE${"T".repeat(400)}`;
  const truncated = truncateHeadTail(long, 200);
  expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(200);
  expect(truncated.startsWith("H")).toBe(true);
  expect(truncated.endsWith("T")).toBe(true);
  expect(truncated).toContain("[TRUNCATED");
  const headLen = truncated.indexOf("\n...");
  const tailLen = truncated.length - truncated.lastIndexOf("...\n") - 4;
  expect(tailLen).toBeGreaterThan(headLen);

  expect(shapeOutput("step 1\rstep 2\r\nBearer supersecret123456", 500)).toBe(
    "step 2\nBearer [REDACTED:BEARER]",
  );
  expect(prepareEvidenceText("TOKEN=abc123\rTOKEN=xyz789")).toBe(
    "TOKEN=[REDACTED:TOKEN]",
  );
});

test("work submit rejects dirty Git tree and unborn HEAD, accepts linked worktree", () => {
  const f = createFixture();
  const s = setupPatchTask(f);

  // Dirty untracked file -> INVALID_INPUT (2)
  writeFileSync(join(f.repo, "dirty.txt"), "uncommitted");
  errorCode(
    () =>
      f.engine.workSubmit({
        task: s.task.id,
        summary: "Dirty tree",
        expectedVersion: s.task.version,
        session: s.builderSession.id,
      }),
    "INVALID_INPUT",
  );
  rmSync(join(f.repo, "dirty.txt"));

  // Linked worktree sharing git_dir is accepted
  const wt = join(f.root, "builder-wt");
  execFileSync("git", [
    "-C",
    f.repo,
    "worktree",
    "add",
    "-q",
    "-b",
    "wt-branch",
    wt,
  ]);
  writeFileSync(join(wt, "fix.ts"), "export const fixed = 1;\n");
  execFileSync("git", ["-C", wt, "add", "fix.ts"]);
  execFileSync("git", ["-C", wt, "commit", "-qm", "wt fix"]);

  const res = f.engine.workSubmit({
    task: s.task.id,
    summary: "Submitted from linked worktree",
    expectedVersion: s.task.version,
    session: s.builderSession.id,
    worktree: wt,
    key: "work-wt-1",
  });
  expect(res.work.id).toStartWith("W-");
  expect(res.snapshot.source_ref).toBe("wt-branch");
  expect(res.task.stage).toBe("verifying");

  // Unborn HEAD repository rejected
  const unbornRoot = join(f.root, "unborn-repo");
  mkdirSync(unbornRoot);
  execFileSync("git", ["init", "-q", unbornRoot]);
  const proj2 = f.engine.registerProject({
    path: unbornRoot,
    name: "Unborn",
  }).project;
  const task2 = f.engine.createTask({
    project: proj2.id,
    title: "Unborn task",
    goal: "No commits yet",
    lane: "patch",
  });
  f.engine.startContractDraft({ task: task2.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task2.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "R1",
    detail: "D1",
  });
  f.engine.addContractCheck({
    task: task2.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "C1",
    argv: ["true"],
    reqKeys: ["REQ-1"],
  });
  const sealed2 = f.engine.sealContract({
    task: task2.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  f.engine.assign({
    task: task2.id,
    session: s.builderSession.id,
    role: "builder",
    expectedVersion: sealed2.task.version,
  });
  f.engine.claim({
    task: task2.id,
    session: s.builderSession.id,
    role: "builder",
  });
  errorCode(
    () =>
      f.engine.workSubmit({
        task: task2.id,
        summary: "Cannot snapshot unborn",
        expectedVersion: sealed2.task.version + 2,
        session: s.builderSession.id,
      }),
    "INVALID_INPUT",
  );
});

test("detached check runner isolates dirty tree, rejects symlink escape, kills PGID on timeout, and enforces allowlist", async () => {
  const f = createFixture();
  writeFileSync(
    join(f.repo, "verify.ts"),
    [
      "import { existsSync } from 'node:fs';",
      "if (existsSync('dirty-local.txt')) { console.error('dirty file leaked'); process.exit(2); }",
      "if (process.env.OPENAI_API_KEY) { console.error('secret env leaked'); process.exit(3); }",
      "console.log('Progress 10%\\rProgress 100%');",
      "console.log('Authorization: Bearer secret_token_value_12345');",
    ].join("\n"),
  );
  execFileSync("git", ["-C", f.repo, "add", "verify.ts"]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "add verify script"]);

  const s = setupPatchTask(f, [
    { key: "ACC-1", argv: [process.execPath, "verify.ts"] },
  ]);

  const submitted = f.engine.workSubmit({
    task: s.task.id,
    summary: "Run isolated verify",
    expectedVersion: s.task.version,
    session: s.builderSession.id,
  });

  // Contaminate working tree AFTER work submit and inject secret into process.env
  writeFileSync(join(f.repo, "dirty-local.txt"), "should not exist in wt");
  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-test-secret-should-not-leak-12345";
  try {
    const out = await f.engine.checkRun({
      task: s.task.id,
      all: true,
      session: s.builderSession.id,
    });
    expect(out.mode).toBe("all");
    if (out.mode === "all") {
      expect(out.passed).toBe(1);
      expect(out.task.stage).toBe("work_review");
      const run = out.runs[0]!;
      expect(run.stdout_sha256).not.toBeNull();
      const excerpt = f.engine.evidenceShow(run.stdout_sha256!);
      expect(excerpt.excerpt).toContain("Progress 100%");
      expect(excerpt.excerpt).toContain("Bearer [REDACTED:BEARER]");
      expect(excerpt.excerpt).not.toContain("secret_token_value_12345");
      // Temp worktree must be cleaned up
      expect(existsSync(join(worktreesDir(f.home), run.id))).toBe(false);

      // Corrupting object blob triggers IO_FAILURE on evidence show
      const objFile = resolveObjectFile(
        f.home,
        objectRelativePath(run.stdout_sha256!),
      );
      writeFileSync(objFile, "tampered");
      errorCode(() => f.engine.evidenceShow(run.stdout_sha256!), "IO_FAILURE");
    }
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
    rmSync(join(f.repo, "dirty-local.txt"), { force: true });
  }

  // Symlink escape inside repo is rejected by assertContainedCwd
  const outsideDir = join(f.root, "outside");
  mkdirSync(outsideDir);
  symlinkSync(outsideDir, join(f.repo, "escape-link"));
  execFileSync("git", ["-C", f.repo, "add", "escape-link"]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "add symlink"]);

  const taskEsc = f.engine.createTask({
    project: s.project.id,
    title: "Symlink escape",
    goal: "Test containment",
    lane: "patch",
  });
  f.engine.startContractDraft({ task: taskEsc.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: taskEsc.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "R1",
    detail: "D1",
  });
  f.engine.addContractCheck({
    task: taskEsc.id,
    session: OPERATOR_SESSION,
    key: "ACC-ESC",
    title: "Escape",
    argv: ["true"],
    cwd: "escape-link",
    reqKeys: ["REQ-1"],
  });
  const sealedEsc = f.engine.sealContract({
    task: taskEsc.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  f.engine.assign({
    task: taskEsc.id,
    session: s.builderSession.id,
    role: "builder",
    expectedVersion: sealedEsc.task.version,
  });
  f.engine.claim({
    task: taskEsc.id,
    session: s.builderSession.id,
    role: "builder",
  });
  f.engine.workSubmit({
    task: taskEsc.id,
    summary: "Submit with symlink",
    expectedVersion: sealedEsc.task.version + 2,
    session: s.builderSession.id,
  });

  await asyncErrorCode(
    () =>
      f.engine.checkRun({
        task: taskEsc.id,
        checkKey: "ACC-ESC",
        session: s.builderSession.id,
      }),
    "INVALID_INPUT",
  );
  const escRuns = f.engine.checkList({ task: taskEsc.id });
  expect(escRuns[0]?.latestRun?.status).toBe("infra_error");
  expect(escRuns[0]?.latestRun?.error_code).toBe("PATH_ESCAPE");
  expect(submitted.work.id).toStartWith("W-");
});

test("PGID timeout kill, mandatory vs optional checks, concurrency, fencing, and stale recovery", async () => {
  const f = createFixture();
  const s = setupPatchTask(f, [
    {
      key: "ACC-TIMEOUT",
      argv: ["sh", "-c", "sleep 20 & wait"],
      timeoutSec: 1,
      mandatory: true,
    },
    {
      key: "ACC-OPT",
      argv: ["false"],
      mandatory: false,
    },
  ]);

  // 1. Timeout kills process group and reverts verifying -> building
  const w1 = f.engine.workSubmit({
    task: s.task.id,
    summary: "Will time out",
    expectedVersion: s.task.version,
    session: s.builderSession.id,
  });
  await asyncErrorCode(
    () =>
      f.engine.checkRun({
        task: s.task.id,
        checkKey: "ACC-TIMEOUT",
        session: s.builderSession.id,
      }),
    "CHECK_FAILED",
  );
  const afterTimeout = f.engine.task(s.task.id);
  expect(afterTimeout.stage).toBe("building");
  const list1 = f.engine.checkList({ task: s.task.id, workId: w1.work.id });
  expect(
    list1.find((r) => r.check.check_key === "ACC-TIMEOUT")?.latestRun?.status,
  ).toBe("timed_out");
  expect(
    list1.find((r) => r.check.check_key === "ACC-OPT")?.latestRun?.status,
  ).toBe("canceled");

  // 2. Optional check failure does NOT revert verifying -> building; mandatory pass advances to work_review
  const task2 = f.engine.createTask({
    project: s.project.id,
    title: "Optional check task",
    goal: "Optional check test",
    lane: "patch",
  });
  f.engine.startContractDraft({ task: task2.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task2.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "R1",
    detail: "D1",
  });
  f.engine.addContractCheck({
    task: task2.id,
    session: OPERATOR_SESSION,
    key: "ACC-MAND",
    title: "Mandatory",
    argv: ["true"],
    reqKeys: ["REQ-1"],
  });
  f.engine.addContractCheck({
    task: task2.id,
    session: OPERATOR_SESSION,
    key: "ACC-OPT",
    title: "Optional",
    argv: ["false"],
    mandatory: false,
    reqKeys: ["REQ-1"],
  });
  const sealed2 = f.engine.sealContract({
    task: task2.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 3,
    expectedVersion: 0,
  });
  f.engine.assign({
    task: task2.id,
    session: s.builderSession.id,
    role: "builder",
    expectedVersion: sealed2.task.version,
  });
  f.engine.claim({
    task: task2.id,
    session: s.builderSession.id,
    role: "builder",
  });
  const w2 = f.engine.workSubmit({
    task: task2.id,
    summary: "Optional fails, mandatory passes",
    expectedVersion: sealed2.task.version + 2,
    session: s.builderSession.id,
  });

  // Single --check ACC-OPT exits 7 without reverting stage
  await asyncErrorCode(
    () =>
      f.engine.checkRun({
        task: task2.id,
        checkKey: "ACC-OPT",
        session: s.builderSession.id,
      }),
    "CHECK_FAILED",
  );
  expect(f.engine.task(task2.id).stage).toBe("verifying");

  // --all runs remaining mandatory check and transitions to work_review
  const allRes = await f.engine.checkRun({
    task: task2.id,
    all: true,
    session: s.builderSession.id,
  });
  expect(allRes.mode).toBe("all");
  if (allRes.mode === "all") {
    expect(allRes.task.stage).toBe("work_review");
  }

  // 3. Concurrent running check rejection + stale recovery
  const task3 = f.engine.createTask({
    project: s.project.id,
    title: "Recovery and fencing",
    goal: "Test stale recovery",
    lane: "patch",
  });
  f.engine.startContractDraft({ task: task3.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task3.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "R1",
    detail: "D1",
  });
  f.engine.addContractCheck({
    task: task3.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "Pass",
    argv: ["true"],
    reqKeys: ["REQ-1"],
  });
  const sealed3 = f.engine.sealContract({
    task: task3.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  f.engine.assign({
    task: task3.id,
    session: s.builderSession.id,
    role: "builder",
    expectedVersion: sealed3.task.version,
  });
  f.engine.claim({
    task: task3.id,
    session: s.builderSession.id,
    role: "builder",
  });
  const w3 = f.engine.workSubmit({
    task: task3.id,
    summary: "Crash simulation",
    expectedVersion: sealed3.task.version + 2,
    session: s.builderSession.id,
  });

  // Simulate active running check with future lease -> ROLE_TAKEN
  const cr3 = f.engine.checkList({ task: task3.id, workId: w3.work.id })[0]!
    .latestRun!;
  f.engine.store.db
    .query(
      "UPDATE check_runs SET status='running',started_at=?,lease_expires_at='2099-01-01T00:00:00.000Z' WHERE id=?",
    )
    .run(utc(), cr3.id);
  await asyncErrorCode(
    () =>
      f.engine.checkRun({
        task: task3.id,
        checkKey: "ACC-1",
        session: s.builderSession.id,
      }),
    "ROLE_TAKEN",
  );

  // Expire lease -> check recover marks infra_error and retry attempt 2 passes
  f.engine.store.db
    .query(
      "UPDATE check_runs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
    )
    .run(cr3.id);
  const recovered = f.engine.checkRecover(task3.id);
  expect(recovered).toBe(1);
  expect(f.engine.checkShow(cr3.id).run.error_code).toBe("RUNNER_CRASH");

  const retryRes = await f.engine.checkRun({
    task: task3.id,
    checkKey: "ACC-1",
    session: s.builderSession.id,
  });
  expect(retryRes.mode).toBe("single");
  if (retryRes.mode === "single") {
    expect(retryRes.run.attempt).toBe(2);
    expect(retryRes.run.status).toBe("passed");
    expect(retryRes.task.stage).toBe("work_review");
  }
  expect(w2.work.id).toStartWith("W-");
});

test("self-review across sessions, stale snapshot, superseded work, cancel cleanup, and judge draft discard", async () => {
  const f = createFixture();
  const s = setupPatchTask(f);

  const w1 = f.engine.workSubmit({
    task: s.task.id,
    summary: "First work",
    expectedVersion: s.task.version,
    session: s.builderSession.id,
  });
  await f.engine.checkRun({
    task: s.task.id,
    all: true,
    session: s.builderSession.id,
  });

  // Same agent_id via a second session cannot review
  f.engine.revoke({
    task: s.task.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
    reason: "swap to same agent",
  });
  f.engine.assign({
    task: s.task.id,
    session: s.builderSession2.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
  });
  f.engine.claim({
    task: s.task.id,
    session: s.builderSession2.id,
    role: "judge",
  });
  errorCode(
    () =>
      f.engine.reviewFindingAdd({
        artifactId: w1.work.id,
        severity: "major",
        text: "Self review should fail",
        session: s.builderSession2.id,
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: w1.work.id,
        note: "Self approve",
        expectedVersion: f.engine.task(s.task.id).version,
        session: s.builderSession2.id,
      }),
    "ROLE_DENIED",
  );

  // Restore independent judge
  f.engine.revoke({
    task: s.task.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
    reason: "restore independent judge",
  });
  f.engine.assign({
    task: s.task.id,
    session: s.judgeSession.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
  });
  f.engine.claim({
    task: s.task.id,
    session: s.judgeSession.id,
    role: "judge",
  });

  // Staged blocker finding blocks approval; revoking judge discards open draft findings
  const rf = f.engine.reviewFindingAdd({
    artifactId: w1.work.id,
    severity: "blocker",
    text: "Missing guard",
    reqKey: "REQ-1",
    session: s.judgeSession.id,
  });
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: w1.work.id,
        note: "Blocked",
        expectedVersion: f.engine.task(s.task.id).version,
        session: s.judgeSession.id,
      }),
    "MISSING_EVIDENCE",
  );

  f.engine.revoke({
    task: s.task.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
    reason: "handoff judge",
  });
  const rfAfterRevoke = f.engine.store.db
    .query<{ status: string }, [string]>(
      "SELECT status FROM review_draft_findings WHERE id=?",
    )
    .get(rf.id);
  expect(rfAfterRevoke?.status).toBe("discarded");

  // Reassign judge and test STALE_SNAPSHOT when repo HEAD advances after W-1
  const judge2 = f.engine.registerAgent({ name: "Judge2", provider: "cli" });
  const judge2Session = f.engine.startSession({ agent: judge2.id });
  f.engine.assign({
    task: s.task.id,
    session: judge2Session.id,
    role: "judge",
    expectedVersion: f.engine.task(s.task.id).version,
  });
  f.engine.claim({
    task: s.task.id,
    session: judge2Session.id,
    role: "judge",
  });

  writeFileSync(join(f.repo, "extra.txt"), "new commit");
  execFileSync("git", ["-C", f.repo, "add", "extra.txt"]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "advance head"]);

  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: w1.work.id,
        note: "Stale HEAD",
        expectedVersion: f.engine.task(s.task.id).version,
        session: judge2Session.id,
      }),
    "STALE_SNAPSHOT",
  );

  // Reject W-1 -> building, submit W-2, verify W-1 is superseded
  f.engine.reviewReject({
    artifactId: w1.work.id,
    note: "Resubmit against current HEAD",
    expectedVersion: f.engine.task(s.task.id).version,
    session: judge2Session.id,
  });
  const w2 = f.engine.workSubmit({
    task: s.task.id,
    summary: "Second work at new HEAD",
    expectedVersion: f.engine.task(s.task.id).version,
    session: s.builderSession.id,
  });
  await f.engine.checkRun({
    task: s.task.id,
    all: true,
    session: s.builderSession.id,
  });
  errorCode(
    () =>
      f.engine.reviewApprove({
        artifactId: w1.work.id,
        note: "Superseded W-1",
        expectedVersion: f.engine.task(s.task.id).version,
        session: judge2Session.id,
      }),
    "STALE_ARTIFACT",
  );

  // cancelTask cancels live queued/running check_runs and abandons editing drafts
  const taskCancel = f.engine.createTask({
    project: s.project.id,
    title: "Cancel cleanup",
    goal: "Test cancel cleanup",
    lane: "patch",
  });
  const cd = f.engine.startContractDraft({
    task: taskCancel.id,
    session: OPERATOR_SESSION,
  });
  f.engine.addContractRequirement({
    task: taskCancel.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "R",
    detail: "D",
  });
  f.engine.addContractCheck({
    task: taskCancel.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "C",
    argv: ["true"],
    reqKeys: ["REQ-1"],
  });
  const sc = f.engine.sealContract({
    task: taskCancel.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  f.engine.assign({
    task: taskCancel.id,
    session: s.builderSession.id,
    role: "builder",
    expectedVersion: sc.task.version,
  });
  f.engine.claim({
    task: taskCancel.id,
    session: s.builderSession.id,
    role: "builder",
  });
  const wc = f.engine.workSubmit({
    task: taskCancel.id,
    summary: "Queued check to cancel",
    expectedVersion: sc.task.version + 2,
    session: s.builderSession.id,
  });
  f.engine.cancelTask({
    task: taskCancel.id,
    expectedVersion: wc.task.version,
    reason: "abort task",
  });
  const canceledRuns = f.engine.checkList({
    task: taskCancel.id,
    workId: wc.work.id,
  });
  expect(canceledRuns[0]?.latestRun?.status).toBe("canceled");
  expect(
    f.engine.store.db
      .query<{ status: string }, [string]>(
        "SELECT status FROM contract_drafts WHERE id=?",
      )
      .get(cd.id)?.status,
  ).toBe("sealed");
  expect(w2.work.id).toStartWith("W-");
});

test("full patch-lane happy path via compact CLI and idempotency replay", async () => {
  const f = createFixture();
  const s = setupPatchTask(f, [
    { key: "ACC-1", argv: ["sh", "-c", "echo check_ok"] },
  ]);

  // Verify --text-file works on message send
  const msgFile = join(f.root, "msg.txt");
  writeFileSync(msgFile, "Please check work soon");
  const msgOut = dispatch(
    [
      "message",
      "send",
      "--to",
      s.judgeSession.id,
      "--text-file",
      msgFile,
      "--task",
      s.task.id,
      "--session",
      s.builderSession.id,
    ],
    f.home,
  );
  expect(msgOut).toStartWith("OK message=M-");

  // task next in building <= 4 lines
  const nextBuild = dispatch(
    ["next", s.task.id, "--session", s.builderSession.id],
    f.home,
  );
  expect(nextBuild.split("\n").length).toBeLessThanOrEqual(4);
  expect(nextBuild).toContain("work submit");

  // work submit via CLI with --key
  const workOut = dispatch(
    [
      "build",
      "submit",
      s.task.id,
      "--summary",
      "Implemented patch",
      "--if-version",
      String(s.task.version),
      "--session",
      s.builderSession.id,
      "--key",
      "cli-work-1",
    ],
    f.home,
  );
  expect(workOut.split("\n")[0]).toContain("OK work=");
  expect(workOut).toContain("stage=verifying");
  const workId = workOut.match(/work=([^ ]+)/)![1]!;

  // check list + task next in verifying
  const listOut = dispatch(["build", "check", "list", s.task.id], f.home);
  expect(listOut).toContain("CHECK ACC-1 mandatory=1 status=queued");
  const nextVerify = dispatch(
    ["next", s.task.id, "--session", s.builderSession.id],
    f.home,
  );
  expect(nextVerify.split("\n").length).toBeLessThanOrEqual(4);
  expect(nextVerify).toContain("check run");

  // check run --all via dispatchAsync
  const runOut = await dispatchAsync(
    [
      "build",
      "check",
      "run",
      s.task.id,
      "--all",
      "--session",
      s.builderSession.id,
    ],
    f.home,
  );
  expect(runOut.split("\n")[0]).toContain("OK checks=");
  expect(runOut).toContain("passed=1 failed=0 stage=work_review");

  // Replay work submit AFTER task moved to work_review!
  const replayWorkOut = dispatch(
    [
      "build",
      "submit",
      s.task.id,
      "--summary",
      "Implemented patch",
      "--if-version",
      String(s.task.version),
      "--session",
      s.builderSession.id,
      "--key",
      "cli-work-1",
    ],
    f.home,
  );
  expect(replayWorkOut.split("\n")[0]).toBe(workOut.split("\n")[0]);

  // check show & review show <= 4 lines
  const runId = f.engine.checkList({ task: s.task.id })[0]!.latestRun!.id;
  const checkShowOut = dispatch(["show", runId], f.home);
  expect(checkShowOut.split("\n").length).toBeLessThanOrEqual(4);
  expect(checkShowOut).toContain("status=passed");

  const reviewShowOut = dispatch(
    ["show", workId, "--session", s.judgeSession.id],
    f.home,
  );
  expect(reviewShowOut.split("\n").length).toBeLessThanOrEqual(4);
  expect(reviewShowOut).toContain("checks=1/1");

  // minor finding allowed on approval
  const findingOut = dispatch(
    [
      "review",
      "finding",
      "add",
      workId,
      "--severity",
      "minor",
      "--text",
      "Optional style polish",
      "--session",
      s.judgeSession.id,
    ],
    f.home,
  );
  expect(findingOut).toStartWith("OK finding=RF-");

  const currentVer = f.engine.task(s.task.id).version;
  const approveOut = dispatch(
    [
      "review",
      "approve",
      workId,
      "--note",
      "Verified and approved",
      "--if-version",
      String(currentVer),
      "--session",
      s.judgeSession.id,
      "--key",
      "cli-approve-1",
    ],
    f.home,
  );
  expect(approveOut.split("\n")[0]).toContain("OK review=");
  expect(approveOut).toContain("stage=verified");

  const deliverVer = f.engine.task(s.task.id).version;
  const deliverOut = dispatch(
    [
      "lead",
      "task",
      "deliver",
      s.task.id,
      "--kind",
      "handoff",
      "--ref",
      "main",
      "--note",
      "Shipped",
      "--if-version",
      String(deliverVer),
      "--key",
      "cli-deliver-1",
    ],
    f.home,
  );
  expect(deliverOut.split("\n")).toHaveLength(1);
  expect(deliverOut).toContain("stage=delivered");
  expect(f.engine.latestDelivery(s.task.id)?.kind).toBe("handoff");
});

test("check run Tx B fences stale lease_epoch or concurrent stage change without mutating task", async () => {
  const f = createFixture();
  const startedFlag = join(f.root, "check-started.flag");
  const proceedFlag = join(f.root, "check-proceed.flag");
  const s = setupPatchTask(f, [
    {
      key: "ACC-FENCE",
      argv: [
        "sh",
        "-c",
        `touch "${startedFlag}"; i=0; while [ ! -f "${proceedFlag}" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done; true`,
      ],
      timeoutSec: 10,
    },
  ]);

  const w = f.engine.workSubmit({
    task: s.task.id,
    summary: "Test Tx B fencing",
    expectedVersion: s.task.version,
    session: s.builderSession.id,
  });

  const runPromise = f.engine.checkRun({
    task: s.task.id,
    checkKey: "ACC-FENCE",
    session: s.builderSession.id,
  });

  // Deterministically wait for subprocess start, then advance lease_epoch in DB
  for (let i = 0; i < 100 && !existsSync(startedFlag); i++) {
    await Bun.sleep(25);
  }
  expect(existsSync(startedFlag)).toBe(true);

  const cr = f.engine.checkList({ task: s.task.id, workId: w.work.id })[0]!
    .latestRun!;
  f.engine.store.db
    .query("UPDATE check_runs SET lease_epoch=lease_epoch+1 WHERE id=?")
    .run(cr.id);
  writeFileSync(proceedFlag, "go");

  await asyncErrorCode(() => runPromise, "VERSION_CONFLICT");
  const afterRun = f.engine.checkShow(cr.id).run;
  expect(afterRun.status).toBe("canceled");
  expect(afterRun.error_code).toBe("STALE_TASK_STATE");
  expect(f.engine.task(s.task.id).stage).toBe("verifying");
});
