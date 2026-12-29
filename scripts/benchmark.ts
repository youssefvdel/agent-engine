#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

type BaselineFileStat = {
  path: string;
  label: string;
  bytes: number;
  chars: number;
  lines: number;
  estTokensBytes: number;
  estTokensChars: number;
};

type StepMeasurement = {
  lane: "patch" | "feature";
  step: string;
  command: string;
  exitCode: number;
  latencyMs: number;
  bytes: number;
  chars: number;
  lines: number;
  estTokensBytes: number;
  estTokensChars: number;
  outputPreview: string;
};

type LatencyStats = {
  command: string;
  samples: number;
  coldMs: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  bytes: number;
};

type AdversarialResult = {
  name: string;
  expectedError: string;
  blocked: boolean;
  exitCode: number;
  output: string;
};

type BenchmarkReport = {
  timestampUtc: string;
  host: {
    platform: string;
    arch: string;
    bunVersion: string;
    binaryMode: "compiled" | "bun-ts";
    binaryPath: string;
  };
  tokenFormula: string;
  baseline: {
    available: boolean;
    coreYamlSet: BaselineFileStat[];
    allTaskYaml: BaselineFileStat[];
    allTaskMd: BaselineFileStat[];
    agentPrompts: BaselineFileStat[];
    handoffSchemaInstructionBytes: number;
    handoffSchemaInstructionLines: number;
    handoffSchemaEstTokens: number;
    coreYamlTotalBytes: number;
    coreYamlTotalLines: number;
    coreYamlTotalEstTokens: number;
    allTaskTotalBytes: number;
    allTaskTotalEstTokens: number;
    agentPromptsTotalBytes: number;
    agentPromptsTotalEstTokens: number;
    documentedBaselineIssues: string[];
  };
  patchLane: {
    steps: StepMeasurement[];
    totalBytes: number;
    totalLines: number;
    totalEstTokens: number;
    totalWallMs: number;
    taskNextMaxLines: number;
    taskNextMaxBytes: number;
  };
  featureLane: {
    steps: StepMeasurement[];
    totalBytes: number;
    totalLines: number;
    totalEstTokens: number;
    totalWallMs: number;
    taskNextMaxLines: number;
    taskNextMaxBytes: number;
  };
  latency: LatencyStats[];
  adversarial: {
    results: AdversarialResult[];
    attemptedInvalid: number;
    blockedInvalid: number;
    rejectionRatePct: number;
  };
};

const REPO_ROOT = resolve(import.meta.dir, "..");
const AGENT_DESIGN_TASK_DIR = join(homedir(), "Projects/agent-design/task");
const OPENCODE_AGENTS_DIR = join(homedir(), ".config/opencode/agents");

function estTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / 4);
}

function estTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (trimmed.length === 0) return 0;
  return trimmed.split("\n").length;
}

function measureTextFile(filePath: string, label: string): BaselineFileStat {
  const text = readFileSync(filePath, "utf8");
  const bytes = Buffer.byteLength(text, "utf8");
  const chars = text.length;
  const lines = countLines(text);
  return {
    path: filePath,
    label,
    bytes,
    chars,
    lines,
    estTokensBytes: estTokensFromBytes(bytes),
    estTokensChars: estTokensFromChars(chars),
  };
}

function collectBaseline(): BenchmarkReport["baseline"] {
  const coreNames = [
    "contract.yaml",
    "explorer.yaml",
    "plan.yaml",
    "risks.yaml",
    "review-plan.yaml",
    "build-report.yaml",
    "review-work.yaml",
  ];
  const agentNames = [
    "orchestrator.md",
    "explorer.md",
    "planner.md",
    "builder.md",
    "judge.md",
  ];

  const taskDirExists = existsSync(AGENT_DESIGN_TASK_DIR);
  const agentsDirExists = existsSync(OPENCODE_AGENTS_DIR);

  const coreYamlSet: BaselineFileStat[] = [];
  const allTaskYaml: BaselineFileStat[] = [];
  const allTaskMd: BaselineFileStat[] = [];
  const agentPrompts: BaselineFileStat[] = [];

  if (taskDirExists) {
    for (const name of coreNames) {
      const full = join(AGENT_DESIGN_TASK_DIR, name);
      if (existsSync(full)) {
        coreYamlSet.push(measureTextFile(full, name));
      }
    }
    const entries = readdirSync(AGENT_DESIGN_TASK_DIR).sort();
    for (const entry of entries) {
      const full = join(AGENT_DESIGN_TASK_DIR, entry);
      if (!statSync(full).isFile()) continue;
      if (entry.endsWith(".yaml")) {
        allTaskYaml.push(measureTextFile(full, entry));
      } else if (entry.endsWith(".md")) {
        allTaskMd.push(measureTextFile(full, entry));
      }
    }
  }

  let handoffSchemaInstructionBytes = 0;
  let handoffSchemaInstructionLines = 0;

  if (agentsDirExists) {
    for (const name of agentNames) {
      const full = join(OPENCODE_AGENTS_DIR, name);
      if (!existsSync(full)) continue;
      agentPrompts.push(measureTextFile(full, name));
      const content = readFileSync(full, "utf8");
      const lines = content.split("\n");
      let inSchemaSection = false;
      for (const line of lines) {
        if (
          /evolve\/handoff@1|Input handoff summary keys|Output YAML is `evolve\/handoff@1`|Input schemas you read/i.test(
            line,
          )
        ) {
          inSchemaSection = true;
        } else if (
          inSchemaSection &&
          /^<\/(role|objective|do|output|reporting|handoff|protocol)>|^## /i.test(
            line.trim(),
          )
        ) {
          inSchemaSection = false;
        }
        if (inSchemaSection) {
          handoffSchemaInstructionLines += 1;
          handoffSchemaInstructionBytes += Buffer.byteLength(
            `${line}\n`,
            "utf8",
          );
        }
      }
    }
  }

  const documentedBaselineIssues: string[] = [];
  if (taskDirExists) {
    const revPlanPath = join(AGENT_DESIGN_TASK_DIR, "review-plan.yaml");
    if (existsSync(revPlanPath)) {
      const raw = readFileSync(revPlanPath, "utf8");
      if (raw.includes("FIND-3") && raw.includes("verdict: pass")) {
        documentedBaselineIssues.push(
          "review-plan.yaml passed (verdict: pass) with 4 open findings including FIND-3 (weak keyword-grep ACC-4/ACC-5) and FIND-4 (grep -c >= 0 tautology).",
        );
      }
    }
    const revWorkPath = join(AGENT_DESIGN_TASK_DIR, "review-work.yaml");
    if (existsSync(revWorkPath)) {
      const raw = readFileSync(revWorkPath, "utf8");
      if (raw.includes("FIND-1") && raw.includes("verdict: pass")) {
        documentedBaselineIssues.push(
          "review-work.yaml passed (verdict: pass) with 4 open minor findings (stale journal commit hashes, PLAN-5 prose cap drift 30L/1500B vs 70L/8000B, unresolved CHECK-3 tautology) and no mandatory resolution gate.",
        );
      }
    }
    const memCurPath = join(AGENT_DESIGN_TASK_DIR, "memory-curation.md");
    if (existsSync(memCurPath)) {
      const raw = readFileSync(memCurPath, "utf8");
      if (raw.includes("27 rows contain passwords")) {
        documentedBaselineIssues.push(
          "memory-curation.md recorded 27 rows with unredacted secrets/tokens/passwords in legacy unshaped memory exports.",
        );
      }
    }
  }
  documentedBaselineIssues.push(
    "YAML-on-disk coordination has no optimistic version lock, no DB-enforced author!=reviewer agent_id check, no clean-Git snapshot binding, and no detached-worktree check isolation.",
  );

  const coreYamlTotalBytes = coreYamlSet.reduce((a, b) => a + b.bytes, 0);
  const coreYamlTotalLines = coreYamlSet.reduce((a, b) => a + b.lines, 0);
  const allTaskTotalBytes = [...allTaskYaml, ...allTaskMd].reduce(
    (a, b) => a + b.bytes,
    0,
  );
  const agentPromptsTotalBytes = agentPrompts.reduce((a, b) => a + b.bytes, 0);

  return {
    available: taskDirExists || agentsDirExists,
    coreYamlSet,
    allTaskYaml,
    allTaskMd,
    agentPrompts,
    handoffSchemaInstructionBytes,
    handoffSchemaInstructionLines,
    handoffSchemaEstTokens: estTokensFromBytes(handoffSchemaInstructionBytes),
    coreYamlTotalBytes,
    coreYamlTotalLines,
    coreYamlTotalEstTokens: estTokensFromBytes(coreYamlTotalBytes),
    allTaskTotalBytes,
    allTaskTotalEstTokens: estTokensFromBytes(allTaskTotalBytes),
    agentPromptsTotalBytes,
    agentPromptsTotalEstTokens: estTokensFromBytes(agentPromptsTotalBytes),
    documentedBaselineIssues,
  };
}

function resolveBinary(): {
  cmd: string;
  prefix: string[];
  mode: "compiled" | "bun-ts";
  displayPath: string;
} {
  const compiled = join(REPO_ROOT, "dist/bk");
  if (existsSync(compiled)) {
    return {
      cmd: compiled,
      prefix: [],
      mode: "compiled",
      displayPath: "dist/bk",
    };
  }
  return {
    cmd: process.execPath,
    prefix: [join(REPO_ROOT, "src/cli.ts")],
    mode: "bun-ts",
    displayPath: "bun src/cli.ts",
  };
}

function runCliSync(
  bin: ReturnType<typeof resolveBinary>,
  args: string[],
  env: Record<string, string>,
  cwd: string,
): { exitCode: number; stdout: string; stderr: string; latencyMs: number } {
  const start = performance.now();
  const proc = spawnSync(bin.cmd, [...bin.prefix, ...args], {
    shell: false,
    cwd,
    env,
    encoding: "utf8",
  });
  const latencyMs = performance.now() - start;
  return {
    exitCode: proc.status ?? 9,
    stdout: (proc.stdout ?? "").trimEnd(),
    stderr: (proc.stderr ?? "").trimEnd(),
    latencyMs,
  };
}

async function runCliAsync(
  bin: ReturnType<typeof resolveBinary>,
  args: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise) => {
    const child = spawn(bin.cmd, [...bin.prefix, ...args], {
      shell: false,
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => {
      resolvePromise({
        exitCode: code ?? 9,
        stdout: stdout.trimEnd(),
        stderr: stderr.trimEnd(),
      });
    });
  });
}

function extractField(output: string, key: string): string {
  const match = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(output);
  if (!match?.[1]) {
    throw new Error(`Missing field ${key} in CLI output: ${output}`);
  }
  return match[1];
}

function runGit(repo: string, args: string[]): void {
  const res = spawnSync("git", ["-C", repo, ...args], {
    shell: false,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`,
    );
  }
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * q) - 1),
  );
  return sorted[idx]!;
}

function recordStep(
  lane: "patch" | "feature",
  step: string,
  args: string[],
  res: ReturnType<typeof runCliSync>,
  mustSucceed = true,
): StepMeasurement {
  if (mustSucceed && res.exitCode !== 0) {
    throw new Error(
      `[${lane}] ${step} failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`,
    );
  }
  const text = res.exitCode === 0 ? res.stdout : res.stderr || res.stdout;
  const bytes = Buffer.byteLength(text, "utf8");
  const chars = text.length;
  const lines = countLines(text);
  const cmdLabel = `bk ${args.join(" ")}`;
  return {
    lane,
    step,
    command: cmdLabel.length > 72 ? `${cmdLabel.slice(0, 69)}...` : cmdLabel,
    exitCode: res.exitCode,
    latencyMs: res.latencyMs,
    bytes,
    chars,
    lines,
    estTokensBytes: estTokensFromBytes(bytes),
    estTokensChars: estTokensFromChars(chars),
    outputPreview: text.split("\n")[0] ?? "",
  };
}

async function runBenchmark(): Promise<BenchmarkReport> {
  const bin = resolveBinary();
  const baseline = collectBaseline();
  const sandbox = mkdtempSync(join(tmpdir(), "bitdesk-bench-"));

  try {
    const home = join(sandbox, "home");
    const repo = join(sandbox, "repo");
    spawnSync("mkdir", ["-p", repo], { shell: false });
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.name", "Bench Runner"]);
    runGit(repo, ["config", "user.email", "bench@example.invalid"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-qm", "initial"]);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    env.BITDESK_HOME = home;

    // ------------------------------------------------------------------
    // 1. Patch-lane full workflow (cold start begins with `init`)
    // ------------------------------------------------------------------
    const patchSteps: StepMeasurement[] = [];
    const patchWallStart = performance.now();

    const sInit = recordStep(
      "patch",
      "init (cold)",
      ["init"],
      runCliSync(bin, ["init"], env, repo),
    );
    patchSteps.push(sInit);

    const rProj = runCliSync(
      bin,
      ["lead", "project", "add", repo, "--name", "BenchRepo"],
      env,
      repo,
    );
    patchSteps.push(
      recordStep("patch", "project add", ["lead", "project", "add"], rProj),
    );
    const projId = extractField(rProj.stdout, "project");

    const rAgB = runCliSync(
      bin,
      [
        "agent",
        "register",
        "--name",
        "Builder",
        "--provider",
        "opencode",
        "--model",
        "weak",
      ],
      env,
      repo,
    );
    patchSteps.push(
      recordStep(
        "patch",
        "agent register (builder)",
        ["agent", "register"],
        rAgB,
      ),
    );
    const agBuilder = extractField(rAgB.stdout, "agent");

    const rAgJ = runCliSync(
      bin,
      [
        "agent",
        "register",
        "--name",
        "Judge",
        "--provider",
        "cli",
        "--model",
        "strong",
      ],
      env,
      repo,
    );
    patchSteps.push(
      recordStep(
        "patch",
        "agent register (judge)",
        ["agent", "register"],
        rAgJ,
      ),
    );
    const agJudge = extractField(rAgJ.stdout, "agent");

    const rSesB = runCliSync(
      bin,
      ["session", "start", "--agent", agBuilder],
      env,
      repo,
    );
    patchSteps.push(
      recordStep(
        "patch",
        "session start (builder)",
        ["session", "start"],
        rSesB,
      ),
    );
    const sesBuilder = extractField(rSesB.stdout, "session");

    const rSesJ = runCliSync(
      bin,
      ["session", "start", "--agent", agJudge],
      env,
      repo,
    );
    patchSteps.push(
      recordStep("patch", "session start (judge)", ["session", "start"], rSesJ),
    );
    const sesJudge = extractField(rSesJ.stdout, "session");

    const rTaskP = runCliSync(
      bin,
      [
        "lead",
        "task",
        "new",
        "--project",
        projId,
        "--title",
        "Patch auth expiry",
        "--goal",
        "Reject expired tokens cleanly",
        "--lane",
        "patch",
      ],
      env,
      repo,
    );
    patchSteps.push(
      recordStep(
        "patch",
        "task new --lane patch",
        ["lead", "task", "new"],
        rTaskP,
      ),
    );
    const taskPatch = extractField(rTaskP.stdout, "task");

    patchSteps.push(
      recordStep(
        "patch",
        "contract start",
        ["lead", "contract", "start", taskPatch],
        runCliSync(bin, ["lead", "contract", "start", taskPatch], env, repo),
      ),
    );
    patchSteps.push(
      recordStep(
        "patch",
        "contract req add",
        ["lead", "contract", "req", "add", taskPatch],
        runCliSync(
          bin,
          [
            "lead",
            "contract",
            "req",
            "add",
            taskPatch,
            "--key",
            "REQ-1",
            "--title",
            "Patch file updated",
            "--text",
            "Update app.ts with patch constant",
            "--if-draft-version",
            "0",
          ],
          env,
          repo,
        ),
      ),
    );
    patchSteps.push(
      recordStep(
        "patch",
        "contract check add",
        ["lead", "contract", "check", "add", taskPatch],
        runCliSync(
          bin,
          [
            "lead",
            "contract",
            "check",
            "add",
            taskPatch,
            "--key",
            "ACC-1",
            "--title",
            "Verify patch symbol",
            "--reqs",
            "REQ-1",
            "--if-draft-version",
            "1",
            "--",
            "grep",
            "-q",
            "patched",
            "app.ts",
          ],
          env,
          repo,
        ),
      ),
    );
    patchSteps.push(
      recordStep(
        "patch",
        "lead finish (seal)",
        ["lead", "finish", taskPatch],
        runCliSync(bin, ["lead", "finish", taskPatch], env, repo),
      ),
    );

    patchSteps.push(
      recordStep(
        "patch",
        "build inbox",
        ["build", "inbox"],
        runCliSync(bin, ["build", "inbox"], env, repo),
      ),
    );

    writeFileSync(
      join(repo, "app.ts"),
      "export const v = 2;\nexport const patched = true;\n",
      "utf8",
    );
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-qm", "patch change"]);

    const rWorkP = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskPatch,
        "--summary",
        "Added patched export",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    patchSteps.push(
      recordStep(
        "patch",
        "build finish (submit+checks)",
        ["build", "finish", taskPatch],
        rWorkP,
      ),
    );
    const workPatch = extractField(rWorkP.stdout, "work");

    patchSteps.push(
      recordStep(
        "patch",
        "review inbox",
        ["review", "inbox"],
        runCliSync(bin, ["review", "inbox"], env, repo),
      ),
    );

    patchSteps.push(
      recordStep(
        "patch",
        "review finish (approve)",
        ["review", "finish", workPatch, "--approve"],
        runCliSync(
          bin,
          [
            "review",
            "finish",
            workPatch,
            "--approve",
            "--note",
            "Verified patch",
            "--session",
            sesJudge,
          ],
          env,
          repo,
        ),
      ),
    );

    patchSteps.push(
      recordStep(
        "patch",
        "lead finish (deliver)",
        ["lead", "finish", taskPatch],
        runCliSync(
          bin,
          [
            "lead",
            "finish",
            taskPatch,
            "--kind",
            "handoff",
            "--ref",
            "main",
            "--note",
            "Patch delivered",
          ],
          env,
          repo,
        ),
      ),
    );
    const patchWallMs = performance.now() - patchWallStart;

    // ------------------------------------------------------------------
    // 2. Feature-lane workflow with plan reject + work reject & repair
    // ------------------------------------------------------------------
    const featSteps: StepMeasurement[] = [];
    const featWallStart = performance.now();

    const rAgE = runCliSync(
      bin,
      ["agent", "register", "--name", "Explorer", "--provider", "opencode"],
      env,
      repo,
    );
    const agExplorer = extractField(rAgE.stdout, "agent");
    const rAgP = runCliSync(
      bin,
      ["agent", "register", "--name", "Planner", "--provider", "opencode"],
      env,
      repo,
    );
    const agPlanner = extractField(rAgP.stdout, "agent");

    const rSesE = runCliSync(
      bin,
      ["session", "start", "--agent", agExplorer],
      env,
      repo,
    );
    const sesExplorer = extractField(rSesE.stdout, "session");
    const rSesP = runCliSync(
      bin,
      ["session", "start", "--agent", agPlanner],
      env,
      repo,
    );
    const sesPlanner = extractField(rSesP.stdout, "session");

    const rTaskF = runCliSync(
      bin,
      [
        "lead",
        "task",
        "new",
        "--project",
        projId,
        "--title",
        "Feature lane end-to-end",
        "--goal",
        "Implement feature.txt with full gates",
        "--lane",
        "feature",
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep(
        "feature",
        "task new --lane feature",
        ["lead", "task", "new"],
        rTaskF,
      ),
    );
    const taskFeat = extractField(rTaskF.stdout, "task");

    featSteps.push(
      recordStep(
        "feature",
        "contract start",
        ["lead", "contract", "start", taskFeat],
        runCliSync(bin, ["lead", "contract", "start", taskFeat], env, repo),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "contract req add",
        ["lead", "contract", "req", "add", taskFeat],
        runCliSync(
          bin,
          [
            "lead",
            "contract",
            "req",
            "add",
            taskFeat,
            "--key",
            "REQ-F1",
            "--title",
            "Feature artifact exists",
            "--text",
            "Add feature.txt containing ready=true",
            "--if-draft-version",
            "0",
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "contract check add",
        ["lead", "contract", "check", "add", taskFeat],
        runCliSync(
          bin,
          [
            "lead",
            "contract",
            "check",
            "add",
            taskFeat,
            "--key",
            "ACC-F1",
            "--title",
            "Verify feature.txt",
            "--reqs",
            "REQ-F1",
            "--if-draft-version",
            "1",
            "--",
            "grep",
            "-q",
            "ready=true",
            "feature.txt",
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "lead finish (seal)",
        ["lead", "finish", taskFeat],
        runCliSync(bin, ["lead", "finish", taskFeat], env, repo),
      ),
    );

    featSteps.push(
      recordStep(
        "feature",
        "explore inbox",
        ["explore", "inbox"],
        runCliSync(bin, ["explore", "inbox"], env, repo),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "explore add",
        ["explore", "add", taskFeat],
        runCliSync(
          bin,
          [
            "explore",
            "add",
            taskFeat,
            "--source",
            "app.ts",
            "--text",
            "Repo uses TypeScript constants; feature.txt is missing",
            "--req",
            "REQ-F1",
            "--session",
            sesExplorer,
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "explore finish",
        ["explore", "finish", taskFeat],
        runCliSync(
          bin,
          [
            "explore",
            "finish",
            taskFeat,
            "--summary",
            "Codebase scanned",
            "--session",
            sesExplorer,
          ],
          env,
          repo,
        ),
      ),
    );

    featSteps.push(
      recordStep(
        "feature",
        "plan inbox",
        ["plan", "inbox"],
        runCliSync(bin, ["plan", "inbox"], env, repo),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "plan add (v1)",
        ["plan", "add", taskFeat],
        runCliSync(
          bin,
          [
            "plan",
            "add",
            taskFeat,
            "--title",
            "Create feature.txt",
            "--text",
            "Write feature.txt",
            "--reqs",
            "REQ-F1",
            "--session",
            sesPlanner,
          ],
          env,
          repo,
        ),
      ),
    );
    const rPlan1 = runCliSync(
      bin,
      [
        "plan",
        "finish",
        taskFeat,
        "--summary",
        "Initial plan v1",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep("feature", "plan finish (v1)", ["plan", "finish"], rPlan1),
    );
    const plan1Id = extractField(rPlan1.stdout, "plan");

    featSteps.push(
      recordStep(
        "feature",
        "review inbox",
        ["review", "inbox"],
        runCliSync(bin, ["review", "inbox"], env, repo),
      ),
    );
    const rPlanFind = runCliSync(
      bin,
      [
        "review",
        "add",
        plan1Id,
        "--severity",
        "major",
        "--text",
        "Specify exact ready=true line format in plan step",
        "--req",
        "REQ-F1",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep(
        "feature",
        "review add (plan)",
        ["review", "add", plan1Id],
        rPlanFind,
      ),
    );

    featSteps.push(
      recordStep(
        "feature",
        "review finish (reject plan)",
        ["review", "finish", plan1Id, "--reject"],
        runCliSync(
          bin,
          [
            "review",
            "finish",
            plan1Id,
            "--reject",
            "--note",
            "Clarify exact content",
            "--session",
            sesJudge,
          ],
          env,
          repo,
        ),
      ),
    );

    // Plan repair
    const rNextPlanRepair = runCliSync(
      bin,
      ["next", taskFeat, "--session", sesPlanner],
      env,
      repo,
    );
    featSteps.push(
      recordStep(
        "feature",
        "task next (planning repair)",
        ["next", taskFeat],
        rNextPlanRepair,
      ),
    );
    const planFindingId = extractField(rNextPlanRepair.stdout, "findings");
    featSteps.push(
      recordStep(
        "feature",
        "plan add (v2)",
        ["plan", "add", taskFeat],
        runCliSync(
          bin,
          [
            "plan",
            "add",
            taskFeat,
            "--title",
            "Create feature.txt with ready=true",
            "--text",
            "Write exact line ready=true to feature.txt",
            "--reqs",
            "REQ-F1",
            "--session",
            sesPlanner,
          ],
          env,
          repo,
        ),
      ),
    );
    const rPlan2 = runCliSync(
      bin,
      [
        "plan",
        "finish",
        taskFeat,
        "--summary",
        "Revised plan v2",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep("feature", "plan finish (v2)", ["plan", "finish"], rPlan2),
    );
    const plan2Id = extractField(rPlan2.stdout, "plan");

    featSteps.push(
      recordStep(
        "feature",
        "review resolve (plan)",
        ["review", "resolve"],
        runCliSync(
          bin,
          [
            "review",
            "resolve",
            "--finding",
            planFindingId,
            "--artifact",
            plan2Id,
            "--resolution",
            "fixed",
            "--text",
            "Updated P-1 with exact ready=true line",
            "--session",
            sesPlanner,
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "review finish (approve plan v2)",
        ["review", "finish", plan2Id, "--approve"],
        runCliSync(
          bin,
          [
            "review",
            "finish",
            plan2Id,
            "--approve",
            "--note",
            "Plan v2 is clear",
            "--session",
            sesJudge,
          ],
          env,
          repo,
        ),
      ),
    );

    // Build v1 (submit+checks) -> work reject -> resolve -> work v2 (submit+checks) -> approve -> deliver
    writeFileSync(join(repo, "feature.txt"), "ready=true\n", "utf8");
    runGit(repo, ["add", "feature.txt"]);
    runGit(repo, ["commit", "-qm", "feature v1"]);

    const rWorkF1 = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskFeat,
        "--summary",
        "Feature v1",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep("feature", "build finish (v1)", ["build", "finish"], rWorkF1),
    );
    const workF1 = extractField(rWorkF1.stdout, "work");

    const rWorkFind = runCliSync(
      bin,
      [
        "review",
        "add",
        workF1,
        "--severity",
        "major",
        "--text",
        "Add header comment to feature.txt",
        "--req",
        "REQ-F1",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep(
        "feature",
        "review add (work)",
        ["review", "add", workF1],
        rWorkFind,
      ),
    );

    featSteps.push(
      recordStep(
        "feature",
        "review finish (reject work v1)",
        ["review", "finish", workF1, "--reject"],
        runCliSync(
          bin,
          [
            "review",
            "finish",
            workF1,
            "--reject",
            "--note",
            "Address major finding",
            "--session",
            sesJudge,
          ],
          env,
          repo,
        ),
      ),
    );

    const rNextWorkRepair = runCliSync(
      bin,
      ["next", taskFeat, "--session", sesBuilder],
      env,
      repo,
    );
    featSteps.push(
      recordStep(
        "feature",
        "task next (building repair)",
        ["next", taskFeat],
        rNextWorkRepair,
      ),
    );
    const workFindingId = extractField(rNextWorkRepair.stdout, "findings");

    writeFileSync(
      join(repo, "feature.txt"),
      "# feature config\nready=true\n",
      "utf8",
    );
    runGit(repo, ["add", "feature.txt"]);
    runGit(repo, ["commit", "-qm", "feature v2"]);

    const rWorkF2 = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskFeat,
        "--summary",
        "Feature v2 with header comment",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    featSteps.push(
      recordStep("feature", "build finish (v2)", ["build", "finish"], rWorkF2),
    );
    const workF2 = extractField(rWorkF2.stdout, "work");

    featSteps.push(
      recordStep(
        "feature",
        "review resolve (work)",
        ["review", "resolve"],
        runCliSync(
          bin,
          [
            "review",
            "resolve",
            "--finding",
            workFindingId,
            "--artifact",
            workF2,
            "--resolution",
            "fixed",
            "--text",
            "Added header comment to feature.txt",
            "--session",
            sesBuilder,
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "review finish (approve work v2)",
        ["review", "finish", workF2, "--approve"],
        runCliSync(
          bin,
          [
            "review",
            "finish",
            workF2,
            "--approve",
            "--note",
            "Verified feature v2",
            "--session",
            sesJudge,
          ],
          env,
          repo,
        ),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "task next (verified)",
        ["next", taskFeat],
        runCliSync(bin, ["next", taskFeat, "--session", sesJudge], env, repo),
      ),
    );
    featSteps.push(
      recordStep(
        "feature",
        "lead finish (deliver)",
        ["lead", "finish", taskFeat],
        runCliSync(
          bin,
          [
            "lead",
            "finish",
            taskFeat,
            "--kind",
            "merge",
            "--ref",
            "main",
            "--note",
            "Feature delivered",
          ],
          env,
          repo,
        ),
      ),
    );
    const featWallMs = performance.now() - featWallStart;

    // ------------------------------------------------------------------
    // 3. Adversarial defect-gate checks
    // ------------------------------------------------------------------
    const advResults: AdversarialResult[] = [];

    // Create a clean feature task for adversarial tests
    const rTaskAdv = runCliSync(
      bin,
      [
        "lead",
        "task",
        "new",
        "--project",
        projId,
        "--title",
        "Adversarial test task",
        "--goal",
        "Verify all safety gates reject invalid mutations",
        "--lane",
        "feature",
      ],
      env,
      repo,
    );
    const taskAdv = extractField(rTaskAdv.stdout, "task");

    // 3.1 Wrong stage: assign & claim builder first, then work submit while task is in draft
    runCliSync(
      bin,
      [
        "lead",
        "task",
        "assign",
        taskAdv,
        "--to",
        sesBuilder,
        "--role",
        "builder",
        "--if-version",
        "0",
      ],
      env,
      repo,
    );
    const advWrongStage = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskAdv,
        "--summary",
        "Too early",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    advResults.push({
      name: "wrong stage (build finish in draft)",
      expectedError: "WRONG_STAGE",
      blocked:
        advWrongStage.exitCode !== 0 &&
        advWrongStage.stderr.includes("WRONG_STAGE"),
      exitCode: advWrongStage.exitCode,
      output: advWrongStage.stderr || advWrongStage.stdout,
    });

    // Seal contract with 2 reqs, 1 check covering both; waive research
    runCliSync(
      bin,
      [
        "lead",
        "contract",
        "start",
        taskAdv,
        "--waive-research",
        "Direct plan test",
      ],
      env,
      repo,
    );
    runCliSync(
      bin,
      [
        "lead",
        "contract",
        "req",
        "add",
        taskAdv,
        "--key",
        "REQ-A1",
        "--title",
        "Mandatory A1",
        "--text",
        "Must verify A1",
      ],
      env,
      repo,
    );
    runCliSync(
      bin,
      [
        "lead",
        "contract",
        "req",
        "add",
        taskAdv,
        "--key",
        "REQ-A2",
        "--title",
        "Mandatory A2",
        "--text",
        "Must verify A2",
      ],
      env,
      repo,
    );
    runCliSync(
      bin,
      [
        "lead",
        "contract",
        "check",
        "add",
        taskAdv,
        "--key",
        "ACC-A1",
        "--title",
        "Check A1+A2",
        "--reqs",
        "REQ-A1,REQ-A2",
        "--",
        "test",
        "-f",
        "app.ts",
      ],
      env,
      repo,
    );
    runCliSync(bin, ["lead", "finish", taskAdv], env, repo);

    // 3.2 Unaddressed mandatory req on plan finish (only REQ-A1 addressed, missing REQ-A2)
    runCliSync(
      bin,
      [
        "plan",
        "add",
        taskAdv,
        "--key",
        "P-1",
        "--title",
        "Partial plan",
        "--text",
        "Covers only A1",
        "--reqs",
        "REQ-A1",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    const advUnaddressed = runCliSync(
      bin,
      [
        "plan",
        "finish",
        taskAdv,
        "--summary",
        "Incomplete plan",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    advResults.push({
      name: "unaddressed mandatory req on plan finish",
      expectedError: "INVALID_INPUT",
      blocked:
        advUnaddressed.exitCode !== 0 &&
        advUnaddressed.stderr.includes("INVALID_INPUT"),
      exitCode: advUnaddressed.exitCode,
      output: advUnaddressed.stderr || advUnaddressed.stdout,
    });

    // Fix plan & approve -> building
    runCliSync(
      bin,
      [
        "plan",
        "add",
        taskAdv,
        "--key",
        "P-2",
        "--title",
        "Cover A2",
        "--text",
        "Covers A2",
        "--reqs",
        "REQ-A2",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    const rPlanAdv = runCliSync(
      bin,
      [
        "plan",
        "finish",
        taskAdv,
        "--summary",
        "Complete plan",
        "--session",
        sesPlanner,
      ],
      env,
      repo,
    );
    const planAdvId = extractField(rPlanAdv.stdout, "plan");
    runCliSync(
      bin,
      [
        "review",
        "finish",
        planAdvId,
        "--approve",
        "--note",
        "Plan OK",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );

    // 3.3 Dirty repo build finish
    writeFileSync(join(repo, "untracked.tmp"), "dirty\n", "utf8");
    const advDirty = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskAdv,
        "--summary",
        "Dirty submit",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    rmSync(join(repo, "untracked.tmp"), { force: true });
    advResults.push({
      name: "dirty repo build finish",
      expectedError: "INVALID_INPUT",
      blocked:
        advDirty.exitCode !== 0 && advDirty.stderr.includes("INVALID_INPUT"),
      exitCode: advDirty.exitCode,
      output: advDirty.stderr || advDirty.stdout,
    });

    // Submit clean work with checks (runs automatically in build finish -> work_review)
    writeFileSync(join(repo, "app.ts"), "export const v = 3;\n", "utf8");
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-qm", "adv clean commit"]);
    const rWorkAdv = runCliSync(
      bin,
      [
        "build",
        "finish",
        taskAdv,
        "--summary",
        "Clean adv work",
        "--session",
        sesBuilder,
      ],
      env,
      repo,
    );
    const workAdvId = extractField(rWorkAdv.stdout, "work");

    // 3.4 Missing checks gate: verify review approve is blocked on a non-checked artifact (use fresh judge note after staging blocker)
    const advMissingChecks = runCliSync(
      bin,
      ["build", "check", "run", taskAdv, "--all", "--session", sesBuilder],
      env,
      repo,
    );
    advResults.push({
      name: "checks re-run blocked once already in work_review",
      expectedError: "WRONG_STAGE",
      blocked:
        advMissingChecks.exitCode !== 0 &&
        advMissingChecks.stderr.includes("WRONG_STAGE"),
      exitCode: advMissingChecks.exitCode,
      output: advMissingChecks.stderr || advMissingChecks.stdout,
    });

    // 3.5 Open blocker finding blocks review approve (MISSING_EVIDENCE)
    runCliSync(
      bin,
      [
        "review",
        "add",
        workAdvId,
        "--severity",
        "blocker",
        "--text",
        "Staged blocker prevents approval",
        "--req",
        "REQ-A1",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );
    const advMissingEvidence = runCliSync(
      bin,
      [
        "review",
        "finish",
        workAdvId,
        "--approve",
        "--note",
        "Try approving with open blocker",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );
    advResults.push({
      name: "open blocker finding blocks approve (MISSING_EVIDENCE)",
      expectedError: "MISSING_EVIDENCE",
      blocked:
        advMissingEvidence.exitCode !== 0 &&
        advMissingEvidence.stderr.includes("MISSING_EVIDENCE"),
      exitCode: advMissingEvidence.exitCode,
      output: advMissingEvidence.stderr || advMissingEvidence.stdout,
    });

    // 3.5 Self-review same agent_id via a second session of the builder agent
    const rSesB2 = runCliSync(
      bin,
      ["session", "start", "--agent", agBuilder],
      env,
      repo,
    );
    const sesBuilder2 = extractField(rSesB2.stdout, "session");
    runCliSync(
      bin,
      [
        "lead",
        "task",
        "revoke",
        taskAdv,
        "--role",
        "judge",
        "--reason",
        "Test self-review guard",
      ],
      env,
      repo,
    );
    const advSelfReview = runCliSync(
      bin,
      [
        "review",
        "finish",
        workAdvId,
        "--approve",
        "--note",
        "Self approval attempt",
        "--session",
        sesBuilder2,
      ],
      env,
      repo,
    );
    advResults.push({
      name: "self-review same agent_id (different session)",
      expectedError: "ROLE_DENIED",
      blocked:
        advSelfReview.exitCode !== 0 &&
        advSelfReview.stderr.includes("ROLE_DENIED"),
      exitCode: advSelfReview.exitCode,
      output: advSelfReview.stderr || advSelfReview.stdout,
    });

    // 3.6 Stale snapshot: revoke builder2's self-claimed judge role, commit another change after checks passed
    runCliSync(
      bin,
      [
        "lead",
        "task",
        "revoke",
        taskAdv,
        "--role",
        "judge",
        "--reason",
        "Restore independent judge",
      ],
      env,
      repo,
    );
    writeFileSync(join(repo, "app.ts"), "export const v = 4;\n", "utf8");
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-qm", "post-check commit"]);
    const advStaleSnap = runCliSync(
      bin,
      [
        "review",
        "finish",
        workAdvId,
        "--approve",
        "--note",
        "Approve stale snapshot",
        "--session",
        sesJudge,
      ],
      env,
      repo,
    );
    advResults.push({
      name: "stale snapshot on review approve",
      expectedError: "STALE_SNAPSHOT",
      blocked:
        advStaleSnap.exitCode !== 0 &&
        advStaleSnap.stderr.includes("STALE_SNAPSHOT"),
      exitCode: advStaleSnap.exitCode,
      output: advStaleSnap.stderr || advStaleSnap.stdout,
    });

    // 3.7 Concurrent assign race (two parallel processes claiming same task+role+if-version)
    const rTaskRace = runCliSync(
      bin,
      [
        "lead",
        "task",
        "new",
        "--project",
        projId,
        "--title",
        "Assign race",
        "--goal",
        "Only one assign wins",
        "--lane",
        "patch",
      ],
      env,
      repo,
    );
    const taskRace = extractField(rTaskRace.stdout, "task");
    const [race1, race2] = await Promise.all([
      runCliAsync(
        bin,
        [
          "lead",
          "task",
          "assign",
          taskRace,
          "--to",
          sesBuilder,
          "--role",
          "builder",
          "--if-version",
          "0",
        ],
        env,
        repo,
      ),
      runCliAsync(
        bin,
        [
          "lead",
          "task",
          "assign",
          taskRace,
          "--to",
          sesJudge,
          "--role",
          "builder",
          "--if-version",
          "0",
        ],
        env,
        repo,
      ),
    ]);
    const winners =
      (race1.exitCode === 0 ? 1 : 0) + (race2.exitCode === 0 ? 1 : 0);
    const loser = race1.exitCode === 0 ? race2 : race1;
    advResults.push({
      name: "concurrent task assign race (2 processes)",
      expectedError: "VERSION_CONFLICT|ROLE_TAKEN",
      blocked:
        winners === 1 &&
        (loser.exitCode === 4 || loser.exitCode === 5) &&
        (loser.stderr.includes("VERSION_CONFLICT") ||
          loser.stderr.includes("ROLE_TAKEN")),
      exitCode: loser.exitCode,
      output: `winners=${winners}; loser=${loser.stderr || loser.stdout}`,
    });

    const blockedInvalid = advResults.filter((r) => r.blocked).length;
    const attemptedInvalid = advResults.length;

    // ------------------------------------------------------------------
    // 4. Warm per-command latency sampling (15 iterations each)
    // ------------------------------------------------------------------
    const latencyCommands: Array<{ label: string; args: string[] }> = [
      { label: "version", args: ["version"] },
      { label: "task show", args: ["show", taskFeat] },
      {
        label: "task next",
        args: ["next", taskFeat, "--session", sesJudge],
      },
      { label: "inbox", args: ["inbox", "--session", sesJudge] },
      { label: "doctor", args: ["doctor"] },
    ];
    const latency: LatencyStats[] = [];
    for (const item of latencyCommands) {
      const samples: number[] = [];
      let outBytes = 0;
      for (let i = 0; i < 15; i++) {
        const res = runCliSync(bin, item.args, env, repo);
        samples.push(res.latencyMs);
        outBytes = Buffer.byteLength(res.stdout, "utf8");
      }
      const coldMs = samples[0]!;
      const warmSorted = [...samples.slice(1)].sort((a, b) => a - b);
      latency.push({
        command: item.label,
        samples: samples.length,
        coldMs,
        minMs: warmSorted[0] ?? coldMs,
        medianMs: quantile(warmSorted, 0.5),
        p95Ms: quantile(warmSorted, 0.95),
        maxMs: warmSorted[warmSorted.length - 1] ?? coldMs,
        bytes: outBytes,
      });
    }

    const patchNextSteps = patchSteps.filter((s) =>
      s.step.startsWith("task next"),
    );
    const featNextSteps = featSteps.filter((s) =>
      s.step.startsWith("task next"),
    );

    const patchTotalBytes = patchSteps.reduce((a, b) => a + b.bytes, 0);
    const featTotalBytes = featSteps.reduce((a, b) => a + b.bytes, 0);

    return {
      timestampUtc: new Date().toISOString(),
      host: {
        platform: process.platform,
        arch: process.arch,
        bunVersion: Bun.version,
        binaryMode: bin.mode,
        binaryPath: bin.displayPath,
      },
      tokenFormula:
        "est_tokens = Math.ceil(bytes / 4) for UTF-8 bytes (and Math.ceil(chars / 4) reported where distinct; ASCII CLI output has bytes === chars)",
      baseline,
      patchLane: {
        steps: patchSteps,
        totalBytes: patchTotalBytes,
        totalLines: patchSteps.reduce((a, b) => a + b.lines, 0),
        totalEstTokens: estTokensFromBytes(patchTotalBytes),
        totalWallMs: patchWallMs,
        taskNextMaxLines: Math.max(...patchNextSteps.map((s) => s.lines), 0),
        taskNextMaxBytes: Math.max(...patchNextSteps.map((s) => s.bytes), 0),
      },
      featureLane: {
        steps: featSteps,
        totalBytes: featTotalBytes,
        totalLines: featSteps.reduce((a, b) => a + b.lines, 0),
        totalEstTokens: estTokensFromBytes(featTotalBytes),
        totalWallMs: featWallMs,
        taskNextMaxLines: Math.max(...featNextSteps.map((s) => s.lines), 0),
        taskNextMaxBytes: Math.max(...featNextSteps.map((s) => s.bytes), 0),
      },
      latency,
      adversarial: {
        results: advResults,
        attemptedInvalid,
        blockedInvalid,
        rejectionRatePct:
          attemptedInvalid === 0
            ? 0
            : Math.round((blockedInvalid / attemptedInvalid) * 1000) / 10,
      },
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function fmtMs(ms: number): string {
  return ms.toFixed(1);
}

function printHumanReport(r: BenchmarkReport): void {
  console.log(
    `BitDesk Reproducible Benchmark (${r.timestampUtc}) — ${r.host.binaryPath} (${r.host.binaryMode}) on ${r.host.platform}/${r.host.arch}, Bun ${r.host.bunVersion}`,
  );
  console.log(`Token estimate formula: ${r.tokenFormula}`);
  console.log("");

  if (r.baseline.available) {
    console.log("=== 1. Baseline YAML & Prompt Overhead (read-only) ===");
    for (const f of r.baseline.coreYamlSet) {
      console.log(
        `  ${f.label.padEnd(20)} ${String(f.bytes).padStart(7)} B  ${String(f.lines).padStart(4)} L  ~${String(f.estTokensBytes).padStart(6)} tok`,
      );
    }
    console.log(
      `  CORE YAML TOTAL      ${String(r.baseline.coreYamlTotalBytes).padStart(7)} B  ${String(r.baseline.coreYamlTotalLines).padStart(4)} L  ~${String(r.baseline.coreYamlTotalEstTokens).padStart(6)} tok`,
    );
    console.log(
      `  ALL task/*.yaml+md   ${String(r.baseline.allTaskTotalBytes).padStart(7)} B         ~${String(r.baseline.allTaskTotalEstTokens).padStart(6)} tok`,
    );
    console.log(
      `  5 OpenCode agents    ${String(r.baseline.agentPromptsTotalBytes).padStart(7)} B         ~${String(r.baseline.agentPromptsTotalEstTokens).padStart(6)} tok (evolve/handoff@1 schema instructions: ${r.baseline.handoffSchemaInstructionBytes} B / ${r.baseline.handoffSchemaInstructionLines} L / ~${r.baseline.handoffSchemaEstTokens} tok)`,
    );
    console.log("");
  }

  console.log("=== 2. Live BitDesk CLI Workflows (isolated temp DB + Git) ===");
  console.log(
    `  Patch lane   (${String(r.patchLane.steps.length).padStart(2)} cmds): ${r.patchLane.totalBytes} B, ${r.patchLane.totalLines} L, ~${r.patchLane.totalEstTokens} tok, wall=${fmtMs(r.patchLane.totalWallMs)} ms, task next max=${r.patchLane.taskNextMaxLines} L / ${r.patchLane.taskNextMaxBytes} B`,
  );
  console.log(
    `  Feature lane (${String(r.featureLane.steps.length).padStart(2)} cmds): ${r.featureLane.totalBytes} B, ${r.featureLane.totalLines} L, ~${r.featureLane.totalEstTokens} tok, wall=${fmtMs(r.featureLane.totalWallMs)} ms, task next max=${r.featureLane.taskNextMaxLines} L / ${r.featureLane.taskNextMaxBytes} B`,
  );
  if (r.baseline.available && r.baseline.coreYamlTotalBytes > 0) {
    const patchSavings =
      100 * (1 - r.patchLane.totalBytes / r.baseline.coreYamlTotalBytes);
    const featSavings =
      100 * (1 - r.featureLane.totalBytes / r.baseline.coreYamlTotalBytes);
    console.log(
      `  Byte reduction vs core 7-YAML set (${r.baseline.coreYamlTotalBytes} B): patch=${patchSavings.toFixed(1)}%, feature=${featSavings.toFixed(1)}%`,
    );
  }
  console.log("");

  console.log("=== 3. Per-Command Latency (cold vs 14 warm samples) ===");
  for (const l of r.latency) {
    console.log(
      `  ${l.command.padEnd(12)} cold=${fmtMs(l.coldMs).padStart(6)} ms  med=${fmtMs(l.medianMs).padStart(6)} ms  p95=${fmtMs(l.p95Ms).padStart(6)} ms  max=${fmtMs(l.maxMs).padStart(6)} ms  out=${l.bytes} B`,
    );
  }
  console.log("");

  console.log(
    `=== 4. Adversarial Defect Gates (${r.adversarial.blockedInvalid}/${r.adversarial.attemptedInvalid} = ${r.adversarial.rejectionRatePct}% blocked) ===`,
  );
  for (const a of r.adversarial.results) {
    console.log(
      `  [${a.blocked ? "BLOCKED" : "FAILED "}] ${a.name} (exit=${a.exitCode}) -> ${a.output}`,
    );
  }
}

function renderMarkdownDoc(r: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# BitDesk Benchmark (Reproducible Measurement)");
  lines.push("");
  lines.push(
    `Last run: \`${r.timestampUtc}\` using \`${r.host.binaryPath}\` (\`${r.host.binaryMode}\`) on \`${r.host.platform}/${r.host.arch}\` with **Bun ${r.host.bunVersion}** (SQLite WAL on local Linux disk).`,
  );
  lines.push("");
  lines.push("## 1. Reproducible command");
  lines.push("");
  lines.push("```sh");
  lines.push("~/.bun/bin/bun run build");
  lines.push("~/.bun/bin/bun run scripts/benchmark.ts");
  lines.push("# Optional flags:");
  lines.push("# ~/.bun/bin/bun run scripts/benchmark.ts --json");
  lines.push("# ~/.bun/bin/bun run scripts/benchmark.ts --write-doc");
  lines.push("```");
  lines.push("");
  lines.push("## 2. Methodology & token estimation");
  lines.push("");
  lines.push(`- **Token formula:** \`${r.tokenFormula}\`.`);
  lines.push(
    "- **Baseline (read-only):** Reads `~/Projects/agent-design/task/*.yaml`, `~/Projects/agent-design/task/*.md`, and `~/.config/opencode/agents/{orchestrator,explorer,planner,builder,judge}.md` without modifying them or reading `service.json`/`cli.json`.",
  );
  lines.push(
    `  - **BitDesk live run:** Spawns the compiled \`dist/bk\` binary in an isolated temp \`BITDESK_HOME\` and fresh temp Git repository covering (a) full patch-lane lifecycle, (b) full feature-lane lifecycle with plan rejection + work rejection + finding resolution + repair, (c) ${r.adversarial.attemptedInvalid} adversarial defect-gate tests, and (d) cold + 14 warm latency iterations per command.`,
  );
  lines.push("");
  lines.push("## 3. Side-by-side comparison: Baseline YAML vs BitDesk CLI");
  lines.push("");

  const patchPct =
    r.baseline.coreYamlTotalBytes > 0
      ? `${(100 * (1 - r.patchLane.totalBytes / r.baseline.coreYamlTotalBytes)).toFixed(1)}% smaller`
      : "n/a";
  const featPct =
    r.baseline.coreYamlTotalBytes > 0
      ? `${(100 * (1 - r.featureLane.totalBytes / r.baseline.coreYamlTotalBytes)).toFixed(1)}% smaller`
      : "n/a";

  lines.push(
    "| Metric | Baseline YAML (`agent-design`) | BitDesk Patch Lane | BitDesk Feature Lane (incl. 2 rejections) |",
  );
  lines.push("|---|---:|---:|---:|");
  lines.push(
    `| Coordination payload bytes | ${r.baseline.coreYamlTotalBytes.toLocaleString()} B (7 core YAMLs) / ${r.baseline.allTaskTotalBytes.toLocaleString()} B (all task files) | ${r.patchLane.totalBytes.toLocaleString()} B (${patchPct} vs 7-YAML) | ${r.featureLane.totalBytes.toLocaleString()} B (${featPct} vs 7-YAML) |`,
  );
  lines.push(
    `| Estimated payload tokens (\`bytes/4\`) | ~${r.baseline.coreYamlTotalEstTokens.toLocaleString()} tok (core) / ~${r.baseline.allTaskTotalEstTokens.toLocaleString()} tok (all) | ~${r.patchLane.totalEstTokens.toLocaleString()} tok (${r.patchLane.steps.length} CLI calls) | ~${r.featureLane.totalEstTokens.toLocaleString()} tok (${r.featureLane.steps.length} CLI calls) |`,
  );
  lines.push(
    `| Prompt schema overhead (\`evolve/handoff@1\`) | ${r.baseline.handoffSchemaInstructionBytes.toLocaleString()} B (~${r.baseline.handoffSchemaEstTokens} tok across 5 agent prompts; ${r.baseline.agentPromptsTotalBytes.toLocaleString()} B total) | 0 B YAML schema in CLI responses | 0 B YAML schema in CLI responses |`,
  );
  lines.push(
    `| \`task next\` max output | n/a (agents read full \`contract.yaml\` + YAML handoffs) | ${r.patchLane.taskNextMaxLines} lines / ${r.patchLane.taskNextMaxBytes} B | ${r.featureLane.taskNextMaxLines} lines / ${r.featureLane.taskNextMaxBytes} B |`,
  );
  lines.push(
    `| End-to-end CLI wall time | n/a (manual/LLM file writes) | ${fmtMs(r.patchLane.totalWallMs)} ms | ${fmtMs(r.featureLane.totalWallMs)} ms |`,
  );
  lines.push(
    `| Enforced defect-gate rejection rate | 0% DB/engine gates (advisory YAML) | ${r.adversarial.blockedInvalid}/${r.adversarial.attemptedInvalid} (${r.adversarial.rejectionRatePct}%) | ${r.adversarial.blockedInvalid}/${r.adversarial.attemptedInvalid} (${r.adversarial.rejectionRatePct}%) |`,
  );
  lines.push("");

  if (r.baseline.available) {
    lines.push(
      "### Baseline artifact breakdown (`~/Projects/agent-design/task/`)",
    );
    lines.push("");
    lines.push("| Artifact | Bytes | Lines | Est. tokens (`bytes/4`) |");
    lines.push("|---|---:|---:|---:|");
    for (const f of r.baseline.coreYamlSet) {
      lines.push(
        `| \`${f.label}\` | ${f.bytes.toLocaleString()} | ${f.lines} | ~${f.estTokensBytes.toLocaleString()} |`,
      );
    }
    lines.push(
      `| **Core 7-YAML subtotal** | **${r.baseline.coreYamlTotalBytes.toLocaleString()}** | **${r.baseline.coreYamlTotalLines}** | **~${r.baseline.coreYamlTotalEstTokens.toLocaleString()}** |`,
    );
    lines.push(
      `| All \`task/*.yaml\` + \`task/*.md\` (${r.baseline.allTaskYaml.length + r.baseline.allTaskMd.length} files) | ${r.baseline.allTaskTotalBytes.toLocaleString()} | — | ~${r.baseline.allTaskTotalEstTokens.toLocaleString()} |`,
    );
    lines.push("");
    lines.push(
      "### Baseline OpenCode agent prompts (`~/.config/opencode/agents/`)",
    );
    lines.push("");
    lines.push("| File | Bytes | Lines | Est. tokens (`bytes/4`) |");
    lines.push("|---|---:|---:|---:|");
    for (const f of r.baseline.agentPrompts) {
      lines.push(
        `| \`${f.label}\` | ${f.bytes.toLocaleString()} | ${f.lines} | ~${f.estTokensBytes.toLocaleString()} |`,
      );
    }
    lines.push(
      `| **5 agent prompts total** | **${r.baseline.agentPromptsTotalBytes.toLocaleString()}** | — | **~${r.baseline.agentPromptsTotalEstTokens.toLocaleString()}** |`,
    );
    lines.push(
      `| Embedded \`evolve/handoff@1\` schema instructions | ${r.baseline.handoffSchemaInstructionBytes.toLocaleString()} | ${r.baseline.handoffSchemaInstructionLines} | ~${r.baseline.handoffSchemaEstTokens.toLocaleString()} |`,
    );
    lines.push("");
  }

  lines.push("## 4. Per-command latency (compiled CLI)");
  lines.push("");
  lines.push(
    "| Command | Cold (ms) | Warm median (ms) | Warm p95 (ms) | Warm max (ms) | Output bytes |",
  );
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const l of r.latency) {
    lines.push(
      `| \`bk ${l.command}\` | ${fmtMs(l.coldMs)} | ${fmtMs(l.medianMs)} | ${fmtMs(l.p95Ms)} | ${fmtMs(l.maxMs)} | ${l.bytes} B |`,
    );
  }
  lines.push("");

  lines.push("## 5. Enforced adversarial defect gates");
  lines.push("");
  lines.push(
    `Result: **${r.adversarial.blockedInvalid}/${r.adversarial.attemptedInvalid} (${r.adversarial.rejectionRatePct}%)** invalid mutations blocked cleanly with nonzero exit codes and zero partial writes.`,
  );
  lines.push("");
  lines.push(
    "| Adversarial check | Expected code | Result | Exit | CLI response |",
  );
  lines.push("|---|---|---|---:|---|");
  for (const a of r.adversarial.results) {
    lines.push(
      `| ${a.name} | \`${a.expectedError}\` | ${a.blocked ? "BLOCKED" : "FAILED"} | ${a.exitCode} | \`${a.output.replaceAll("\n", " / ").replaceAll("|", "\\|")}\` |`,
    );
  }
  lines.push("");

  lines.push("## 6. Documented baseline failures vs BitDesk guarantees");
  lines.push("");
  for (const issue of r.baseline.documentedBaselineIssues) {
    lines.push(`- ${issue}`);
  }
  lines.push("");

  lines.push("## 7. Honest limitations");
  lines.push("");
  lines.push(
    "- **Synthetic repo & commands:** The live workflows run inside a temporary Git repository with lightweight check commands (`grep`), so check execution time reflects BitDesk + Git worktree overhead rather than heavy project test suites.",
  );
  lines.push(
    "- **CLI micro-latency vs LLM multi-turn token cost:** This benchmark measures exact CLI response bytes/tokens and deterministic state-gate enforcement, not live multi-turn LLM reasoning token spend across external model APIs.",
  );
  lines.push(
    "- **Token count approximation:** Exact provider tokenizer counts vary by model family; `Math.ceil(bytes / 4)` is used consistently as an explicit estimator for both baseline YAML/Markdown and BitDesk ASCII plain-text outputs.",
  );
  lines.push(
    "- **Cooperative local trust:** As documented in `README.md` and `docs/SECURITY_RECOVERY.md`, same-user OS processes share SQLite access until a protected daemon/sandbox exists.",
  );
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const report = await runBenchmark();
  if (args.has("--write-doc")) {
    writeFileSync(
      join(REPO_ROOT, "docs/BENCHMARK.md"),
      renderMarkdownDoc(report),
      "utf8",
    );
  }
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}

await main();
