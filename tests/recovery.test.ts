import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recoverStaleCheckRuns,
  runAllChecks,
  runSingleCheck,
} from "../src/checks.ts";
import { dispatch, dispatchAsync } from "../src/cli.ts";
import {
  OPERATOR_SESSION,
  Store,
  backupsDir,
  makeId,
  worktreesDir,
} from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { BitDeskError, type ErrorCode } from "../src/errors.ts";
import { SCHEMA_VERSION } from "../src/migrations.ts";
import {
  readObjectExcerpt,
  resolveObjectFile,
  sha256Bytes,
} from "../src/objects.ts";
import { workSubmit } from "../src/patch_workflow.ts";
import {
  backupStore,
  doctorDetailed,
  restoreStore,
  type BackupManifest,
} from "../src/recovery.ts";
import { shapeOutput } from "../src/shaping.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-recovery-"));
  const home = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Recovery Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "recovery@example.invalid",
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
      chmodSync(f.home, 0o700);
    } catch {
      // Ignore cleanup chmod error.
    }
    try {
      f.engine.close();
    } catch {
      // Already closed.
    }
    rmSync(f.root, { recursive: true, force: true });
  }
});

function expectBitDeskError(
  fn: () => unknown,
  code: ErrorCode,
  exitCode?: number,
): BitDeskError {
  try {
    fn();
    throw new Error(`Expected ${code}, but operation succeeded`);
  } catch (error) {
    if (!(error instanceof BitDeskError)) throw error;
    expect(error.code).toBe(code);
    if (exitCode !== undefined) {
      expect(error.exitCode).toBe(exitCode);
    }
    return error;
  }
}

async function setupVerifiedWork(
  f: Fixture,
  argv: string[] = [
    process.execPath,
    "-e",
    "console.log('check-ok-output'); console.error('check-ok-err');",
  ],
) {
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Recovery Project",
  }).project;
  const builder = f.engine.registerAgent({
    name: "Builder",
    provider: "opencode",
  });
  const builderSession = f.engine.startSession({ agent: builder.id });
  const task = f.engine.createTask({
    project: project.id,
    title: "Recovery verification task",
    goal: "Verify backup, restore, doctor, crash recovery, and shaping",
    lane: "patch",
  });

  f.engine.startContractDraft({ task: task.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "Run check",
    detail: "Run verification check",
  });
  f.engine.addContractCheck({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "Acceptance check",
    argv,
    reqKeys: ["REQ-1"],
  });
  const sealed = f.engine.sealContract({
    task: task.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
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

  writeFileSync(join(f.repo, "app.ts"), "export const v = 2;\n");
  execFileSync("git", ["-C", f.repo, "add", "."]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "v2"]);

  const submitted = workSubmit(f.engine.store, {
    task: task.id,
    summary: "Submit v2",
    expectedVersion: sealed.task.version + 2,
    session: builderSession.id,
  });
  const checked = await runAllChecks(f.engine.store, {
    taskId: task.id,
    sessionId: builderSession.id,
  });
  return {
    project,
    builderSession,
    task: checked.task,
    work: submitted.work,
    runs: checked.runs,
  };
}

test("backupStore and restoreStore recover DB, machine-id, and objects cleanly", async () => {
  const f = createFixture();
  const { task, runs } = await setupVerifiedWork(f);
  const run = runs[0]!;
  expect(run.stdout_sha256).not.toBeNull();
  expect(run.stderr_sha256).not.toBeNull();

  const origMachineId = f.engine.store.machineId();
  const backup = backupStore(f.engine.store);
  expect(backup.dir.startsWith(backupsDir(f.home))).toBe(true);
  expect(backup.schema).toBe(SCHEMA_VERSION);
  expect(backup.machineId).toBe(origMachineId);
  expect(backup.objectCount).toBe(2);
  expect(statSync(backup.dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(backup.dir, "bitdesk.sqlite")).mode & 0o777).toBe(0o600);
  expect(statSync(join(backup.dir, "manifest.json")).mode & 0o777).toBe(0o600);
  expect(statSync(join(backup.dir, "machine-id")).mode & 0o777).toBe(0o600);

  const freshHome = join(f.root, "restored-home");
  const restored = restoreStore(freshHome, backup.dir, false);
  expect(restored.home).toBe(freshHome);
  expect(restored.schema).toBe(SCHEMA_VERSION);
  expect(restored.objectCount).toBe(2);
  expect(restored.machineId).toBe(origMachineId);

  const restoredStore = new Store({ home: freshHome });
  try {
    expect(restoredStore.machineId()).toBe(origMachineId);
    const restoredEngine = new Engine(restoredStore);
    expect(restoredEngine.task(task.id).stage).toBe("work_review");
    const excerpt = readObjectExcerpt(restoredStore, run.stdout_sha256!);
    expect(excerpt.excerpt).toContain("check-ok-output");

    const diag = doctorDetailed(restoredStore);
    expect(diag).toEqual({
      schema: SCHEMA_VERSION,
      integrity: "ok",
      foreignKeyErrors: 0,
      objectsTotal: 2,
      objectsValid: 2,
      objectsMissingOrCorrupt: 0,
      reposTotal: 1,
      reposValid: 1,
      reposInvalid: 0,
      permsOk: true,
      permIssues: [],
      staleRuns: 0,
    });
  } finally {
    restoredStore.close();
  }
});

test("backupStore refuses non-empty outDir and restoreStore enforces force + cleans WAL/SHM", async () => {
  const f = createFixture();
  await setupVerifiedWork(f);

  const nonEmptyDir = join(f.root, "non-empty-backup");
  mkdirSync(nonEmptyDir);
  writeFileSync(join(nonEmptyDir, "keep.txt"), "important");
  expectBitDeskError(
    () => backupStore(f.engine.store, nonEmptyDir),
    "ALREADY_EXISTS",
    4,
  );
  expect(readFileSync(join(nonEmptyDir, "keep.txt"), "utf8")).toBe("important");

  const backupDir = join(f.root, "explicit-backup");
  backupStore(f.engine.store, backupDir);

  const targetHome = join(f.root, "existing-home");
  const targetStore = new Store({ home: targetHome, initialize: true });
  targetStore.close();

  expectBitDeskError(
    () => restoreStore(targetHome, backupDir, false),
    "ALREADY_EXISTS",
    4,
  );

  // Create stale WAL/SHM sidecars that must be removed on forced restore.
  writeFileSync(join(targetHome, "bitdesk.sqlite-wal"), "stale-wal-bytes");
  writeFileSync(join(targetHome, "bitdesk.sqlite-shm"), "stale-shm-bytes");

  const forced = restoreStore(targetHome, backupDir, true);
  expect(forced.objectCount).toBe(2);
  expect(existsSync(join(targetHome, "bitdesk.sqlite-wal"))).toBe(false);
  expect(existsSync(join(targetHome, "bitdesk.sqlite-shm"))).toBe(false);

  const reopened = new Store({ home: targetHome });
  try {
    expect(reopened.integrity().integrity).toBe("ok");
  } finally {
    reopened.close();
  }
});

test("tampered or missing objects and tampered DB are detected on backup and restore", async () => {
  const f = createFixture();
  const { runs } = await setupVerifiedWork(f);
  const stdoutSha = runs[0]!.stdout_sha256!;

  // Good backup first for restore tamper tests.
  const goodBackup = join(f.root, "good-backup");
  backupStore(f.engine.store, goodBackup);

  const targetHome = join(f.root, "protected-home");
  const initialStore = new Store({ home: targetHome, initialize: true });
  const initialInstallId = new Engine(initialStore).installation();
  initialStore.close();

  // 1. Corrupt object in backup -> restore must fail IO_FAILURE without modifying targetHome.
  const manifest = JSON.parse(
    readFileSync(join(goodBackup, "manifest.json"), "utf8"),
  ) as BackupManifest;
  const objMeta = manifest.objects.find((o) => o.sha256 === stdoutSha)!;
  const backupObjPath = resolveObjectFile(
    goodBackup,
    objMeta.logical_relative_path,
  );
  const origBackupObj = readFileSync(backupObjPath);
  writeFileSync(backupObjPath, "tampered-object-data");
  expectBitDeskError(
    () => restoreStore(targetHome, goodBackup, true),
    "IO_FAILURE",
    8,
  );
  writeFileSync(backupObjPath, origBackupObj);

  // 2. Missing object in backup -> restore must fail IO_FAILURE.
  rmSync(backupObjPath);
  expectBitDeskError(
    () => restoreStore(targetHome, goodBackup, true),
    "IO_FAILURE",
    8,
  );
  writeFileSync(backupObjPath, origBackupObj);

  // 3. Tampered DB in backup (sha256 mismatch) -> restore fails IO_FAILURE before touching targetHome.
  const backupDbPath = join(goodBackup, "bitdesk.sqlite");
  const origDbBytes = readFileSync(backupDbPath);
  writeFileSync(backupDbPath, Buffer.from("not-a-valid-sqlite-file"));
  expectBitDeskError(
    () => restoreStore(targetHome, goodBackup, true),
    "IO_FAILURE",
    8,
  );

  // 4. Tampered DB even if manifest db_sha256 is rewritten -> fails SCHEMA_MISMATCH.
  const tamperedDb = new Database(backupDbPath);
  tamperedDb.close();
  // Write a valid sqlite db with wrong schema version and matching manifest hash.
  rmSync(backupDbPath);
  const wrongDb = new Database(backupDbPath);
  wrongDb.exec("PRAGMA user_version=99; CREATE TABLE dummy(x INTEGER);");
  wrongDb.close();
  const wrongHash = sha256Bytes(readFileSync(backupDbPath));
  const badManifest = { ...manifest, db_sha256: wrongHash };
  writeFileSync(
    join(goodBackup, "manifest.json"),
    JSON.stringify(badManifest, null, 2),
  );
  expectBitDeskError(
    () => restoreStore(targetHome, goodBackup, true),
    "SCHEMA_MISMATCH",
    9,
  );
  // Restore original backup bytes and verify targetHome remained intact through all failed restores.
  writeFileSync(backupDbPath, origDbBytes);
  writeFileSync(
    join(goodBackup, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  const checkTarget = new Store({ home: targetHome });
  try {
    expect(new Engine(checkTarget).installation()).toBe(initialInstallId);
  } finally {
    checkTarget.close();
  }

  // 5. Missing/tampered object in live store -> backupStore fails IO_FAILURE and cleans up partial outDir.
  const liveObjPath = resolveObjectFile(f.home, objMeta.logical_relative_path);
  writeFileSync(liveObjPath, "corrupt-live-object");
  const failedBackupOut = join(f.root, "partial-backup");
  expectBitDeskError(
    () => backupStore(f.engine.store, failedBackupOut),
    "IO_FAILURE",
    8,
  );
  expect(existsSync(failedBackupOut)).toBe(false);

  rmSync(liveObjPath);
  expectBitDeskError(
    () => backupStore(f.engine.store, failedBackupOut),
    "IO_FAILURE",
    8,
  );
  expect(existsSync(failedBackupOut)).toBe(false);
});

test("doctorDetailed detects missing/corrupt objects, moved repos, permission issues, and stale runs", async () => {
  const f = createFixture();
  const { task, runs } = await setupVerifiedWork(f);
  const stdoutSha = runs[0]!.stdout_sha256!;
  const objRow = f.engine.store.db
    .query<{ logical_relative_path: string }, [string]>(
      "SELECT logical_relative_path FROM objects WHERE sha256=?",
    )
    .get(stdoutSha)!;
  const liveObjPath = resolveObjectFile(f.home, objRow.logical_relative_path);

  // Clean state first.
  const clean = doctorDetailed(f.engine.store);
  expect(clean.schema).toBe(SCHEMA_VERSION);
  expect(clean.integrity).toBe("ok");
  expect(clean.foreignKeyErrors).toBe(0);
  expect(clean.objectsTotal).toBe(2);
  expect(clean.objectsValid).toBe(2);
  expect(clean.objectsMissingOrCorrupt).toBe(0);
  expect(clean.reposTotal).toBe(1);
  expect(clean.reposValid).toBe(1);
  expect(clean.reposInvalid).toBe(0);
  expect(clean.permsOk).toBe(true);
  expect(clean.permIssues).toEqual([]);
  expect(clean.staleRuns).toBe(0);

  // 1. Corrupt object blob -> objectsMissingOrCorrupt = 1.
  const origObj = readFileSync(liveObjPath);
  writeFileSync(liveObjPath, "tampered");
  expect(doctorDetailed(f.engine.store).objectsMissingOrCorrupt).toBe(1);
  rmSync(liveObjPath);
  expect(doctorDetailed(f.engine.store).objectsMissingOrCorrupt).toBe(1);
  writeFileSync(liveObjPath, origObj);

  // 2. Moved repo binding -> reposInvalid = 1.
  const movedRepo = join(f.root, "repo-moved");
  execFileSync("mv", [f.repo, movedRepo]);
  expect(doctorDetailed(f.engine.store).reposInvalid).toBe(1);
  execFileSync("mv", [movedRepo, f.repo]);
  expect(doctorDetailed(f.engine.store).reposValid).toBe(1);

  // 3. Permission issues -> permsOk = false.
  chmodSync(f.home, 0o755);
  chmodSync(f.engine.store.file, 0o644);
  chmodSync(join(f.home, "machine-id"), 0o644);
  const permDiag = doctorDetailed(f.engine.store);
  expect(permDiag.permsOk).toBe(false);
  expect(permDiag.permIssues.length).toBe(3);
  chmodSync(f.home, 0o700);
  chmodSync(f.engine.store.file, 0o600);
  chmodSync(join(f.home, "machine-id"), 0o600);

  // 4. Stale running check run -> staleRuns = 1.
  const checkRow = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM acceptance_checks WHERE contract_id=?",
    )
    .get(task.current_contract_id!)!;
  const snapRow = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT snapshot_id AS id FROM artifacts WHERE id=?",
    )
    .get(task.current_work_id!)!;
  const staleId = makeId("CR");
  const past = new Date(Date.now() - 60_000).toISOString();
  f.engine.store.db
    .query(
      "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,lease_epoch,lease_expires_at,command_sha256,environment_sha256,created_at,started_at) VALUES (?,?,?,?,?,?,?,'running',2,2,?,?,?,?,?)",
    )
    .run(
      staleId,
      task.id,
      task.current_work_id,
      checkRow.id,
      task.current_contract_id,
      snapRow.id,
      OPERATOR_SESSION,
      past,
      "0".repeat(64),
      "0".repeat(64),
      past,
      past,
    );
  expect(doctorDetailed(f.engine.store).staleRuns).toBe(1);
});

test("crash recovery marks stale running checks as RUNNER_CRASH and retry attempt=2 passes", async () => {
  const f = createFixture();
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Crash Recovery Project",
  }).project;
  const builder = f.engine.registerAgent({
    name: "Builder",
    provider: "opencode",
  });
  const builderSession = f.engine.startSession({ agent: builder.id });
  const task = f.engine.createTask({
    project: project.id,
    title: "Crash recovery",
    goal: "Recover stale check run and retry",
    lane: "patch",
  });

  f.engine.startContractDraft({ task: task.id, session: OPERATOR_SESSION });
  f.engine.addContractRequirement({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "REQ-1",
    title: "Run check",
    detail: "Verify crash recovery",
  });
  f.engine.addContractCheck({
    task: task.id,
    session: OPERATOR_SESSION,
    key: "ACC-1",
    title: "Check pass",
    argv: [process.execPath, "-e", "console.log('retry-passed')"],
    reqKeys: ["REQ-1"],
  });
  const sealed = f.engine.sealContract({
    task: task.id,
    session: OPERATOR_SESSION,
    expectedDraftVersion: 2,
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

  const submitted = workSubmit(f.engine.store, {
    task: task.id,
    summary: "Submit work for crash test",
    expectedVersion: sealed.task.version + 2,
    session: builderSession.id,
  });

  // Simulate a crashed runner holding an expired running lease and an orphan worktree.
  const queuedRun = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM check_runs WHERE work_artifact_id=? AND attempt=1",
    )
    .get(submitted.work.id)!;
  const expired = new Date(Date.now() - 120_000).toISOString();
  f.engine.store.db
    .query(
      "UPDATE check_runs SET status='running',started_at=?,lease_expires_at=? WHERE id=?",
    )
    .run(expired, expired, queuedRun.id);

  const orphanWt = join(worktreesDir(f.home), queuedRun.id);
  mkdirSync(orphanWt, { recursive: true });

  const recoveredCount = recoverStaleCheckRuns(f.engine.store, task.id);
  expect(recoveredCount).toBe(1);
  expect(existsSync(orphanWt)).toBe(false);

  const recoveredRow = f.engine.store.db
    .query<{ status: string; error_code: string | null }, [string]>(
      "SELECT status, error_code FROM check_runs WHERE id=?",
    )
    .get(queuedRun.id)!;
  expect(recoveredRow.status).toBe("infra_error");
  expect(recoveredRow.error_code).toBe("RUNNER_CRASH");

  // Retry check -> attempt=2 passes and advances task to work_review.
  const retried = await runSingleCheck(f.engine.store, {
    taskId: task.id,
    checkKey: "ACC-1",
    sessionId: builderSession.id,
  });
  expect(retried.run.attempt).toBe(2);
  expect(retried.run.status).toBe("passed");
  expect(retried.task.stage).toBe("work_review");
});

test("check subprocess strips secret env vars via allowlist and redacts/shapes output", async () => {
  const f = createFixture();
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevTestSecret = process.env.BITDESK_TEST_SECRET;
  process.env.OPENAI_API_KEY = "sk-proj-hostleak1234567890abcd";
  process.env.BITDESK_TEST_SECRET = "host-secret-must-not-leak";

  try {
    const script = [
      "const envLeak = { openai: process.env.OPENAI_API_KEY ?? null, custom: process.env.BITDESK_TEST_SECRET ?? null };",
      "console.log('ENV=' + JSON.stringify(envLeak));",
      "console.log('progress 10%\\rprogress 50%\\rprogress 100%');",
      "console.log('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');",
      "console.log('sk-proj-abc1234567890xyz');",
      "console.log('ghp_1234567890abcdef1234567890abcdef1234');",
      "console.log('TOKEN=supersecretvalue123');",
      "console.log('https://alice:mysecretpass@example.com/repo');",
      "console.log('HEAD_MARKER ' + 'X'.repeat(5000) + ' TAIL_MARKER');",
    ].join(" ");

    const { runs } = await setupVerifiedWork(f, [
      process.execPath,
      "-e",
      script,
    ]);
    const run = runs[0]!;
    expect(run.status).toBe("passed");
    expect(run.stdout_sha256).not.toBeNull();

    const row = f.engine.store.db
      .query<{ logical_relative_path: string }, [string]>(
        "SELECT logical_relative_path FROM objects WHERE sha256=?",
      )
      .get(run.stdout_sha256!)!;
    const fullStored = readFileSync(
      resolveObjectFile(f.home, row.logical_relative_path),
      "utf8",
    );

    // 1. Env allowlist stripped host secrets.
    expect(fullStored).toContain('ENV={"openai":null,"custom":null}');
    expect(fullStored).not.toContain("hostleak1234567890abcd");
    expect(fullStored).not.toContain("host-secret-must-not-leak");

    // 2. Carriage return progress collapsed.
    expect(fullStored).toContain("progress 100%");
    expect(fullStored).not.toContain("progress 10%");
    expect(fullStored).not.toContain("progress 50%");

    // 3. Secrets redacted before hashing/storing.
    expect(fullStored).toContain("Bearer [REDACTED:BEARER]");
    expect(fullStored).toContain("[REDACTED:SK_KEY]");
    expect(fullStored).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(fullStored).toContain("TOKEN=[REDACTED:TOKEN]");
    expect(fullStored).toContain(
      "https://[REDACTED:URL_AUTH]@example.com/repo",
    );
    expect(fullStored).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(fullStored).not.toContain("supersecretvalue123");
    expect(fullStored).not.toContain("mysecretpass");

    // 4. 1/3 + 2/3 output shaping on large text.
    const shaped = shapeOutput(fullStored, 900);
    expect(Buffer.byteLength(shaped, "utf8")).toBeLessThanOrEqual(900);
    expect(shaped).toContain("...[TRUNCATED");
    expect(shaped).toContain('ENV={"openai":null,"custom":null}');
    expect(shaped).toContain("TAIL_MARKER");
    const markerIdx = shaped.indexOf("...[TRUNCATED");
    const headBytes = Buffer.byteLength(shaped.slice(0, markerIdx), "utf8");
    const tailBytes = Buffer.byteLength(
      shaped.slice(shaped.indexOf("]...\n") + 5),
      "utf8",
    );
    expect(tailBytes).toBeGreaterThan(headBytes);
    expect(tailBytes / Math.max(1, headBytes)).toBeGreaterThan(1.7);
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevTestSecret === undefined) delete process.env.BITDESK_TEST_SECRET;
    else process.env.BITDESK_TEST_SECRET = prevTestSecret;
  }
});

test("CLI dispatch supports backup, restore [--force], and detailed doctor exit/warn semantics", async () => {
  const f = createFixture();
  const { task, runs } = await setupVerifiedWork(f);
  const stdoutSha = runs[0]!.stdout_sha256!;

  // Healthy doctor output (single compact line).
  const okDoctor = dispatch(["doctor"], f.home);
  expect(okDoctor).toBe(
    `OK schema=${SCHEMA_VERSION} integrity=ok fks=0 objects=2/2 repos=1/1 perms=ok stale_runs=0`,
  );

  // Backup via CLI (default and explicit --out).
  const defaultBackupOut = dispatch(["backup"], f.home);
  expect(defaultBackupOut).toMatch(
    new RegExp(`^OK backup=.* schema=${SCHEMA_VERSION} objects=2$`),
  );

  const explicitBackup = join(f.root, "cli-backup");
  const explicitOut = dispatch(["backup", "--out", explicitBackup], f.home);
  expect(explicitOut).toBe(
    `OK backup=${explicitBackup} schema=${SCHEMA_VERSION} objects=2`,
  );

  // Restore into fresh home works without --force.
  const freshHome = join(f.root, "cli-restored-fresh");
  const restoreFresh = dispatch(["restore", explicitBackup], freshHome);
  expect(restoreFresh).toBe(
    `OK restored=${freshHome} schema=${SCHEMA_VERSION} objects=2`,
  );
  expect(dispatch(["doctor"], freshHome)).toBe(
    `OK schema=${SCHEMA_VERSION} integrity=ok fks=0 objects=2/2 repos=1/1 perms=ok stale_runs=0`,
  );

  // Restore over existing DB without --force fails ALREADY_EXISTS (exit 4).
  expectBitDeskError(
    () => dispatch(["restore", explicitBackup], freshHome),
    "ALREADY_EXISTS",
    4,
  );

  // Corrupt target DB & leave stale WAL/SHM -> restore --force still succeeds because it swaps pre-Store.
  writeFileSync(join(freshHome, "bitdesk.sqlite"), "corrupted-target-db");
  writeFileSync(join(freshHome, "bitdesk.sqlite-wal"), "stale-wal");
  writeFileSync(join(freshHome, "bitdesk.sqlite-shm"), "stale-shm");
  const restoreForced = dispatch(
    ["restore", explicitBackup, "--force"],
    freshHome,
  );
  expect(restoreForced).toBe(
    `OK restored=${freshHome} schema=${SCHEMA_VERSION} objects=2`,
  );
  expect(existsSync(join(freshHome, "bitdesk.sqlite-wal"))).toBe(false);
  expect(existsSync(join(freshHome, "bitdesk.sqlite-shm"))).toBe(false);
  expect(dispatch(["doctor"], freshHome)).toContain("integrity=ok");

  // Doctor warnings: perms issue -> exit 0 (returns WARN + NEXT).
  chmodSync(f.home, 0o755);
  const permWarn = dispatch(["doctor"], f.home);
  expect(permWarn).toContain("perms=warn");
  expect(permWarn).toContain("\nWARN ");
  expect(permWarn).toContain("\nNEXT bk check recover");
  chmodSync(f.home, 0o700);

  // Doctor warnings: stale running check -> exit 0 (returns WARN + NEXT).
  const checkRow = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM acceptance_checks WHERE contract_id=?",
    )
    .get(task.current_contract_id!)!;
  const snapRow = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT snapshot_id AS id FROM artifacts WHERE id=?",
    )
    .get(task.current_work_id!)!;
  const past = new Date(Date.now() - 60_000).toISOString();
  f.engine.store.db
    .query(
      "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,lease_epoch,lease_expires_at,command_sha256,environment_sha256,created_at,started_at) VALUES (?,?,?,?,?,?,?,'running',2,2,?,?,?,?,?)",
    )
    .run(
      makeId("CR"),
      task.id,
      task.current_work_id,
      checkRow.id,
      task.current_contract_id,
      snapRow.id,
      OPERATOR_SESSION,
      past,
      "0".repeat(64),
      "0".repeat(64),
      past,
      past,
    );
  const staleWarn = dispatch(["doctor"], f.home);
  expect(staleWarn).toContain("stale_runs=1");
  expect(staleWarn).toContain("\nWARN stale_runs=1");
  expect(staleWarn).toContain("\nNEXT bk check recover");
  expect(dispatch(["build", "check", "recover", task.id], f.home)).toBe(
    "OK recovered=1",
  );

  // Doctor errors: moved repo -> GIT_ERROR (exit 8).
  const movedRepo = join(f.root, "repo-cli-moved");
  execFileSync("mv", [f.repo, movedRepo]);
  expectBitDeskError(() => dispatch(["doctor"], f.home), "GIT_ERROR", 8);
  execFileSync("mv", [movedRepo, f.repo]);

  // Doctor errors: missing object -> IO_FAILURE (exit 8).
  const objRow = f.engine.store.db
    .query<{ logical_relative_path: string }, [string]>(
      "SELECT logical_relative_path FROM objects WHERE sha256=?",
    )
    .get(stdoutSha)!;
  rmSync(resolveObjectFile(f.home, objRow.logical_relative_path));
  expectBitDeskError(() => dispatch(["doctor"], f.home), "IO_FAILURE", 8);
});

test("CLI workflow mutations replay idempotently with --key even after stage/lease changes and reject conflicts", async () => {
  const f = createFixture();
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Idempotency Project",
  }).project;
  const explorer = f.engine.registerAgent({
    name: "Explorer",
    provider: "opencode",
  });
  const planner = f.engine.registerAgent({
    name: "Planner",
    provider: "opencode",
  });
  const builder = f.engine.registerAgent({
    name: "Builder",
    provider: "opencode",
  });
  const judge = f.engine.registerAgent({
    name: "Judge",
    provider: "external",
  });
  const sExp = f.engine.startSession({ agent: explorer.id }).id;
  const sPlan = f.engine.startSession({ agent: planner.id }).id;
  const sBuild = f.engine.startSession({ agent: builder.id }).id;
  const sJudge = f.engine.startSession({ agent: judge.id }).id;

  const task = f.engine.createTask({
    project: project.id,
    title: "Idempotent feature",
    goal: "Test --key replay across workflow mutations",
    lane: "feature",
  });

  dispatch(["lead", "contract", "start", task.id], f.home);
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
      "Feature req",
      "--text",
      "Implement feature",
      "--if-draft-version",
      "0",
    ],
    f.home,
  );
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
      "True check",
      "--reqs",
      "REQ-1",
      "--if-draft-version",
      "1",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ],
    f.home,
  );
  dispatch(
    [
      "lead",
      "contract",
      "seal",
      task.id,
      "--if-draft-version",
      "2",
      "--if-version",
      "0",
    ],
    f.home,
  );

  for (const [roleName, sid] of [
    ["explorer", sExp],
    ["planner", sPlan],
    ["builder", sBuild],
    ["judge", sJudge],
  ] as const) {
    const curVer = f.engine.task(task.id).version;
    dispatch(
      [
        "lead",
        "task",
        "assign",
        task.id,
        "--to",
        sid,
        "--role",
        roleName,
        "--if-version",
        String(curVer),
      ],
      f.home,
    );
    dispatch(
      ["lead", "task", "claim", task.id, "--role", roleName, "--session", sid],
      f.home,
    );
  }

  // 1. research submit --key
  dispatch(
    [
      "explore",
      "add",
      task.id,
      "--key",
      "RS-1",
      "--source",
      "app.ts",
      "--text",
      "Baseline file reviewed",
      "--req",
      "REQ-1",
      "--session",
      sExp,
    ],
    f.home,
  );
  const resVer = f.engine.task(task.id).version;
  const resArgs = [
    "explore",
    "submit",
    task.id,
    "--summary",
    "Research done",
    "--if-version",
    String(resVer),
    "--if-draft-version",
    "1",
    "--session",
    sExp,
    "--key",
    "k-research-1",
  ];
  const resOut1 = dispatch(resArgs, f.home);
  expect(resOut1).toContain("stage=planning");
  expect(dispatch(resArgs, f.home)).toBe(resOut1);
  expectBitDeskError(
    () =>
      dispatch(
        [
          "explore",
          "submit",
          task.id,
          "--summary",
          "Different summary",
          "--if-version",
          String(resVer),
          "--if-draft-version",
          "1",
          "--session",
          sExp,
          "--key",
          "k-research-1",
        ],
        f.home,
      ),
    "IDEMPOTENCY_CONFLICT",
    5,
  );

  // 2. plan submit --key
  dispatch(
    [
      "plan",
      "step",
      "add",
      task.id,
      "--key",
      "P-1",
      "--title",
      "Add feature",
      "--text",
      "Update app.ts",
      "--reqs",
      "REQ-1",
      "--session",
      sPlan,
    ],
    f.home,
  );
  const planVer = f.engine.task(task.id).version;
  const planArgs = [
    "plan",
    "submit",
    task.id,
    "--summary",
    "Plan ready",
    "--if-version",
    String(planVer),
    "--if-draft-version",
    "1",
    "--session",
    sPlan,
    "--key",
    "k-plan-1",
  ];
  const planOut1 = dispatch(planArgs, f.home);
  const planId = /plan=([^\s]+)/.exec(planOut1)![1]!;
  expect(planOut1).toContain("stage=plan_review");
  expect(dispatch(planArgs, f.home)).toBe(planOut1);
  expectBitDeskError(
    () =>
      dispatch(
        [
          "plan",
          "submit",
          task.id,
          "--summary",
          "Changed plan",
          "--if-version",
          String(planVer),
          "--if-draft-version",
          "1",
          "--session",
          sPlan,
          "--key",
          "k-plan-1",
        ],
        f.home,
      ),
    "IDEMPOTENCY_CONFLICT",
    5,
  );

  // Approve plan so builder can submit work.
  const planApproveVer = f.engine.task(task.id).version;
  const planApproveArgs = [
    "review",
    "approve",
    planId,
    "--note",
    "Plan looks solid",
    "--if-version",
    String(planApproveVer),
    "--session",
    sJudge,
    "--key",
    "k-plan-approve",
  ];
  const planApproveOut = dispatch(planApproveArgs, f.home);
  expect(planApproveOut).toContain("stage=building");

  // 3. work submit --key
  writeFileSync(join(f.repo, "app.ts"), "export const v = 2;\n");
  execFileSync("git", ["-C", f.repo, "add", "."]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "v2"]);
  const workVer1 = f.engine.task(task.id).version;
  const workArgs1 = [
    "build",
    "submit",
    task.id,
    "--summary",
    "Work v1",
    "--if-version",
    String(workVer1),
    "--session",
    sBuild,
    "--key",
    "k-work-1",
  ];
  const workOut1 = dispatch(workArgs1, f.home);
  const workId1 = /work=([^\s]+)/.exec(workOut1)![1]!;
  expect(workOut1).toContain("stage=verifying");
  expect(dispatch(workArgs1, f.home)).toBe(workOut1);

  await dispatchAsync(
    ["build", "check", "run", task.id, "--all", "--session", sBuild],
    f.home,
  );
  // Replay work submit after stage advanced to work_review!
  expect(dispatch(workArgs1, f.home).split("\n")[0]).toBe(
    workOut1.split("\n")[0],
  );

  // 4. review reject --key
  const rejVer = f.engine.task(task.id).version;
  const rejArgs = [
    "review",
    "reject",
    workId1,
    "--note",
    "Needs v3",
    "--if-version",
    String(rejVer),
    "--session",
    sJudge,
    "--key",
    "k-work-reject",
  ];
  const rejOut = dispatch(rejArgs, f.home);
  expect(rejOut).toContain("stage=building");
  expect(dispatch(rejArgs, f.home)).toBe(rejOut);
  expectBitDeskError(
    () =>
      dispatch(
        [
          "review",
          "reject",
          workId1,
          "--note",
          "Different reject note",
          "--if-version",
          String(rejVer),
          "--session",
          sJudge,
          "--key",
          "k-work-reject",
        ],
        f.home,
      ),
    "IDEMPOTENCY_CONFLICT",
    5,
  );

  // Resubmit work v2, resolve finding, run checks.
  const findingId = f.engine.store.db
    .query<{ id: string }, [string]>(
      "SELECT f.id FROM findings f JOIN reviews r ON r.id=f.review_id WHERE r.artifact_id=?",
    )
    .get(workId1)!.id;
  writeFileSync(join(f.repo, "app.ts"), "export const v = 3;\n");
  execFileSync("git", ["-C", f.repo, "add", "."]);
  execFileSync("git", ["-C", f.repo, "commit", "-qm", "v3"]);
  const workVer2 = f.engine.task(task.id).version;
  const workOut2 = dispatch(
    [
      "build",
      "submit",
      task.id,
      "--summary",
      "Work v2",
      "--if-version",
      String(workVer2),
      "--session",
      sBuild,
    ],
    f.home,
  );
  const workId2 = /work=([^\s]+)/.exec(workOut2)![1]!;
  dispatch(
    [
      "review",
      "finding",
      "resolve",
      "--finding",
      findingId,
      "--artifact",
      workId2,
      "--resolution",
      "fixed",
      "--text",
      "Updated to v3",
      "--session",
      sBuild,
    ],
    f.home,
  );
  await dispatchAsync(
    ["build", "check", "run", task.id, "--all", "--session", sBuild],
    f.home,
  );

  // 5. review approve --key (even after stage advances to delivered & session released!)
  const appVer = f.engine.task(task.id).version;
  const appArgs = [
    "review",
    "approve",
    workId2,
    "--note",
    "LGTM v3",
    "--if-version",
    String(appVer),
    "--session",
    sJudge,
    "--key",
    "k-work-approve",
  ];
  const appOut = dispatch(appArgs, f.home);
  expect(appOut).toContain("stage=verified");

  // 6. task deliver --key
  const delVer = f.engine.task(task.id).version;
  const delArgs = [
    "lead",
    "task",
    "deliver",
    task.id,
    "--kind",
    "handoff",
    "--ref",
    "main",
    "--note",
    "Shipped",
    "--if-version",
    String(delVer),
    "--key",
    "k-deliver-1",
  ];
  const delOut = dispatch(delArgs, f.home);
  expect(delOut).toContain("stage=delivered");

  // Release all roles & close sessions, then verify all prior --key operations still replay cleanly!
  for (const [roleName, sid] of [
    ["explorer", sExp],
    ["planner", sPlan],
    ["builder", sBuild],
    ["judge", sJudge],
  ] as const) {
    dispatch(
      [
        "lead",
        "task",
        "release",
        task.id,
        "--role",
        roleName,
        "--session",
        sid,
      ],
      f.home,
    );
    dispatch(
      ["session", "close", "--session", sid, "--reason", "done"],
      f.home,
    );
  }

  expect(dispatch(resArgs, f.home).split("\n")[0]).toBe(resOut1.split("\n")[0]);
  expect(dispatch(planArgs, f.home).split("\n")[0]).toBe(
    planOut1.split("\n")[0],
  );
  expect(dispatch(planApproveArgs, f.home).split("\n")[0]).toBe(
    planApproveOut.split("\n")[0],
  );
  expect(dispatch(workArgs1, f.home).split("\n")[0]).toBe(
    workOut1.split("\n")[0],
  );
  expect(dispatch(rejArgs, f.home).split("\n")[0]).toBe(rejOut.split("\n")[0]);
  expect(dispatch(appArgs, f.home).split("\n")[0]).toBe(appOut.split("\n")[0]);
  expect(dispatch(delArgs, f.home).split("\n")[0]).toBe(delOut.split("\n")[0]);

  expectBitDeskError(
    () =>
      dispatch(
        [
          "lead",
          "task",
          "deliver",
          task.id,
          "--kind",
          "merge",
          "--ref",
          "main",
          "--note",
          "Shipped",
          "--if-version",
          String(delVer),
          "--key",
          "k-deliver-1",
        ],
        f.home,
      ),
    "IDEMPOTENCY_CONFLICT",
    5,
  );
});
