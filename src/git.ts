import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { digest, ensureSecureDir } from "./db.ts";
import { BitDeskError } from "./errors.ts";
import type { RepositoryBindingRow } from "./model.ts";
import { nonempty, relativeCwd } from "./validation.ts";

export function gitRaw(path: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", path, ...args], {
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new BitDeskError(
      "GIT_ERROR",
      "Git command failed; verify repository and permissions",
      8,
    );
  }
}

export function git(path: string, ...args: string[]): string {
  return gitRaw(path, ...args).trim();
}

export function safeRealpath(target: string, label: string): string {
  try {
    return realpathSync(target);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new BitDeskError("NOT_FOUND", `${label} does not exist`, 3);
    }
    throw new BitDeskError(
      "GIT_ERROR",
      `${label} is not accessible; verify permissions`,
      8,
    );
  }
}

export function checkedRepository(inputPath: string): {
  path: string;
  gitDir: string;
  format: "sha1" | "sha256";
} {
  const path = safeRealpath(
    resolve(nonempty(inputPath, "repository path", 2048)),
    "Repository path",
  );
  const toplevel = safeRealpath(
    git(path, "rev-parse", "--show-toplevel"),
    "Git repository root",
  );
  if (toplevel !== path) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "Use the Git repository root, not a subdirectory",
      2,
    );
  }
  const commonDir = safeRealpath(
    resolve(path, git(path, "rev-parse", "--git-common-dir")),
    "Git common directory",
  );
  const format = git(path, "rev-parse", "--show-object-format");
  if (format !== "sha1" && format !== "sha256") {
    throw new BitDeskError("GIT_ERROR", "Unsupported Git object format", 8);
  }
  return { path, gitDir: commonDir, format };
}

export type CapturedSnapshot = {
  worktreePath: string;
  commitOid: string;
  treeOid: string;
  objectFormat: "sha1" | "sha256";
  sourceRef: string | null;
  gitStatusSha256: string;
};

export function captureGitSnapshot(input: {
  binding: RepositoryBindingRow;
  worktreePath?: string;
}): CapturedSnapshot {
  const target = input.worktreePath ?? input.binding.absolute_path;
  const repo = checkedRepository(target);
  if (repo.gitDir !== input.binding.git_dir) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "Worktree does not belong to the registered project repository",
      2,
    );
  }
  if (repo.format !== input.binding.object_format) {
    throw new BitDeskError(
      "GIT_ERROR",
      "Repository object format does not match binding",
      8,
    );
  }

  let commitOid: string;
  try {
    commitOid = execFileSync(
      "git",
      ["-C", repo.path, "rev-parse", "--verify", "HEAD"],
      {
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
      .trim()
      .toLowerCase();
  } catch {
    throw new BitDeskError(
      "INVALID_INPUT",
      "Repository has an unborn HEAD; commit initial changes before submitting work",
      2,
    );
  }

  const expectedLen = repo.format === "sha256" ? 64 : 40;
  if (commitOid.length !== expectedLen || !/^[0-9a-f]+$/.test(commitOid)) {
    throw new BitDeskError("GIT_ERROR", "Invalid HEAD commit OID", 8);
  }

  const statusRaw = gitRaw(repo.path, "status", "--porcelain=v1", "-z");
  if (statusRaw.length > 0) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "Git working tree is dirty; commit or remove uncommitted/untracked changes",
      2,
    );
  }

  const treeOid = git(
    repo.path,
    "rev-parse",
    "--verify",
    "HEAD^{tree}",
  ).toLowerCase();
  if (treeOid.length !== expectedLen || !/^[0-9a-f]+$/.test(treeOid)) {
    throw new BitDeskError("GIT_ERROR", "Invalid HEAD tree OID", 8);
  }

  let sourceRef: string | null = null;
  try {
    const branch = execFileSync(
      "git",
      ["-C", repo.path, "symbolic-ref", "-q", "--short", "HEAD"],
      {
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (branch.length > 0) sourceRef = branch;
  } catch {
    sourceRef = null;
  }

  return {
    worktreePath: repo.path,
    commitOid,
    treeOid,
    objectFormat: repo.format,
    sourceRef,
    gitStatusSha256: digest(statusRaw),
  };
}

export function headCommitOid(repoPath: string): string {
  try {
    return execFileSync(
      "git",
      ["-C", repoPath, "rev-parse", "--verify", "HEAD"],
      {
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
      .trim()
      .toLowerCase();
  } catch {
    throw new BitDeskError(
      "GIT_ERROR",
      "Failed to read repository HEAD commit",
      8,
    );
  }
}

export function resolveBranchRefOid(
  repoPath: string,
  branchName: string,
): string | null {
  try {
    const out = execFileSync(
      "git",
      [
        "-C",
        repoPath,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branchName}`,
      ],
      {
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
      .trim()
      .toLowerCase();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function createDetachedWorktree(
  repoPath: string,
  worktreePath: string,
  commitOid: string,
): void {
  ensureSecureDir(dirname(worktreePath));
  if (existsSync(worktreePath)) {
    removeDetachedWorktree(repoPath, worktreePath);
  }
  try {
    execFileSync(
      "git",
      ["-C", repoPath, "worktree", "add", "--detach", worktreePath, commitOid],
      {
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    throw new BitDeskError(
      "IO_FAILURE",
      `Failed to create detached check worktree at ${commitOid.slice(0, 12)}`,
      8,
    );
  }
}

export function assertContainedCwd(
  worktreeRoot: string,
  cwdRel: string,
): string {
  const rel = relativeCwd(cwdRel);
  const rootReal = safeRealpath(worktreeRoot, "Check worktree");
  const candidate = resolve(rootReal, rel);
  const targetReal = safeRealpath(candidate, "Check working directory");
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `Check cwd '${rel}' escapes detached worktree`,
      2,
    );
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(targetReal);
  } catch {
    throw new BitDeskError(
      "NOT_FOUND",
      `Check working directory does not exist: ${rel}`,
      3,
    );
  }
  if (!st.isDirectory()) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `Check cwd '${rel}' is not a directory`,
      2,
    );
  }
  return targetReal;
}

export function changedFilesForCommit(
  repoPath: string,
  commitOid: string,
): string[] {
  try {
    const raw = gitRaw(
      repoPath,
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      commitOid,
    );
    return raw
      .split("\0")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
  } catch {
    return [];
  }
}

export function removeDetachedWorktree(
  repoPath: string,
  worktreePath: string,
): void {
  try {
    execFileSync(
      "git",
      ["-C", repoPath, "worktree", "remove", "--force", worktreePath],
      {
        encoding: "utf8",
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    // Fall back to direct removal + prune below.
  }
  try {
    rmSync(worktreePath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
  try {
    execFileSync("git", ["-C", repoPath, "worktree", "prune"], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // Ignore if repo is no longer accessible.
  }
}

/**
 * Stores the BitDesk project ID in `.git/config` so it moves automatically
 * when the repo folder is renamed/moved, never shows in `git status`, and
 * works across linked worktrees.
 */
export function writeProjectMarker(
  repoPath: string,
  projectId: string,
  machineId: string,
): void {
  try {
    execFileSync(
      "git",
      ["-C", repoPath, "config", "--local", "bitdesk.project", projectId],
      {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    execFileSync(
      "git",
      ["-C", repoPath, "config", "--local", "bitdesk.machine", machineId],
      {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    // Best-effort marker (e.g. read-only repo); binding still exists in SQLite.
  }
}

export function readProjectMarker(
  repoPath: string,
): { projectId: string; machineId: string | null } | null {
  try {
    const projectId = execFileSync(
      "git",
      ["-C", repoPath, "config", "--local", "--get", "bitdesk.project"],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    if (!projectId) return null;
    let machineId: string | null = null;
    try {
      const m = execFileSync(
        "git",
        ["-C", repoPath, "config", "--local", "--get", "bitdesk.machine"],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
      if (m) machineId = m;
    } catch {
      machineId = null;
    }
    return { projectId, machineId };
  } catch {
    return null;
  }
}
