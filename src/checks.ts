import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  OPERATOR_SESSION,
  digest,
  ensureSecureDir,
  utc,
  worktreesDir,
  type Store,
} from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { queueRoleHandoffNotice } from "./role_queues.ts";
import {
  assertContainedCwd,
  checkedRepository,
  createDetachedWorktree,
  git,
  headCommitOid,
  removeDetachedWorktree,
} from "./git.ts";
import type {
  AcceptanceCheckRow,
  ArtifactRow,
  CheckRunRow,
  RepositoryBindingRow,
  SessionRow,
  SnapshotRow,
  TaskRow,
} from "./model.ts";
import {
  recordObjectRow,
  verifyObjectFile,
  writeObjectBlob,
  type StagedObjectMeta,
} from "./objects.ts";
import { prepareEvidenceText, shapeOutput } from "./shaping.ts";
import {
  identifier,
  keyName,
  nonnegativeInteger,
  preview,
} from "./validation.ts";
import { touchSession } from "./workflow_common.ts";

const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
export const TRUNCATION_MARKER = "\n[output truncated at 8MiB]";
const CHECK_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
const CHECK_CALLER_ROLES = new Set(["builder", "judge", "orchestrator"]);

export function checkLogsDir(homeDir: string): string {
  return join(homeDir, "check-logs");
}

export function liveCheckLogPath(
  homeDir: string,
  runId: string,
  stream: "stdout" | "stderr",
): string {
  return join(checkLogsDir(homeDir), `${runId}.${stream}`);
}

function readTailLines(
  text: string,
  maxLines: number,
): { text: string; totalLines: number } {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const slice = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  return { text: slice.join("\n"), totalLines };
}

export function readLiveCheckLastLine(
  homeDir: string,
  runId: string,
): string | null {
  for (const stream of ["stdout", "stderr"] as const) {
    const file = liveCheckLogPath(homeDir, runId, stream);
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, "utf8");
      const lines = content.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (line) return preview(prepareEvidenceText(line), 100);
      }
    } catch {
      // Ignore transient read error on live log.
    }
  }
  return null;
}

export function allowlistedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  return env;
}

export function hashAllowlistedEnv(env: Record<string, string>): string {
  const sorted = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  return digest(JSON.stringify(sorted));
}

export function hashCheckCommand(check: AcceptanceCheckRow): string {
  return digest(
    JSON.stringify({
      argv: JSON.parse(check.argv_json) as unknown,
      cwd: check.cwd_rel,
      timeoutSec: check.timeout_sec,
    }),
  );
}

function expiresAfterSeconds(sec: number): string {
  return new Date(Date.now() + sec * 1000).toISOString();
}

type ExecResult =
  | {
      kind: "exited";
      exitCode: number;
      stdout: string;
      stderr: string;
      durationMs: number;
    }
  | {
      kind: "timed_out";
      stdout: string;
      stderr: string;
      durationMs: number;
    }
  | {
      kind: "spawn_error";
      message: string;
      stdout: string;
      stderr: string;
      durationMs: number;
    };

function killProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

async function runAllowlistedArgv(input: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  liveStdoutPath?: string;
  liveStderrPath?: string;
  onHeartbeat?: () => void;
}): Promise<ExecResult> {
  const started = Date.now();
  const cmd = input.argv[0]!;
  const args = input.argv.slice(1);

  return await new Promise<ExecResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    let stdoutFd: number | null = null;
    let stderrFd: number | null = null;
    const openLive = (path?: string): number | null => {
      if (!path) return null;
      try {
        return openSync(path, "w", 0o600);
      } catch {
        return null;
      }
    };
    const writeLive = (fd: number | null, chunk: Buffer) => {
      if (fd === null || chunk.byteLength === 0) return;
      try {
        writeSync(fd, chunk);
      } catch {
        // Ignore live log write error; in-memory capture still succeeds.
      }
    };
    const closeLive = (fd: number | null) => {
      if (fd === null) return;
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    };
    stdoutFd = openLive(input.liveStdoutPath);
    stderrFd = openLive(input.liveStderrPath);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    const readCaptured = (chunks: Buffer[], truncated: boolean): string => {
      const text = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${text}${TRUNCATION_MARKER}` : text;
    };

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      closeLive(stdoutFd);
      closeLive(stderrFd);
      stdoutFd = null;
      stderrFd = null;
      resolvePromise(result);
    };

    if (input.onHeartbeat) {
      heartbeatTimer = setInterval(() => {
        try {
          input.onHeartbeat?.();
        } catch {
          // Best-effort lease heartbeat while check runs.
        }
      }, CHECK_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: input.cwd,
        env: input.env,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({
        kind: "spawn_error",
        message:
          error instanceof Error ? error.message : "Failed to spawn process",
        stdout: "",
        stderr: "",
        durationMs: Math.max(0, Date.now() - started),
      });
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) {
        if (chunk.byteLength > 0) stdoutTruncated = true;
        return;
      }
      if (stdoutBytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
        stdoutChunks.push(slice);
        writeLive(stdoutFd, slice);
        stdoutBytes = MAX_CAPTURE_BYTES;
        stdoutTruncated = true;
        return;
      }
      stdoutChunks.push(chunk);
      writeLive(stdoutFd, chunk);
      stdoutBytes += chunk.byteLength;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CAPTURE_BYTES) {
        if (chunk.byteLength > 0) stderrTruncated = true;
        return;
      }
      if (stderrBytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
        stderrChunks.push(slice);
        writeLive(stderrFd, slice);
        stderrBytes = MAX_CAPTURE_BYTES;
        stderrTruncated = true;
        return;
      }
      stderrChunks.push(chunk);
      writeLive(stderrFd, chunk);
      stderrBytes += chunk.byteLength;
    });

    if (input.timeoutSec > 0) {
      const deadlineMs = started + input.timeoutSec * 1000;
      const armTimeout = () => {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          killProcessGroup(child.pid, "SIGTERM");
          killTimer = setTimeout(() => {
            killProcessGroup(child.pid, "SIGKILL");
          }, 2000);
          return;
        }
        timeoutTimer = setTimeout(
          armTimeout,
          Math.min(remaining, 2_147_483_647),
        );
      };
      armTimeout();
    }

    child.on("error", (error) => {
      finish({
        kind: "spawn_error",
        message: error.message,
        stdout: readCaptured(stdoutChunks, stdoutTruncated),
        stderr: readCaptured(stderrChunks, stderrTruncated),
        durationMs: Math.max(0, Date.now() - started),
      });
    });

    child.on("close", (code, signal) => {
      const stdout = readCaptured(stdoutChunks, stdoutTruncated);
      const stderr = readCaptured(stderrChunks, stderrTruncated);
      const durationMs = Math.max(0, Date.now() - started);
      if (timedOut) {
        finish({ kind: "timed_out", stdout, stderr, durationMs });
        return;
      }
      const exitCode = code ?? (signal ? 128 : 1);
      finish({ kind: "exited", exitCode, stdout, stderr, durationMs });
    });
  });
}

export function recoverExpiredCheckRunsInTx(
  store: Store,
  taskId?: string,
): number {
  const now = utc();
  const stale = taskId
    ? store.db
        .query<CheckRunRow, [string, string]>(
          "SELECT * FROM check_runs WHERE task_id=? AND status='running' AND lease_expires_at <= ?",
        )
        .all(taskId, now)
    : store.db
        .query<CheckRunRow, [string]>(
          "SELECT * FROM check_runs WHERE status='running' AND lease_expires_at <= ?",
        )
        .all(now);
  for (const run of stale) {
    store.db
      .query(
        "UPDATE check_runs SET status='infra_error',error_code='RUNNER_CRASH',summary='Recovered stale running check after lease expiry',finished_at=? WHERE id=?",
      )
      .run(now, run.id);
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        run.task_id,
        OPERATOR_SESSION,
        "check.recovered",
        JSON.stringify({ runId: run.id, checkId: run.check_id }),
        now,
      );
  }
  return stale.length;
}

export function pruneOrphanWorktrees(store: Store): number {
  const wtRoot = worktreesDir(store.directory);
  if (!existsSync(wtRoot)) return 0;
  const activeIds = new Set(
    store.db
      .query<{ id: string }, []>(
        "SELECT id FROM check_runs WHERE status='running'",
      )
      .all()
      .map((r) => r.id),
  );
  const bindings = store.db
    .query<RepositoryBindingRow, [string]>(
      "SELECT * FROM repository_bindings WHERE machine_id=?",
    )
    .all(store.machineId());
  let pruned = 0;
  for (const entry of readdirSync(wtRoot)) {
    if (activeIds.has(entry)) continue;
    const full = join(wtRoot, entry);
    let removed = false;
    for (const b of bindings) {
      if (existsSync(b.absolute_path)) {
        removeDetachedWorktree(b.absolute_path, full);
        removed = true;
      }
    }
    if (!removed) {
      try {
        rmSync(full, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
    pruned++;
  }
  return pruned;
}

export function recoverStaleCheckRuns(store: Store, taskId?: string): number {
  const cleanTaskId =
    taskId === undefined ? undefined : identifier(taskId, "task");
  if (cleanTaskId !== undefined) {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(cleanTaskId);
    ensure(task, "NOT_FOUND", `Task ${cleanTaskId} not found`, 3);
  }
  const recovered = store.write(() =>
    recoverExpiredCheckRunsInTx(store, cleanTaskId),
  );
  pruneOrphanWorktrees(store);
  return recovered;
}

function authorizeCheckCaller(
  store: Store,
  taskId: string,
  sessionId: string,
): SessionRow {
  const session = store.db
    .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
    .get(identifier(sessionId, "session"));
  ensure(session, "NOT_FOUND", `Session ${sessionId} not found`, 3);
  ensure(session.status === "active", "ROLE_DENIED", "Session not active", 6);
  const agent = store.db
    .query<{ enabled: number }, [string]>(
      "SELECT enabled FROM agents WHERE id=?",
    )
    .get(session.agent_id);
  ensure(agent && agent.enabled === 1, "ROLE_DENIED", "Agent disabled", 6);
  if (session.id === OPERATOR_SESSION) return session;
  const now = utc();
  const assignment = store.db
    .query<{ role: string; lease_expires_at: string }, [string, string]>(
      "SELECT role, lease_expires_at FROM assignments WHERE task_id=? AND session_id=? AND status='active'",
    )
    .get(taskId, session.id);
  ensure(
    assignment,
    "ROLE_DENIED",
    "Session has no active assignment on task",
    6,
  );
  ensure(
    assignment.lease_expires_at > now,
    "LEASE_EXPIRED",
    "Assignment expired; request reassignment",
    6,
  );
  ensure(
    CHECK_CALLER_ROLES.has(assignment.role),
    "ROLE_DENIED",
    "Only builder, judge, orchestrator, or operator can run checks",
    6,
  );
  return session;
}

export function allMandatoryChecksPassed(
  store: Store,
  contractId: string,
  workArtifactId: string,
  snapshotId: string,
): boolean {
  const mandatoryChecks = store.db
    .query<{ id: string }, [string]>(
      "SELECT id FROM acceptance_checks WHERE contract_id=? AND mandatory=1",
    )
    .all(contractId);
  for (const mc of mandatoryChecks) {
    const passed = store.db
      .query<{ id: string }, [string, string, string]>(
        "SELECT id FROM check_runs WHERE work_artifact_id=? AND snapshot_id=? AND check_id=? AND status='passed' LIMIT 1",
      )
      .get(workArtifactId, snapshotId, mc.id);
    if (!passed) return false;
  }
  return true;
}

export type CheckExecutionOutcome = {
  check: AcceptanceCheckRow;
  run: CheckRunRow;
  task: TaskRow;
};

export async function runSingleCheck(
  store: Store,
  input: {
    taskId: string;
    checkKey: string;
    sessionId: string;
    deferAdvance?: boolean;
    inRepo?: boolean;
  },
): Promise<CheckExecutionOutcome> {
  const taskId = identifier(input.taskId, "task");
  const checkKey = keyName(input.checkKey, "check key");
  const sessionId = identifier(input.sessionId, "session");
  const env = allowlistedEnv();
  const envSha = hashAllowlistedEnv(env);

  type ClaimedContext =
    | {
        alreadyPassed: true;
        check: AcceptanceCheckRow;
        run: CheckRunRow;
        task: TaskRow;
      }
    | {
        alreadyPassed: false;
        check: AcceptanceCheckRow;
        run: CheckRunRow;
        binding: RepositoryBindingRow;
        snapshot: SnapshotRow;
      };

  const claimed: ClaimedContext = store.write(() => {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId);
    ensure(task, "NOT_FOUND", `Task ${taskId} not found`, 3);
    const session = authorizeCheckCaller(store, task.id, sessionId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "verifying",
      "WRONG_STAGE",
      `Cannot run checks in stage ${task.stage}`,
      4,
    );
    ensure(
      task.current_work_id !== null && task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no current work submission to verify",
      4,
    );

    const check = store.db
      .query<AcceptanceCheckRow, [string, string]>(
        "SELECT * FROM acceptance_checks WHERE contract_id=? AND check_key=?",
      )
      .get(task.current_contract_id, checkKey);
    ensure(
      check,
      "NOT_FOUND",
      `Check ${checkKey} not found in contract ${task.current_contract_id}`,
      3,
    );

    const work = store.db
      .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
      .get(task.current_work_id);
    ensure(
      work && work.snapshot_id !== null,
      "INTERNAL",
      "Missing work snapshot",
      9,
    );

    const snapshot = store.db
      .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
      .get(work.snapshot_id);
    ensure(snapshot, "INTERNAL", "Snapshot missing", 9);

    const binding = store.db
      .query<RepositoryBindingRow, [string]>(
        "SELECT * FROM repository_bindings WHERE id=?",
      )
      .get(snapshot.repository_binding_id);
    ensure(binding, "INTERNAL", "Repository binding missing", 9);
    ensure(
      binding.machine_id === store.machineId(),
      "GIT_ERROR",
      "Repository binding belongs to a different machine",
      8,
    );

    recoverExpiredCheckRunsInTx(store, task.id);

    const runs = store.db
      .query<CheckRunRow, [string, string]>(
        "SELECT * FROM check_runs WHERE work_artifact_id=? AND check_id=? ORDER BY attempt DESC",
      )
      .all(work.id, check.id);

    const latest = runs[0] ?? null;
    if (latest?.status === "running") {
      throw new BitDeskError(
        "ROLE_TAKEN",
        `Check ${check.check_key} is already running (${latest.id})`,
        4,
      );
    }
    if (latest?.status === "passed") {
      let currentTask = task;
      if (
        !input.deferAdvance &&
        allMandatoryChecksPassed(
          store,
          task.current_contract_id,
          work.id,
          snapshot.id,
        )
      ) {
        const stamp = utc();
        store.db
          .query(
            "UPDATE tasks SET stage='work_review',version=version+1,updated_at=? WHERE id=?",
          )
          .run(stamp, task.id);
        queueRoleHandoffNotice(store, {
          taskId: task.id,
          fromSessionId: session.id,
          nextStage: "work_review",
          body: `All mandatory checks passed; ready for work review.`,
          now: stamp,
        });
        store.db
          .query(
            "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
          )
          .run(
            task.id,
            session.id,
            "task.stage_changed",
            JSON.stringify({ from: "verifying", to: "work_review" }),
            stamp,
          );
        currentTask = store.db
          .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
          .get(task.id)!;
      }
      return { alreadyPassed: true, check, run: latest, task: currentTask };
    }

    const cmdSha = hashCheckCommand(check);
    const now = utc();
    const leaseExpires = expiresAfterSeconds(
      check.timeout_sec === 0
        ? 24 * 3600
        : Math.min(check.timeout_sec + 30, 365 * 24 * 3600),
    );
    const maxEpoch = runs.reduce((acc, r) => Math.max(acc, r.lease_epoch), 0);

    let claimedRunId: string;
    if (latest?.status === "queued") {
      const nextEpoch = maxEpoch + 1;
      store.db
        .query(
          "UPDATE check_runs SET status='running',lease_epoch=?,lease_expires_at=?,initiated_by_session_id=?,command_sha256=?,environment_sha256=?,started_at=? WHERE id=?",
        )
        .run(
          nextEpoch,
          leaseExpires,
          session.id,
          cmdSha,
          envSha,
          now,
          latest.id,
        );
      claimedRunId = latest.id;
    } else {
      const nextAttempt = (latest?.attempt ?? 0) + 1;
      const nextEpoch = maxEpoch + 1;
      claimedRunId = store.nextId("CR", "check_runs");
      store.db
        .query(
          "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,lease_epoch,lease_expires_at,command_sha256,environment_sha256,created_at,started_at) VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,?,?,?)",
        )
        .run(
          claimedRunId,
          task.id,
          work.id,
          check.id,
          task.current_contract_id,
          snapshot.id,
          session.id,
          nextAttempt,
          nextEpoch,
          leaseExpires,
          cmdSha,
          envSha,
          now,
          now,
        );
    }

    touchSession(store, session.id, now);
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        task.id,
        session.id,
        "check.started",
        JSON.stringify({ runId: claimedRunId, checkKey: check.check_key }),
        now,
      );

    const run = store.db
      .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
      .get(claimedRunId)!;
    return { alreadyPassed: false, check, run, binding, snapshot };
  });

  if (claimed.alreadyPassed) {
    return {
      check: claimed.check,
      run: claimed.run,
      task: claimed.task,
    };
  }

  const { check, run, binding, snapshot } = claimed;
  const useRepo =
    input.inRepo === true
      ? true
      : input.inRepo === false
        ? false
        : process.env.BITDESK_CHECK_USE_REPO === "1"
          ? true
          : binding.check_mode === "in-repo";
  const wtPath = join(worktreesDir(store.directory), run.id);
  ensureSecureDir(checkLogsDir(store.directory));
  const liveStdoutPath = liveCheckLogPath(store.directory, run.id, "stdout");
  const liveStderrPath = liveCheckLogPath(store.directory, run.id, "stderr");

  let execOutcome:
    | { ok: true; exec: ExecResult }
    | { ok: false; error: BitDeskError; errorCode: string };

  try {
    let runRoot: string;
    const runEnv: Record<string, string> = { ...env };
    if (useRepo) {
      const repo = checkedRepository(binding.absolute_path);
      const currentHead = headCommitOid(repo.path);
      if (currentHead !== snapshot.commit_oid) {
        throw new BitDeskError(
          "STALE_SNAPSHOT",
          `Repository HEAD (${currentHead ?? "unborn"}) does not match snapshot ${snapshot.commit_oid}`,
          5,
        );
      }
      const status = git(repo.path, "status", "--porcelain=v1");
      if (status.length > 0) {
        throw new BitDeskError(
          "INVALID_INPUT",
          "Git working tree is dirty; commit or remove tracked/untracked changes before --in-repo check",
          2,
        );
      }
      runRoot = repo.path;
    } else {
      createDetachedWorktree(
        binding.absolute_path,
        wtPath,
        snapshot.commit_oid,
      );
      runRoot = wtPath;
      // Share Cargo target dir across detached worktree runs so crates don't recompile from scratch.
      if (
        !runEnv.CARGO_TARGET_DIR &&
        existsSync(join(binding.absolute_path, "Cargo.toml"))
      ) {
        runEnv.CARGO_TARGET_DIR = join(binding.absolute_path, "target");
      }
    }
    const resolvedCwd = assertContainedCwd(runRoot, check.cwd_rel);
    const argv = JSON.parse(check.argv_json) as string[];
    const exec = await runAllowlistedArgv({
      argv,
      cwd: resolvedCwd,
      env: runEnv,
      timeoutSec: check.timeout_sec,
      liveStdoutPath,
      liveStderrPath,
      onHeartbeat: () => {
        store.write(() => {
          touchSession(store, sessionId, utc());
        });
      },
    });
    execOutcome = { ok: true, exec };
  } catch (error) {
    const melErr =
      error instanceof BitDeskError
        ? error
        : new BitDeskError("IO_FAILURE", "Check worktree execution failed", 8);
    const errorCode =
      melErr.code === "STALE_SNAPSHOT"
        ? "STALE_SNAPSHOT"
        : melErr.code === "INVALID_INPUT"
          ? useRepo
            ? "DIRTY_TREE"
            : "PATH_ESCAPE"
          : "WORKTREE_ERROR";
    execOutcome = { ok: false, error: melErr, errorCode };
  } finally {
    if (!useRepo) {
      removeDetachedWorktree(binding.absolute_path, wtPath);
    }
  }

  let stdoutBlob: StagedObjectMeta | null = null;
  let stderrBlob: StagedObjectMeta | null = null;
  if (execOutcome.ok) {
    const cleanOut = prepareEvidenceText(execOutcome.exec.stdout);
    const cleanErr = prepareEvidenceText(execOutcome.exec.stderr);
    if (cleanOut.length > 0) {
      stdoutBlob = writeObjectBlob(store.directory, cleanOut);
    }
    if (cleanErr.length > 0) {
      stderrBlob = writeObjectBlob(store.directory, cleanErr);
    }
  }

  const phaseB = store.write(() => {
    const now = utc();
    const currentRun = store.db
      .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
      .get(run.id)!;
    const currentTask = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(run.task_id)!;

    const fenced =
      currentRun.status !== "running" ||
      currentRun.lease_epoch !== run.lease_epoch ||
      currentTask.stage !== "verifying" ||
      currentTask.paused !== 0 ||
      currentTask.current_work_id !== run.work_artifact_id ||
      currentTask.current_contract_id !== run.contract_id;

    if (fenced) {
      if (currentRun.status === "running") {
        store.db
          .query(
            "UPDATE check_runs SET status='canceled',error_code='STALE_TASK_STATE',summary='Fenced out by concurrent task state change',finished_at=? WHERE id=?",
          )
          .run(now, currentRun.id);
        store.db
          .query(
            "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
          )
          .run(
            currentTask.id,
            sessionId,
            "check.canceled",
            JSON.stringify({
              runId: currentRun.id,
              reason: "STALE_TASK_STATE",
            }),
            now,
          );
      }
      return { action: "fenced" as const };
    }

    if (stdoutBlob) recordObjectRow(store.db, stdoutBlob, now);
    if (stderrBlob) recordObjectRow(store.db, stderrBlob, now);
    touchSession(store, sessionId, now);

    if (!execOutcome.ok) {
      const summary = preview(shapeOutput(execOutcome.error.message, 400), 200);
      store.db
        .query(
          "UPDATE check_runs SET status='infra_error',error_code=?,summary=?,finished_at=? WHERE id=?",
        )
        .run(execOutcome.errorCode, summary, now, run.id);
      store.db
        .query(
          "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
        )
        .run(
          currentTask.id,
          sessionId,
          "check.infra_error",
          JSON.stringify({
            runId: run.id,
            checkKey: check.check_key,
            errorCode: execOutcome.errorCode,
          }),
          now,
        );
      return {
        action: "infra_error" as const,
        error: execOutcome.error,
      };
    }

    const res = execOutcome.exec;
    let status: "passed" | "failed" | "timed_out" | "infra_error";
    let exitCode: number | null = null;
    let errorCode: string | null = null;
    let rawSummary: string;

    if (res.kind === "spawn_error") {
      status = "infra_error";
      errorCode = "SPAWN_ERROR";
      rawSummary = res.message;
    } else if (res.kind === "timed_out") {
      status = "timed_out";
      errorCode = "TIMEOUT";
      rawSummary = `Timed out after ${check.timeout_sec}s`;
    } else if (res.exitCode === 0) {
      status = "passed";
      exitCode = 0;
      rawSummary = `Passed (${res.durationMs}ms)`;
    } else {
      status = "failed";
      exitCode = res.exitCode;
      errorCode = `EXIT_${res.exitCode}`;
      const detail =
        res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
      rawSummary = `Exit ${res.exitCode}: ${shapeOutput(detail, 300)}`;
    }

    const summary = preview(prepareEvidenceText(rawSummary), 240);
    store.db
      .query(
        "UPDATE check_runs SET status=?,exit_code=?,duration_ms=?,stdout_sha256=?,stderr_sha256=?,error_code=?,summary=?,finished_at=? WHERE id=?",
      )
      .run(
        status,
        exitCode,
        res.durationMs,
        stdoutBlob?.sha256 ?? null,
        stderrBlob?.sha256 ?? null,
        errorCode,
        summary,
        now,
        run.id,
      );
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        currentTask.id,
        sessionId,
        `check.${status}`,
        JSON.stringify({
          runId: run.id,
          checkKey: check.check_key,
          exitCode,
          durationMs: res.durationMs,
        }),
        now,
      );

    if (status === "infra_error") {
      return {
        action: "infra_error" as const,
        error: new BitDeskError(
          "IO_FAILURE",
          `Check ${check.check_key} infra error: ${summary}`,
          8,
        ),
      };
    }

    if (
      check.mandatory === 1 &&
      (status === "failed" || status === "timed_out")
    ) {
      const queuedSiblings = store.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM check_runs WHERE work_artifact_id=? AND status='queued'",
        )
        .all(run.work_artifact_id);
      for (const sib of queuedSiblings) {
        store.db
          .query(
            "UPDATE check_runs SET status='canceled',error_code='SIBLING_FAILED',summary='Canceled after mandatory check failure',finished_at=? WHERE id=?",
          )
          .run(now, sib.id);
      }
      store.db
        .query(
          "UPDATE tasks SET stage='building',version=version+1,updated_at=? WHERE id=?",
        )
        .run(now, currentTask.id);
      queueRoleHandoffNotice(store, {
        taskId: currentTask.id,
        fromSessionId: sessionId,
        nextStage: "building",
        body: `Mandatory check ${check.check_key} ${status}; fix and resubmit.`,
        now,
      });
      store.db
        .query(
          "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
        )
        .run(
          currentTask.id,
          sessionId,
          "task.stage_changed",
          JSON.stringify({
            from: "verifying",
            to: "building",
            reason: `${check.check_key} ${status}`,
          }),
          now,
        );
      return {
        action: "mandatory_failed" as const,
        run: store.db
          .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
          .get(run.id)!,
        task: store.db
          .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
          .get(currentTask.id)!,
      };
    }

    if (
      !input.deferAdvance &&
      allMandatoryChecksPassed(
        store,
        currentTask.current_contract_id!,
        run.work_artifact_id,
        run.snapshot_id,
      )
    ) {
      store.db
        .query(
          "UPDATE tasks SET stage='work_review',version=version+1,updated_at=? WHERE id=?",
        )
        .run(now, currentTask.id);
      queueRoleHandoffNotice(store, {
        taskId: currentTask.id,
        fromSessionId: sessionId,
        nextStage: "work_review",
        body: `All mandatory checks passed; ready for work review.`,
        now,
      });
      store.db
        .query(
          "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
        )
        .run(
          currentTask.id,
          sessionId,
          "task.stage_changed",
          JSON.stringify({ from: "verifying", to: "work_review" }),
          now,
        );
    }

    const updatedRun = store.db
      .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
      .get(run.id)!;
    const updatedTask = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(currentTask.id)!;

    return {
      action:
        status === "passed"
          ? ("passed" as const)
          : ("optional_failed" as const),
      run: updatedRun,
      task: updatedTask,
    };
  });

  if (phaseB.action === "fenced") {
    rmSync(liveStdoutPath, { force: true });
    rmSync(liveStderrPath, { force: true });
    throw new BitDeskError(
      "VERSION_CONFLICT",
      `Check run ${run.id} fenced out by concurrent task state change`,
      5,
    );
  }
  if (phaseB.action === "infra_error") {
    rmSync(liveStdoutPath, { force: true });
    rmSync(liveStderrPath, { force: true });
    throw phaseB.error;
  }
  rmSync(liveStdoutPath, { force: true });
  rmSync(liveStderrPath, { force: true });
  if (
    phaseB.action === "mandatory_failed" ||
    phaseB.action === "optional_failed"
  ) {
    throw new BitDeskError(
      "CHECK_FAILED",
      `Check ${check.check_key} ${phaseB.run.status}: ${phaseB.run.summary ?? phaseB.run.error_code ?? "failed"}`,
      7,
    );
  }

  return { check, run: phaseB.run, task: phaseB.task };
}

export async function runAllChecks(
  store: Store,
  input: { taskId: string; sessionId: string; inRepo?: boolean },
): Promise<{
  total: number;
  passed: number;
  failed: number;
  task: TaskRow;
  runs: CheckRunRow[];
}> {
  const taskId = identifier(input.taskId, "task");
  const sessionId = identifier(input.sessionId, "session");

  const initial = store.write(() => {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId);
    ensure(task, "NOT_FOUND", `Task ${taskId} not found`, 3);
    authorizeCheckCaller(store, task.id, sessionId);
    ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
    ensure(
      task.stage === "verifying",
      "WRONG_STAGE",
      `Cannot run checks in stage ${task.stage}`,
      4,
    );
    ensure(
      task.current_work_id !== null && task.current_contract_id !== null,
      "WRONG_STAGE",
      "Task has no current work submission to verify",
      4,
    );
    const checks = store.db
      .query<AcceptanceCheckRow, [string]>(
        "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY mandatory DESC, check_key ASC",
      )
      .all(task.current_contract_id);
    return { task, checks };
  });

  let passedCount = 0;
  let optionalFailedCount = 0;
  const completedRuns: CheckRunRow[] = [];

  for (const check of initial.checks) {
    const existingPass = store.db
      .query<CheckRunRow, [string, string]>(
        "SELECT * FROM check_runs WHERE work_artifact_id=? AND check_id=? AND status='passed' ORDER BY attempt DESC LIMIT 1",
      )
      .get(initial.task.current_work_id!, check.id);
    if (existingPass) {
      passedCount++;
      completedRuns.push(existingPass);
      continue;
    }

    try {
      const outcome = await runSingleCheck(store, {
        taskId,
        checkKey: check.check_key,
        sessionId,
        deferAdvance: true,
        ...(input.inRepo === undefined ? {} : { inRepo: input.inRepo }),
      });
      passedCount++;
      completedRuns.push(outcome.run);
    } catch (error) {
      if (error instanceof BitDeskError && error.code === "CHECK_FAILED") {
        if (check.mandatory === 1) {
          throw error;
        }
        optionalFailedCount++;
        const latest = store.db
          .query<CheckRunRow, [string, string]>(
            "SELECT * FROM check_runs WHERE work_artifact_id=? AND check_id=? ORDER BY attempt DESC LIMIT 1",
          )
          .get(initial.task.current_work_id!, check.id);
        if (latest) completedRuns.push(latest);
        continue;
      }
      throw error;
    }
  }

  // Ensure transition if all mandatory checks passed (e.g. if all mandatory were already passed and only optional ran).
  const finalTask = store.write(() => {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId)!;
    if (
      task.stage === "verifying" &&
      task.current_contract_id &&
      task.current_work_id
    ) {
      const work = store.db
        .query<ArtifactRow, [string]>("SELECT * FROM artifacts WHERE id=?")
        .get(task.current_work_id);
      if (
        work?.snapshot_id &&
        allMandatoryChecksPassed(
          store,
          task.current_contract_id,
          work.id,
          work.snapshot_id,
        )
      ) {
        const now = utc();
        store.db
          .query(
            "UPDATE tasks SET stage='work_review',version=version+1,updated_at=? WHERE id=?",
          )
          .run(now, task.id);
        queueRoleHandoffNotice(store, {
          taskId: task.id,
          fromSessionId: sessionId,
          nextStage: "work_review",
          body: "All mandatory checks passed; ready for work review.",
          now,
        });
        store.db
          .query(
            "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
          )
          .run(
            task.id,
            sessionId,
            "task.stage_changed",
            JSON.stringify({ from: "verifying", to: "work_review" }),
            now,
          );
      }
    }
    return store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId)!;
  });

  return {
    total: initial.checks.length,
    passed: passedCount,
    failed: optionalFailedCount,
    task: finalTask,
    runs: completedRuns,
  };
}

export type CheckTailResult = {
  run: CheckRunRow;
  check: AcceptanceCheckRow;
  stream: "stdout" | "stderr";
  live: boolean;
  elapsedMs: number;
  text: string;
  totalLines: number;
};

export function readCheckTail(
  store: Store,
  targetId: string,
  opts: { lines?: number; stderr?: boolean } = {},
): CheckTailResult {
  const cleanId = identifier(targetId, "check run or task id");
  const maxLines =
    opts.lines === undefined
      ? 40
      : nonnegativeInteger(opts.lines, "lines", 5000);
  ensure(maxLines >= 1, "INVALID_INPUT", "lines must be between 1 and 5000", 2);
  const stream: "stdout" | "stderr" = opts.stderr ? "stderr" : "stdout";

  let run: CheckRunRow | null;
  if (cleanId.startsWith("CR-")) {
    run = store.db
      .query<CheckRunRow, [string]>("SELECT * FROM check_runs WHERE id=?")
      .get(cleanId);
    ensure(run, "NOT_FOUND", `Check run ${cleanId} not found`, 3);
  } else {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(cleanId);
    ensure(task, "NOT_FOUND", `Task ${cleanId} not found`, 3);
    run =
      store.db
        .query<CheckRunRow, [string]>(
          "SELECT * FROM check_runs WHERE task_id=? AND status='running' ORDER BY started_at DESC, id DESC LIMIT 1",
        )
        .get(task.id) ??
      store.db
        .query<CheckRunRow, [string]>(
          "SELECT * FROM check_runs WHERE task_id=? ORDER BY created_at DESC, attempt DESC, id DESC LIMIT 1",
        )
        .get(task.id);
    ensure(run, "NOT_FOUND", `No check runs found for task ${task.id}`, 3);
  }

  const check = store.db
    .query<AcceptanceCheckRow, [string]>(
      "SELECT * FROM acceptance_checks WHERE id=?",
    )
    .get(run.check_id)!;
  const elapsedMs =
    run.duration_ms !== null
      ? run.duration_ms
      : run.started_at
        ? Math.max(0, Date.now() - Date.parse(run.started_at))
        : 0;

  const liveFile = liveCheckLogPath(store.directory, run.id, stream);
  if (run.status === "running" && existsSync(liveFile)) {
    const raw = readFileSync(liveFile, "utf8");
    const tailed = readTailLines(prepareEvidenceText(raw), maxLines);
    return {
      run,
      check,
      stream,
      live: true,
      elapsedMs,
      text: tailed.text,
      totalLines: tailed.totalLines,
    };
  }

  const sha = stream === "stderr" ? run.stderr_sha256 : run.stdout_sha256;
  if (sha) {
    const objRow = store.db
      .query<
        {
          sha256: string;
          byte_size: number;
          media_type: string;
          logical_relative_path: string;
          redacted: number;
          created_at: string;
        },
        [string]
      >("SELECT * FROM objects WHERE sha256=?")
      .get(sha);
    if (objRow) {
      const raw = verifyObjectFile(store.directory, objRow).toString("utf8");
      const tailed = readTailLines(raw, maxLines);
      return {
        run,
        check,
        stream,
        live: false,
        elapsedMs,
        text: tailed.text,
        totalLines: tailed.totalLines,
      };
    }
  }

  return {
    run,
    check,
    stream,
    live: run.status === "running",
    elapsedMs,
    text: "",
    totalLines: 0,
  };
}
