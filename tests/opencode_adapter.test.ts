import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pluginDefault, {
  setupBitDeskPlugin,
  type CliExecOptions,
  type CliExecResult,
  type Disposable,
  type PluginHost,
  type ToolDefinition,
} from "../adapters/opencode/index.ts";
import {
  appendUnreadInboxTailNotice,
  assertCachedPrefixStable,
  assertToolMessagesUntouched,
  collapseCarriageReturns,
  containsDynamicTimestampPattern,
  isToolRoleMessage,
  redactSecrets,
  shapeToolText,
  snapshotMessages,
  truncateHeadTail,
  type HostMessage,
  type ToolAfterEvent,
} from "../adapters/opencode/shaping.ts";
import { dispatch } from "../src/cli.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test("shaping collapses CR, redacts secrets before spill/truncation, and applies 1/3+2/3 truncation", () => {
  const spillDir = join(makeTempDir("bitdesk-oc-spill-"), "spills");
  expect(collapseCarriageReturns("0%\r50%\r100% done\r\nnext\rfinal")).toBe(
    "100% done\nfinal",
  );

  const secretRaw = [
    "START_MARKER",
    "Authorization: Bearer abcdef1234567890",
    "Basic dXNlcjpwYXNzMTIzNA==",
    "openai=sk-proj-1234567890abcdef",
    "github=ghp_1234567890abcdef123456",
    "ghpat=github_pat_1234567890abcdefghij",
    "slack=xoxb-123456-abcdef-123456",
    "aws=AKIA1234567890ABCDEF",
    "gcp=AIza1234567890abcdefGHIJ",
    "API_KEY=supersecretvalue123",
    "url=https://alice:hunter2@example.com/repo.git",
    "0%\r25%\r100% progress",
    "A".repeat(400),
    "END_MARKER",
  ].join("\n");

  const res1 = shapeToolText(secretRaw, { maxChars: 260, spillDir });
  const res2 = shapeToolText(secretRaw, { maxChars: 260, spillDir });

  expect(res1.spilled).toBe(true);
  expect(res1.spillPath).toBeDefined();
  expect(res2.spillPath).toBeDefined();
  // Collision-free unique spill files
  expect(res1.spillPath).not.toBe(res2.spillPath);
  expect(res1.text.length).toBeLessThanOrEqual(260);
  expect(res1.text.startsWith("START_MARKER")).toBe(true);
  expect(res1.text.endsWith("END_MARKER")).toBe(true);
  expect(res1.text).toContain("chars cut; sha256=");

  // Verify 1/3 head + 2/3 tail split ratio
  const sample = `${"H".repeat(300)}${"T".repeat(600)}`;
  const truncated = truncateHeadTail(sample, 300);
  const markerStart = truncated.indexOf("\n[");
  const markerEnd = truncated.indexOf("]\n") + 2;
  const headPart = truncated.slice(0, markerStart);
  const tailPart = truncated.slice(markerEnd);
  expect(tailPart.length).toBeGreaterThan(headPart.length);
  expect(Math.abs(headPart.length * 2 - tailPart.length)).toBeLessThanOrEqual(
    4,
  );

  // Spill file and directory permissions (0700 / 0600) and zero unredacted secrets
  expect(statSync(spillDir).mode & 0o777).toBe(0o700);
  expect(statSync(res1.spillPath!).mode & 0o777).toBe(0o600);
  const spilled = readFileSync(res1.spillPath!, "utf8");
  for (const leak of [
    "abcdef1234567890",
    "dXNlcjpwYXNzMTIzNA==",
    "sk-proj-1234567890abcdef",
    "ghp_1234567890abcdef123456",
    "github_pat_1234567890abcdefghij",
    "xoxb-123456-abcdef-123456",
    "AKIA1234567890ABCDEF",
    "AIza1234567890abcdefGHIJ",
    "supersecretvalue123",
    "hunter2",
  ]) {
    expect(spilled).not.toContain(leak);
    expect(res1.text).not.toContain(leak);
  }
  expect(spilled).toContain("[REDACTED:BEARER]");
  expect(spilled).toContain("[REDACTED:SK_KEY]");
  expect(spilled).toContain("[REDACTED:GITHUB_TOKEN]");
  expect(spilled).toContain("[REDACTED:API_KEY]");
  expect(spilled).toContain("[REDACTED:URL_AUTH]");
  expect(spilled).toContain("100% progress");
  expect(spilled).not.toContain("0%\r");

  // Clean redactSecrets directly
  expect(redactSecrets("PASSWORD='my secret'")).toBe(
    "PASSWORD=[REDACTED:PASSWORD]",
  );
});

test("mock V2 host registers bk_* tools, shapes execute.after, guards tool/prefix messages, and disposes cleanly", async () => {
  const spillDir = join(makeTempDir("bitdesk-oc-mock-"), "spills");
  const registeredTools: ToolDefinition[] = [];
  const toolHooks = new Map<string, (event: ToolAfterEvent) => unknown>();
  const sessionHooks = new Map<string, (event: unknown) => unknown>();
  const disposed: string[] = [];
  const recordedCalls: Array<{ argv: string[]; opts: CliExecOptions }> = [];

  const mockHost: PluginHost = {
    location: { directory: "/tmp/mock-workspace" },
    tool: {
      transform: (fn) => {
        fn({
          add(tool) {
            registeredTools.push(tool);
          },
        });
        return Promise.resolve({
          dispose() {
            disposed.push("tool.transform");
          },
        });
      },
      hook: (name, fn) => {
        toolHooks.set(name, fn);
        return Promise.resolve({
          dispose() {
            disposed.push(`tool.hook:${name}`);
          },
        });
      },
    },
    session: {
      hook: (name, fn) => {
        sessionHooks.set(name, fn);
        return Promise.resolve({
          dispose() {
            disposed.push(`session.hook:${name}`);
          },
        });
      },
    },
  };

  const mockRunner = (
    argv: string[],
    opts: CliExecOptions,
  ): Promise<CliExecResult> => {
    recordedCalls.push({ argv, opts });
    return Promise.resolve({
      exitCode: 0,
      stdout: `OK argv=${JSON.stringify(argv)}`,
      stderr: "",
    });
  };

  expect(pluginDefault.id).toBe("bitdesk");
  const dispose = await setupBitDeskPlugin(mockHost, {
    runner: mockRunner,
    shapeOptions: { maxChars: 300, spillDir },
  });

  expect(registeredTools.map((t) => t.name)).toEqual([
    "bk_next",
    "bk_inbox",
    "bk_inbox_ack",
    "bk_message_send",
    "bk_work_submit",
    "bk_check_run",
    "bk_review_show",
  ]);

  // Verify shell metacharacters are passed verbatim in argv (never shell-interpolated)
  const sendTool = registeredTools.find((t) => t.name === "bk_message_send")!;
  const markerFile = join(makeTempDir("bitdesk-no-shell-"), "pwned");
  const payload = `hi $(touch ${markerFile}) ; echo PWNED | cat`;
  const sendOut = await sendTool.execute(
    { to: "S-2", text: payload, session: "S-1", task: "T-1" },
    {},
  );
  expect(existsSync(markerFile)).toBe(false);
  expect(recordedCalls[0]?.argv).toEqual([
    "message",
    "send",
    "--to",
    "S-2",
    "--text",
    payload,
    "--session",
    "S-1",
    "--task",
    "T-1",
  ]);
  expect(sendOut.content).toContain("OK argv=");

  // Runtime validation rejects unknown keys, flag injection, and invalid check/all combinations
  expect(
    (await sendTool.execute({ to: "S-2", text: "x", extra: 1 }, {})).content,
  ).toContain("ERR USAGE unexpected field extra");
  const nextTool = registeredTools.find((t) => t.name === "bk_next")!;
  expect(
    (await nextTool.execute({ task: "--evil", session: "S-1" }, {})).content,
  ).toContain("ERR INVALID_INPUT task cannot start with '-'");
  const checkTool = registeredTools.find((t) => t.name === "bk_check_run")!;
  expect(
    (await checkTool.execute({ task: "T-1", check: "C-1", all: true }, {}))
      .content,
  ).toContain("ERR USAGE");

  // Verify execute.after hook shapes \r, 1/3+2/3 truncation, secret redaction, and unique spills
  const afterHook = toolHooks.get("execute.after");
  expect(afterHook).toBeDefined();
  const longOutput = `HEAD_LINE\n0%\r100% done\nTOKEN=secret_abc_123\n${"X".repeat(600)}\nTAIL_LINE`;
  const event1: ToolAfterEvent = {
    tool: "shell",
    id: "call-1",
    result: { output: longOutput },
  };
  const event2: ToolAfterEvent = {
    tool: "shell",
    id: "call-1",
    result: {
      content: [
        { type: "text", text: longOutput },
        { type: "file", mime: "image/png" },
      ],
      input: { path: "shot.png" },
    },
    input: { path: "shot.png" },
  };
  afterHook!(event1);
  afterHook!(event2);

  const shaped1 = (event1.result as { output: string }).output;
  expect(shaped1.length).toBeLessThanOrEqual(300);
  expect(shaped1).not.toContain("secret_abc_123");
  expect(shaped1).toContain("HEAD_LINE");
  expect(shaped1).toContain("TAIL_LINE");
  const spillFiles = readdirSync(spillDir);
  expect(spillFiles.length).toBe(2);

  const shapedContent = (
    event2.result as {
      content: Array<{ type: string; text?: string; name?: string }>;
    }
  ).content;
  expect(shapedContent[0]?.text).toBe("Image: shot.png");

  // Verify session.hook("context") never touches tool messages or injects Date.now() into cached prefix
  const contextHook = sessionHooks.get("context");
  expect(contextHook).toBeDefined();
  const baseMessages = (): HostMessage[] => [
    { role: "system", content: [{ type: "text", text: "System rules v1" }] },
    {
      role: "user",
      info: { role: "user", time: { created: 1700000000000 } },
      content: [{ type: "text", text: "Initial request" }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Calling tool" }],
    },
    {
      role: "tool",
      info: { role: "tool", type: "tool-result" },
      content: [{ type: "tool-result", result: { type: "text", text: "ok" } }],
    },
    {
      role: "user",
      info: { role: "user", time: { created: 1700000005000 } },
      content: [{ type: "text", text: "Follow-up" }],
    },
  ];

  const run1 = baseMessages();
  const run1Before = snapshotMessages(run1);
  contextHook!({ messages: run1 });
  assertToolMessagesUntouched(run1Before, run1);
  assertCachedPrefixStable(run1Before, run1);
  expect(isToolRoleMessage(run1[3]!)).toBe(true);
  expect(containsDynamicTimestampPattern("System rules v1")).toBe(false);

  // Repeated invocation produces identical cached prefix bytes
  const run2 = baseMessages();
  contextHook!({ messages: run2 });
  expect(snapshotMessages(run1).slice(0, 4)).toEqual(
    snapshotMessages(run2).slice(0, 4),
  );

  // Cleanup dispose invokes all registered hooks cleanly
  dispose();
  expect(disposed).toEqual([
    "tool.transform",
    "tool.hook:execute.after",
    "session.hook:context",
  ]);
  // Idempotent second dispose call does not throw
  dispose();

  // Also check fallback tool.register host compatibility
  const fallbackRegistered: string[] = [];
  const fallbackDispose = await setupBitDeskPlugin(
    {
      tool: {
        register: (tool): Promise<Disposable> => {
          fallbackRegistered.push(tool.name);
          return Promise.resolve({
            dispose() {
              fallbackRegistered.push(`disposed:${tool.name}`);
            },
          });
        },
      },
    },
    { runner: mockRunner },
  );
  expect(fallbackRegistered.length).toBe(7);
  fallbackDispose();
  expect(fallbackRegistered.length).toBe(14);
});

test("bk_* tools execute real BitDesk CLI end-to-end without shell interpolation", async () => {
  const root = makeTempDir("bitdesk-oc-e2e-");
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });

  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Adapter Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "adapter@example.com",
  ]);
  writeFileSync(join(repo, "README.md"), "initial\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);

  dispatch(["init"], home);
  const projOut = dispatch(
    ["lead", "project", "add", repo, "--name", "demo"],
    home,
  );
  const projId = /project=(\S+)/.exec(projOut)![1]!;
  const builderAgent = /agent=(\S+)/.exec(
    dispatch(
      ["agent", "register", "--name", "builder", "--provider", "test"],
      home,
    ),
  )![1]!;
  const judgeAgent = /agent=(\S+)/.exec(
    dispatch(
      ["agent", "register", "--name", "judge", "--provider", "test"],
      home,
    ),
  )![1]!;
  const builderSess = /session=(\S+)/.exec(
    dispatch(["session", "start", "--agent", builderAgent], home),
  )![1]!;
  const judgeSess = /session=(\S+)/.exec(
    dispatch(["session", "start", "--agent", judgeAgent], home),
  )![1]!;

  const taskId = /task=(\S+)/.exec(
    dispatch(
      [
        "lead",
        "task",
        "new",
        "--project",
        projId,
        "--title",
        "Fix bug",
        "--goal",
        "Pass smoke check",
        "--lane",
        "patch",
      ],
      home,
    ),
  )![1]!;

  dispatch(
    [
      "lead",
      "task",
      "assign",
      taskId,
      "--to",
      builderSess,
      "--role",
      "builder",
      "--if-version",
      "0",
    ],
    home,
  );
  dispatch(
    [
      "lead",
      "task",
      "claim",
      taskId,
      "--role",
      "builder",
      "--session",
      builderSess,
    ],
    home,
  );
  dispatch(
    [
      "lead",
      "task",
      "assign",
      taskId,
      "--to",
      judgeSess,
      "--role",
      "judge",
      "--if-version",
      "2",
    ],
    home,
  );
  dispatch(
    [
      "lead",
      "task",
      "claim",
      taskId,
      "--role",
      "judge",
      "--session",
      judgeSess,
    ],
    home,
  );
  dispatch(["lead", "contract", "start", taskId], home);
  dispatch(
    [
      "lead",
      "contract",
      "req",
      "add",
      taskId,
      "--key",
      "R-1",
      "--title",
      "Echo ok",
      "--text",
      "Must pass bun -e",
      "--if-draft-version",
      "0",
    ],
    home,
  );
  dispatch(
    [
      "lead",
      "contract",
      "check",
      "add",
      taskId,
      "--key",
      "C-1",
      "--title",
      "Verify file",
      "--reqs",
      "R-1",
      "--if-draft-version",
      "1",
      "--",
      "test",
      "-f",
      "fix.txt",
    ],
    home,
  );
  dispatch(
    [
      "lead",
      "contract",
      "seal",
      taskId,
      "--if-draft-version",
      "2",
      "--if-version",
      "4",
    ],
    home,
  );

  // Commit clean work for submission
  writeFileSync(join(repo, "fix.txt"), "fixed\n");
  execFileSync("git", ["-C", repo, "add", "fix.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "add fix"]);

  const tools = new Map<string, ToolDefinition>();
  const dispose = await setupBitDeskPlugin(
    {
      location: { directory: repo },
      tool: {
        transform: (fn) => {
          fn({
            add(t) {
              tools.set(t.name, t);
            },
          });
          return Promise.resolve({});
        },
      },
    },
    { home },
  );

  try {
    const nextRes = await tools
      .get("bk_next")!
      .execute({ task: taskId, session: builderSess }, {});
    expect(nextRes.content).toContain(`TASK ${taskId} stage=building`);

    const sendRes = await tools.get("bk_message_send")!.execute(
      {
        to: judgeSess,
        text: "Submitting $(should_not_run) clean fix",
        session: builderSess,
        task: taskId,
      },
      {},
    );
    expect(sendRes.content).toContain("OK message=M-");
    const msgId = /message=(M-\d+)/.exec(sendRes.content)![1]!;

    const inboxRes = await tools
      .get("bk_inbox")!
      .execute({ session: judgeSess }, {});
    expect(inboxRes.content).toContain(msgId);
    expect(inboxRes.content).toContain("$(should_not_run)");

    const ackRes = await tools
      .get("bk_inbox_ack")!
      .execute({ message: msgId, session: judgeSess }, {});
    expect(ackRes.content).toBe(`OK message=${msgId} status=acked`);

    const submitRes = await tools.get("bk_work_submit")!.execute(
      {
        task: taskId,
        summary: "Added fix.txt `not_shell`",
        ifVersion: 5,
        session: builderSess,
      },
      {},
    );
    expect(submitRes.content).toContain("OK work=");
    const workId = /work=(\S+)/.exec(submitRes.content)![1]!;

    const checkRes = await tools
      .get("bk_check_run")!
      .execute({ task: taskId, all: true, session: builderSess }, {});
    expect(checkRes.content).toContain("passed=1 failed=0 stage=work_review");

    const reviewRes = await tools
      .get("bk_review_show")!
      .execute({ artifactId: workId, session: judgeSess }, {});
    expect(reviewRes.content).toContain(`ARTIFACT ${workId} kind=work`);
    expect(reviewRes.content).toContain("checks=1/1");
  } finally {
    dispose();
  }
}, 20_000);

test("isolated OpenCode v2.6.7 loads adapters/opencode/index.ts without touching ~/.config/opencode", async () => {
  const opencodeBin = join(homedir(), ".opencode/bin/opencode");
  expect(existsSync(opencodeBin)).toBe(true);

  const realConfigDir = join(homedir(), ".config/opencode");
  const realConfigFile = join(realConfigDir, "opencode.json");
  const beforeConfigMtime = existsSync(realConfigFile)
    ? statSync(realConfigFile).mtimeMs
    : null;
  const beforeConfigEntries = existsSync(realConfigDir)
    ? readdirSync(realConfigDir).sort()
    : null;

  const isoRoot = makeTempDir("bitdesk-oc-v267-");
  const isoHome = join(isoRoot, "home");
  const xdgConfig = join(isoRoot, "xdg_config");
  const xdgData = join(isoRoot, "xdg_data");
  const xdgState = join(isoRoot, "xdg_state");
  const xdgCache = join(isoRoot, "xdg_cache");
  const workDir = join(isoRoot, "work");
  const bitdeskHome = join(isoRoot, "bk_home");
  mkdirSync(isoHome, { recursive: true });
  mkdirSync(join(xdgConfig, "opencode"), { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgState, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const adapterDir = resolve(import.meta.dir, "../adapters/opencode");
  writeFileSync(
    join(xdgConfig, "opencode/opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [`file://${adapterDir}`],
      },
      null,
      2,
    ),
  );

  const bunDir = join(homedir(), ".bun/bin");
  const child = spawn(
    opencodeBin,
    [
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
      "--print-logs",
      "--log-level",
      "info",
    ],
    {
      shell: false,
      cwd: workDir,
      env: {
        ...process.env,
        HOME: isoHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        BITDESK_HOME: bitdeskHome,
        BITDESK_BUN_BIN: process.execPath,
        PATH: `${bunDir}:${process.env.PATH ?? ""}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let logs = "";
  child.stdout?.on("data", (d: Buffer) => {
    logs += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    logs += d.toString("utf8");
  });

  try {
    let url = "";
    let password = "";
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const urlMatch = /http:\/\/127\.0\.0\.1:\d+/.exec(logs);
      const passMatch = /server password (\S+)/.exec(logs);
      if (urlMatch && passMatch) {
        url = urlMatch[0];
        password = passMatch[1]!;
        break;
      }
      await Bun.sleep(50);
    }
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(password.length).toBeGreaterThan(0);

    const auth = Buffer.from(`opencode:${password}`).toString("base64");
    const resp = await fetch(`${url}/api/agent`, {
      headers: {
        Authorization: `Basic ${auth}`,
        "x-opencode-directory": workDir,
      },
    });
    expect(resp.status).toBe(200);

    // Wait briefly for plugin load log entry
    const loadDeadline = Date.now() + 3000;
    while (Date.now() < loadDeadline && !logs.includes("loading plugin")) {
      await Bun.sleep(50);
    }
    await Bun.sleep(150);

    expect(logs).toContain(`entrypoint=file://${adapterDir}/index.ts`);
    expect(logs).not.toContain("configured plugin path must be a directory");
    expect(logs).not.toContain("level=ERROR");
    expect(logs).not.toContain(
      "[bitdesk] host tool.transform/register unavailable",
    );
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        resolveExit();
      }, 2000);
      child.once("close", () => {
        clearTimeout(killTimer);
        resolveExit();
      });
    });

    // Assert real ~/.config/opencode was completely untouched
    if (beforeConfigMtime !== null) {
      expect(statSync(realConfigFile).mtimeMs).toBe(beforeConfigMtime);
    }
    if (beforeConfigEntries !== null) {
      expect(readdirSync(realConfigDir).sort()).toEqual(beforeConfigEntries);
    }
  }
}, 15_000);

test("unread inbox tail notice preserves system prompt, cached prefix, and tool messages", async () => {
  const messages = [
    { role: "system", text: "You are a helpful agent." },
    { role: "user", text: "First question" },
    { role: "assistant", text: "First answer" },
    { role: "tool", text: "tool output stays untouched" },
    { role: "user", text: "Latest user prompt" },
  ];
  const beforeSnapshots = messages.map((m) => JSON.stringify(m));

  // Empty inbox -> injects nothing, prefix & tail unchanged.
  let unread: string | null = null;
  let contextHandler: ((ev: unknown) => Promise<void> | void) | undefined;
  const host: PluginHost = {
    tool: {
      transform: () => Promise.resolve({ dispose: () => {} }),
      hook: () => Promise.resolve({ dispose: () => {} }),
    },
    session: {
      hook: (_name, fn) => {
        contextHandler = fn as (ev: unknown) => Promise<void> | void;
        return Promise.resolve({ dispose: () => {} });
      },
    },
  };
  await setupBitDeskPlugin(host, {
    defaultSession: "S-test",
    getUnreadInboxSummary: () => unread,
  });

  await contextHandler!({ messages });
  expect(messages.map((m) => JSON.stringify(m))).toEqual(beforeSnapshots);

  // Unread message -> appends 1-line notice strictly to last user message tail.
  unread = "[bitdesk] 1 unread inbox message(s) — call bk_inbox";
  await contextHandler!({ messages });
  assertToolMessagesUntouched(beforeSnapshots, messages);
  assertCachedPrefixStable(beforeSnapshots, messages);
  expect(messages[0]!.text).toBe("You are a helpful agent.");
  expect(messages[4]!.text).toBe(
    "Latest user prompt\n\n[bitdesk] 1 unread inbox message(s) — call bk_inbox",
  );
  // Idempotent on repeat calls for same message.
  expect(appendUnreadInboxTailNotice({ messages }, unread)).toBe(false);
});
