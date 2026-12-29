import { readFileSync, statSync } from "node:fs";
import { BitDeskError } from "./errors.ts";

export const ROLES = [
  "orchestrator",
  "explorer",
  "planner",
  "builder",
  "judge",
] as const;
export type Role = (typeof ROLES)[number];

export const SEVERITIES = ["blocker", "major", "minor", "info"] as const;
export type FindingSeverity = (typeof SEVERITIES)[number];

export const RESOLUTIONS = [
  "fixed",
  "not_reproducible",
  "accepted_risk",
] as const;
export type FindingResolution = (typeof RESOLUTIONS)[number];

export const DELIVERY_KINDS = ["handoff", "merge", "deploy"] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];

export function nonempty(value: unknown, label: string, max = 4000): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.trim().length === 0
  ) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} must be 1–${max} characters`,
      2,
    );
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13)) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `${label} contains forbidden control characters`,
        2,
      );
    }
  }
  return value.trim();
}

export function optional(
  value: unknown,
  label: string,
  max = 4000,
): string | null {
  if (value === undefined || value === null) return null;
  return nonempty(value, label, max);
}

export function identifier(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9._-]{0,90}$/.test(value)
  ) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} must be a stable identifier`,
      2,
    );
  }
  return value;
}

const ROLE_ALIASES: Record<string, Role> = {
  lead: "orchestrator",
  explore: "explorer",
  plan: "planner",
  build: "builder",
  review: "judge",
};

export function role(value: unknown): Role {
  if (typeof value !== "string") {
    throw new BitDeskError(
      "INVALID_INPUT",
      "role must be orchestrator (lead), explorer, planner, builder or judge",
      2,
    );
  }
  const normalized = ROLE_ALIASES[value] ?? value;
  if (!ROLES.some((x) => x === normalized)) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "role must be orchestrator (lead), explorer, planner, builder or judge",
      2,
    );
  }
  return normalized as Role;
}

export function nonnegativeInteger(
  value: unknown,
  label: string,
  max = 2_147_483_647,
): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[0-9]+$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} must be an integer between 0 and ${max}`,
      2,
    );
  }
  return n;
}

export function limit(value: unknown): number {
  if (value === undefined) return 5;
  const result = nonnegativeInteger(value, "limit", 20);
  if (result === 0)
    throw new BitDeskError(
      "INVALID_INPUT",
      "limit must be between 1 and 20",
      2,
    );
  return result;
}

export type Lane = "patch" | "feature";

export function lane(value: unknown): Lane {
  if (value === "patch" || value === "feature") return value;
  throw new BitDeskError("INVALID_INPUT", "lane must be patch or feature", 2);
}

export function keyName(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9._-]{0,39}$/.test(value)
  ) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} must be 1–40 chars (letter, digits, . _ -)`,
      2,
    );
  }
  return value;
}

export function relativeCwd(value: unknown): string {
  if (value === undefined) return ".";
  if (typeof value !== "string" || value.length === 0 || value.length > 500) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "cwd must be a relative path (1–500 chars)",
      2,
    );
  }
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").includes("..")
  ) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "cwd must stay relative inside the repository (no leading /, \\, or ..)",
      2,
    );
  }
  return value;
}

export function checkArgv(argv: readonly string[]): string[] {
  if (argv.length === 0 || argv.length > 64) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "check argv must contain 1–64 arguments after --",
      2,
    );
  }
  const cleaned = argv.map((arg, idx) => {
    if (typeof arg !== "string" || arg.length === 0 || arg.length > 1000) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `argv[${idx}] must be 1–1000 characters`,
        2,
      );
    }
    for (let i = 0; i < arg.length; i++) {
      const c = arg.charCodeAt(i);
      if (c === 0 || c === 127 || (c < 32 && c !== 9)) {
        throw new BitDeskError(
          "INVALID_INPUT",
          `argv[${idx}] contains forbidden control characters`,
          2,
        );
      }
    }
    return arg;
  });
  const encoded = JSON.stringify(cleaned);
  if (encoded.length > 4096) {
    throw new BitDeskError(
      "INVALID_INPUT",
      "check argv exceeds 4096-byte JSON limit",
      2,
    );
  }
  return cleaned;
}

export function preview(value: string, max = 100): string {
  const clean = Array.from(value, (char) => {
    const c = char.charCodeAt(0);
    return c < 32 || c === 127 ? " " : char;
  }).join("");
  const safe = clean.replace(/\s+/g, " ").trim();
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
}

export function severity(value: unknown): FindingSeverity {
  if (typeof value === "string" && SEVERITIES.some((x) => x === value)) {
    return value as FindingSeverity;
  }
  throw new BitDeskError(
    "INVALID_INPUT",
    "severity must be blocker, major, minor, or info",
    2,
  );
}

export function resolution(value: unknown): FindingResolution {
  if (typeof value === "string" && RESOLUTIONS.some((x) => x === value)) {
    return value as FindingResolution;
  }
  throw new BitDeskError(
    "INVALID_INPUT",
    "resolution must be fixed, not_reproducible, or accepted_risk",
    2,
  );
}

export function deliveryKind(value: unknown): DeliveryKind {
  if (typeof value === "string" && DELIVERY_KINDS.some((x) => x === value)) {
    return value as DeliveryKind;
  }
  throw new BitDeskError(
    "INVALID_INPUT",
    "delivery kind must be handoff, merge, or deploy",
    2,
  );
}

export function sha256Hex(value: unknown, label = "sha256"): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} must be a 64-character lowercase hex SHA-256 digest`,
      2,
    );
  }
  return value;
}

export function readBoundedTextFile(
  pathOrDash: string,
  label: string,
  maxBytes = 16384,
): string {
  const target = nonempty(pathOrDash, `${label} path`, 2048);
  let raw: Buffer;
  if (target === "-") {
    try {
      raw = readFileSync(0);
    } catch {
      throw new BitDeskError(
        "IO_FAILURE",
        `Failed to read ${label} from stdin`,
        8,
      );
    }
  } else {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(target);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new BitDeskError(
          "NOT_FOUND",
          `${label} file not found: ${target}`,
          3,
        );
      }
      throw new BitDeskError(
        "IO_FAILURE",
        `Cannot access ${label} file: ${target}`,
        8,
      );
    }
    if (!st.isFile()) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `${label} path must be a regular file`,
        2,
      );
    }
    if (st.size > maxBytes) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `${label} exceeds maximum size of ${maxBytes} bytes`,
        2,
      );
    }
    try {
      raw = readFileSync(target);
    } catch {
      throw new BitDeskError(
        "IO_FAILURE",
        `Failed to read ${label} file: ${target}`,
        8,
      );
    }
  }
  if (raw.byteLength > maxBytes) {
    throw new BitDeskError(
      "INVALID_INPUT",
      `${label} exceeds maximum size of ${maxBytes} bytes`,
      2,
    );
  }
  const text = raw.toString("utf8");
  return nonempty(text, label, maxBytes);
}

export function resolveTextInput(
  text: string | undefined,
  textFile: string | undefined,
  label: string,
  maxChars = 4000,
): string {
  if (text !== undefined && textFile !== undefined) {
    throw new BitDeskError(
      "USAGE",
      `Provide either --text or --text-file for ${label}, not both`,
      2,
    );
  }
  if (textFile !== undefined) {
    const read = readBoundedTextFile(
      textFile,
      label,
      Math.max(maxChars, 16384),
    );
    return nonempty(read, label, maxChars);
  }
  if (text === undefined) {
    throw new BitDeskError("USAGE", `Missing --text or --text-file`, 2);
  }
  return nonempty(text, label, maxChars);
}

/**
 * Applies either a full replacement (`text`) or an OpenCode-style exact
 * unique substring replacement (`old` -> `new`). Returns `current` unchanged
 * when no text-edit flags are supplied (e.g. metadata-only edits).
 */
export function applyTextEdit(
  current: string,
  input: { text?: string; oldText?: string; newText?: string },
  label: string,
  maxChars = 4000,
): string {
  const hasText = input.text !== undefined;
  const hasOld = input.oldText !== undefined;
  const hasNew = input.newText !== undefined;
  if (hasText && (hasOld || hasNew)) {
    throw new BitDeskError(
      "USAGE",
      `Use either --text or --old/--new for ${label}, not both`,
      2,
    );
  }
  if (hasOld !== hasNew) {
    throw new BitDeskError(
      "USAGE",
      `Pass both --old and --new to edit ${label}`,
      2,
    );
  }
  if (hasText) {
    return nonempty(input.text, label, maxChars);
  }
  if (hasOld && hasNew) {
    const needle = input.oldText!;
    if (needle.length === 0) {
      throw new BitDeskError("USAGE", "--old must not be empty", 2);
    }
    const first = current.indexOf(needle);
    if (first === -1) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `--old text not found in ${label}`,
        2,
      );
    }
    if (current.indexOf(needle, first + needle.length) !== -1) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `--old text matches multiple locations in ${label}; provide more context`,
        2,
      );
    }
    const updated =
      current.slice(0, first) +
      input.newText! +
      current.slice(first + needle.length);
    return nonempty(updated, label, maxChars);
  }
  return current;
}
