import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendUnreadInboxTailNotice,
  inspectContextSafely,
  isRecord,
  shapeToolEvent,
  shapeToolText,
  type ShapeOptions,
  type ToolAfterEvent,
} from "./shaping.ts";

export interface Disposable {
  dispose?: () => void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: Record<string, unknown>;
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
}

export interface ToolDraft {
  add(tool: ToolDefinition): void;
}

export interface PluginHost {
  location?: {
    directory?: string;
    workspaceID?: string;
    project?: unknown;
  };
  tool?: {
    transform?: (fn: (draft: ToolDraft) => void) => Promise<Disposable>;
    register?: (tool: ToolDefinition) => Promise<Disposable>;
    hook?: (
      name: string,
      fn: (event: ToolAfterEvent) => unknown,
    ) => Promise<Disposable>;
  };
  session?: {
    hook?: (
      name: string,
      fn: (event: unknown) => unknown,
    ) => Promise<Disposable>;
  };
}

export interface CliExecOptions {
  cwd?: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface CliExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliRunner = (
  argv: string[],
  opts: CliExecOptions,
) => Promise<CliExecResult>;

export interface BitDeskPluginOptions {
  home?: string;
  defaultSession?: string;
  runner?: CliRunner;
  shapeOptions?: ShapeOptions;
  timeoutMs?: number;
  getUnreadInboxSummary?: (
    sessionId: string,
  ) => Promise<string | null> | string | null;
}

const ADAPTER_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(ADAPTER_DIR, "../..");
const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const CHECK_RUN_TIMEOUT_MS = 180_000;

function isAbortSignal(v: unknown): v is AbortSignal {
  if (!isRecord(v)) return false;
  return (
    typeof v.aborted === "boolean" &&
    typeof v.addEventListener === "function" &&
    typeof v.removeEventListener === "function"
  );
}

function pickSignal(context: unknown): AbortSignal | undefined {
  if (!isRecord(context)) return undefined;
  return isAbortSignal(context.signal) ? context.signal : undefined;
}

function resolveBunBin(): string {
  const override =
    process.env.BITDESK_BUN_BIN?.trim() || process.env.BUN_BIN?.trim();
  if (override) return override;
  const execBase = basename(process.execPath);
  if (execBase === "bun" || execBase === "bunx") return process.execPath;
  const homeBun = join(homedir(), ".bun/bin/bun");
  if (existsSync(homeBun)) return homeBun;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "bun");
    if (existsSync(candidate)) return candidate;
  }
  return "bun";
}

export function resolveBitDeskCommand(): [string, ...string[]] {
  const override = process.env.BITDESK_BIN?.trim();
  if (override) {
    if (override.endsWith(".ts")) {
      return [resolveBunBin(), "run", override];
    }
    return [override];
  }
  const cliTs = join(REPO_ROOT, "src/cli.ts");
  if (existsSync(cliTs)) {
    return [resolveBunBin(), "run", cliTs];
  }
  const distBin = join(REPO_ROOT, "dist/bk");
  if (existsSync(distBin)) {
    return [distBin];
  }
  return ["bitdesk"];
}

export async function runBitDeskCli(
  argv: string[],
  opts: CliExecOptions,
): Promise<CliExecResult> {
  const [cmd, ...prefixArgs] = resolveBitDeskCommand();
  const fullArgs = [...prefixArgs, ...argv];

  return await new Promise<CliExecResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const child = spawn(cmd, fullArgs, {
      shell: false,
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (result: CliExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };

    const onAbort = (): void => {
      child.kill("SIGTERM");
      finish({
        exitCode: 8,
        stdout,
        stderr: stderr || "ERR IO_FAILURE BitDesk CLI aborted",
      });
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        child.kill("SIGTERM");
        finish({
          exitCode: 8,
          stdout: "",
          stderr: "ERR IO_FAILURE BitDesk CLI aborted",
        });
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 1500).unref();
      finish({
        exitCode: 8,
        stdout,
        stderr:
          stderr ||
          `ERR IO_FAILURE BitDesk CLI timed out after ${opts.timeoutMs}ms`,
      });
    }, opts.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({
        exitCode: 8,
        stdout,
        stderr: `ERR IO_FAILURE ${err.message}`,
      });
    });
    child.on("close", (code) => {
      finish({
        exitCode: code ?? 9,
        stdout,
        stderr,
      });
    });
  });
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
): string | null {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) return `ERR USAGE unexpected field ${key}`;
  }
  return null;
}

function validateString(
  val: unknown,
  field: string,
  maxLen: number,
  allowLeadingDash = true,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof val !== "string" || val.length === 0) {
    return {
      ok: false,
      error: `ERR USAGE ${field} must be a non-empty string`,
    };
  }
  if (val.length > maxLen) {
    return {
      ok: false,
      error: `ERR INVALID_INPUT ${field} exceeds ${maxLen} characters`,
    };
  }
  if (val.includes("\0")) {
    return {
      ok: false,
      error: `ERR INVALID_INPUT ${field} contains NUL byte`,
    };
  }
  if (!allowLeadingDash && val.startsWith("-")) {
    return {
      ok: false,
      error: `ERR INVALID_INPUT ${field} cannot start with '-'`,
    };
  }
  return { ok: true, value: val };
}

function validateInt(
  val: unknown,
  field: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (
    typeof val !== "number" ||
    !Number.isInteger(val) ||
    val < min ||
    val > max
  ) {
    return {
      ok: false,
      error: `ERR USAGE ${field} must be an integer between ${min} and ${max}`,
    };
  }
  return { ok: true, value: val };
}

function resolveSessionArg(
  rawSession: unknown,
  defaultSession?: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawSession !== undefined) {
    return validateString(rawSession, "session", 128);
  }
  const envSession = defaultSession ?? process.env.BITDESK_SESSION?.trim();
  if (!envSession) {
    return {
      ok: false,
      error: "ERR SESSION_REQUIRED Pass session or set BITDESK_SESSION",
    };
  }
  return validateString(envSession, "session", 128);
}

function buildChildEnv(home?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  if (home) env.BITDESK_HOME = home;
  return env;
}

export function buildToolDefinitions(
  ctx: PluginHost,
  options: BitDeskPluginOptions = {},
): ToolDefinition[] {
  const runner = options.runner ?? runBitDeskCli;
  const shapeOptions = options.shapeOptions ?? {};
  const cwd = ctx.location?.directory;
  const baseTimeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  const execCli = async (
    argv: string[],
    context: unknown,
    timeoutMs = baseTimeoutMs,
  ): Promise<{ content: string }> => {
    const execOpts: CliExecOptions = {
      env: buildChildEnv(options.home),
      timeoutMs,
      ...(cwd !== undefined ? { cwd } : {}),
    };
    const signal = pickSignal(context);
    if (signal !== undefined) execOpts.signal = signal;

    const res = await runner(argv, execOpts);
    const rawText =
      res.exitCode === 0
        ? res.stdout.trimEnd() || "OK"
        : res.stderr.trimEnd() ||
          res.stdout.trimEnd() ||
          `ERR INTERNAL bk exited with code ${res.exitCode}`;
    return { content: shapeToolText(rawText, shapeOptions).text };
  };

  return [
    {
      name: "bk_next",
      description:
        "Get the compact next action for a BitDesk task and session role.",
      input: {
        type: "object",
        properties: {
          task: { type: "string", description: "Task ID (e.g. T-...)" },
          session: {
            type: "string",
            description: "Caller session ID (defaults to BITDESK_SESSION)",
          },
          role: { type: "string", description: "Optional role filter" },
        },
        required: ["task"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, ["task", "session", "role"]);
        if (keyErr) return { content: keyErr };
        const task = validateString(raw.task, "task", 128, false);
        if (!task.ok) return { content: task.error };
        const session = resolveSessionArg(raw.session, options.defaultSession);
        if (!session.ok) return { content: session.error };
        const argv = ["task", "next", task.value, "--session", session.value];
        if (raw.role !== undefined) {
          const role = validateString(raw.role, "role", 64);
          if (!role.ok) return { content: role.error };
          argv.push("--role", role.value);
        }
        return await execCli(argv, context);
      },
    },
    {
      name: "bk_inbox",
      description:
        "List unacknowledged BitDesk inbox messages for a session, or show one message by ID.",
      input: {
        type: "object",
        properties: {
          session: {
            type: "string",
            description: "Session ID (defaults to BITDESK_SESSION)",
          },
          message: {
            type: "string",
            description: "Optional message ID (e.g. M-1) to read full text",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Page limit (1..20)",
          },
          cursor: { type: "string", description: "Pagination cursor" },
        },
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        const input = raw === undefined || raw === null ? {} : raw;
        if (!isRecord(input)) {
          return { content: "ERR USAGE expected object input" };
        }
        const keyErr = checkAllowedKeys(input, [
          "session",
          "message",
          "limit",
          "cursor",
        ]);
        if (keyErr) return { content: keyErr };
        const session = resolveSessionArg(
          input.session,
          options.defaultSession,
        );
        if (!session.ok) return { content: session.error };
        if (input.message !== undefined) {
          if (input.limit !== undefined || input.cursor !== undefined) {
            return {
              content:
                "ERR USAGE message cannot be combined with limit or cursor",
            };
          }
          const msg = validateString(input.message, "message", 64, false);
          if (!msg.ok) return { content: msg.error };
          return await execCli(
            ["inbox", "show", msg.value, "--session", session.value],
            context,
          );
        }
        const argv = ["inbox", "--session", session.value];
        if (input.limit !== undefined) {
          const limit = validateInt(input.limit, "limit", 1, 20);
          if (!limit.ok) return { content: limit.error };
          argv.push("--limit", String(limit.value));
        }
        if (input.cursor !== undefined) {
          const cursor = validateString(input.cursor, "cursor", 128);
          if (!cursor.ok) return { content: cursor.error };
          argv.push("--cursor", cursor.value);
        }
        return await execCli(argv, context);
      },
    },
    {
      name: "bk_inbox_ack",
      description: "Acknowledge a BitDesk inbox message.",
      input: {
        type: "object",
        properties: {
          message: { type: "string", description: "Message ID (e.g. M-1)" },
          session: {
            type: "string",
            description: "Session ID (defaults to BITDESK_SESSION)",
          },
        },
        required: ["message"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, ["message", "session"]);
        if (keyErr) return { content: keyErr };
        const msg = validateString(raw.message, "message", 64, false);
        if (!msg.ok) return { content: msg.error };
        const session = resolveSessionArg(raw.session, options.defaultSession);
        if (!session.ok) return { content: session.error };
        return await execCli(
          ["inbox", "ack", msg.value, "--session", session.value],
          context,
        );
      },
    },
    {
      name: "bk_message_send",
      description: "Send a compact plain-text message to another session.",
      input: {
        type: "object",
        properties: {
          to: { type: "string", description: "Recipient session ID" },
          text: { type: "string", description: "Message body (<=16000 chars)" },
          session: {
            type: "string",
            description: "Sender session ID (defaults to BITDESK_SESSION)",
          },
          task: { type: "string", description: "Optional task ID" },
          key: { type: "string", description: "Optional idempotency key" },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, [
          "to",
          "text",
          "session",
          "task",
          "key",
        ]);
        if (keyErr) return { content: keyErr };
        const to = validateString(raw.to, "to", 128);
        if (!to.ok) return { content: to.error };
        const text = validateString(raw.text, "text", 16_000);
        if (!text.ok) return { content: text.error };
        const session = resolveSessionArg(raw.session, options.defaultSession);
        if (!session.ok) return { content: session.error };
        const argv = [
          "message",
          "send",
          "--to",
          to.value,
          "--text",
          text.value,
          "--session",
          session.value,
        ];
        if (raw.task !== undefined) {
          const task = validateString(raw.task, "task", 128);
          if (!task.ok) return { content: task.error };
          argv.push("--task", task.value);
        }
        if (raw.key !== undefined) {
          const key = validateString(raw.key, "key", 120);
          if (!key.ok) return { content: key.error };
          argv.push("--key", key.value);
        }
        return await execCli(argv, context);
      },
    },
    {
      name: "bk_work_submit",
      description:
        "Submit a clean Git work snapshot for BitDesk contract verification.",
      input: {
        type: "object",
        properties: {
          task: { type: "string", description: "Task ID" },
          summary: { type: "string", description: "Concise work summary" },
          ifVersion: {
            type: "integer",
            minimum: 0,
            description: "Expected task version (--if-version)",
          },
          session: {
            type: "string",
            description: "Builder session ID (defaults to BITDESK_SESSION)",
          },
          worktree: {
            type: "string",
            description: "Optional linked worktree path",
          },
          key: { type: "string", description: "Optional idempotency key" },
        },
        required: ["task", "summary", "ifVersion"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, [
          "task",
          "summary",
          "ifVersion",
          "session",
          "worktree",
          "key",
        ]);
        if (keyErr) return { content: keyErr };
        const task = validateString(raw.task, "task", 128, false);
        if (!task.ok) return { content: task.error };
        const summary = validateString(raw.summary, "summary", 2000);
        if (!summary.ok) return { content: summary.error };
        const ifVersion = validateInt(
          raw.ifVersion,
          "ifVersion",
          0,
          Number.MAX_SAFE_INTEGER,
        );
        if (!ifVersion.ok) return { content: ifVersion.error };
        const session = resolveSessionArg(raw.session, options.defaultSession);
        if (!session.ok) return { content: session.error };
        const argv = [
          "work",
          "submit",
          task.value,
          "--summary",
          summary.value,
          "--if-version",
          String(ifVersion.value),
          "--session",
          session.value,
        ];
        if (raw.worktree !== undefined) {
          const wt = validateString(raw.worktree, "worktree", 1024);
          if (!wt.ok) return { content: wt.error };
          argv.push("--worktree", wt.value);
        }
        if (raw.key !== undefined) {
          const key = validateString(raw.key, "key", 120);
          if (!key.ok) return { content: key.error };
          argv.push("--key", key.value);
        }
        return await execCli(argv, context);
      },
    },
    {
      name: "bk_check_run",
      description:
        "Execute acceptance checks for a verifying BitDesk task in a detached clean worktree.",
      input: {
        type: "object",
        properties: {
          task: { type: "string", description: "Task ID" },
          check: {
            type: "string",
            description: "Single check key (mutually exclusive with all)",
          },
          all: {
            type: "boolean",
            description: "Run all pending/failed checks",
          },
          session: {
            type: "string",
            description: "Caller session ID (defaults to BITDESK_SESSION)",
          },
        },
        required: ["task"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, [
          "task",
          "check",
          "all",
          "session",
        ]);
        if (keyErr) return { content: keyErr };
        const task = validateString(raw.task, "task", 128, false);
        if (!task.ok) return { content: task.error };
        if (raw.all !== undefined && typeof raw.all !== "boolean") {
          return { content: "ERR USAGE all must be a boolean" };
        }
        const hasCheck = raw.check !== undefined;
        const hasAll = raw.all === true;
        if ((hasCheck ? 1 : 0) + (hasAll ? 1 : 0) !== 1) {
          return {
            content: "ERR USAGE pass either check or all=true, not both",
          };
        }
        const argv = ["check", "run", task.value];
        if (hasAll) {
          argv.push("--all");
        } else {
          const checkKey = validateString(raw.check, "check", 64);
          if (!checkKey.ok) return { content: checkKey.error };
          argv.push("--check", checkKey.value);
        }
        const sessionArg =
          raw.session !== undefined
            ? validateString(raw.session, "session", 128)
            : options.defaultSession
              ? validateString(options.defaultSession, "session", 128)
              : undefined;
        if (sessionArg) {
          if (!sessionArg.ok) return { content: sessionArg.error };
          argv.push("--session", sessionArg.value);
        }
        return await execCli(
          argv,
          context,
          options.timeoutMs ?? CHECK_RUN_TIMEOUT_MS,
        );
      },
    },
    {
      name: "bk_review_show",
      description:
        "Show compact review summary for a BitDesk work or plan artifact.",
      input: {
        type: "object",
        properties: {
          artifactId: {
            type: "string",
            description: "Artifact ID (W-... or PL-...)",
          },
          session: {
            type: "string",
            description: "Optional judge session ID",
          },
        },
        required: ["artifactId"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw, context) => {
        if (!isRecord(raw))
          return { content: "ERR USAGE expected object input" };
        const keyErr = checkAllowedKeys(raw, ["artifactId", "session"]);
        if (keyErr) return { content: keyErr };
        const artifactId = validateString(
          raw.artifactId,
          "artifactId",
          128,
          false,
        );
        if (!artifactId.ok) return { content: artifactId.error };
        const argv = ["review", "show", artifactId.value];
        if (raw.session !== undefined) {
          const session = validateString(raw.session, "session", 128);
          if (!session.ok) return { content: session.error };
          argv.push("--session", session.value);
        } else if (options.defaultSession) {
          argv.push("--session", options.defaultSession);
        }
        return await execCli(argv, context);
      },
    },
  ];
}

export async function setupBitDeskPlugin(
  ctx: PluginHost,
  options: BitDeskPluginOptions = {},
): Promise<() => void> {
  const cleanups: Array<() => void> = [];
  const track = (reg: Disposable | undefined): void => {
    if (reg?.dispose) {
      const disposeFn = reg.dispose.bind(reg);
      cleanups.push(() => {
        disposeFn();
      });
    }
  };

  const tools = buildToolDefinitions(ctx, options);

  if (typeof ctx?.tool?.transform === "function") {
    track(
      await ctx.tool.transform((draft) => {
        for (const tool of tools) {
          draft.add(tool);
        }
      }),
    );
  } else if (typeof ctx?.tool?.register === "function") {
    for (const tool of tools) {
      track(await ctx.tool.register(tool));
    }
  } else {
    console.warn(
      "[bitdesk] host tool.transform/register unavailable; tools not registered",
    );
  }

  if (typeof ctx?.tool?.hook === "function") {
    track(
      await ctx.tool.hook("execute.after", (event: ToolAfterEvent) => {
        try {
          shapeToolEvent(event, options.shapeOptions);
        } catch {
          /* shaping never breaks a tool call */
        }
      }),
    );
  } else {
    console.warn(
      "[bitdesk] host tool.hook unavailable; execute.after shaping disabled",
    );
  }

  if (typeof ctx?.session?.hook === "function") {
    track(
      await ctx.session.hook("context", async (event: unknown) => {
        try {
          // Pure read-only guard: never mutates tool role messages and never
          // injects dynamic Date.now() timestamps into cached prefix prompts.
          inspectContextSafely(event);
          const sessionId =
            options.defaultSession ??
            process.env.BITDESK_SESSION?.trim() ??
            undefined;
          if (sessionId && options.getUnreadInboxSummary) {
            const summary = await options.getUnreadInboxSummary(sessionId);
            if (summary) {
              appendUnreadInboxTailNotice(event, summary);
            }
          }
        } catch {
          /* guard never breaks session context */
        }
      }),
    );
  }

  return () => {
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        /* cleanup never throws */
      }
    }
  };
}

export default {
  id: "bitdesk",
  async setup(ctx: PluginHost): Promise<() => void> {
    return await setupBitDeskPlugin(ctx);
  },
};
