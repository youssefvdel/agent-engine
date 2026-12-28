import { MeldrailError } from "./errors.ts";

export const ROLES = [
  "orchestrator",
  "explorer",
  "planner",
  "builder",
  "judge",
] as const;
export type Role = (typeof ROLES)[number];

export function nonempty(value: unknown, label: string, max = 4000): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.trim().length === 0
  ) {
    throw new MeldrailError(
      "INVALID_INPUT",
      `${label} must be 1–${max} characters`,
      2,
    );
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13)) {
      throw new MeldrailError(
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
    throw new MeldrailError(
      "INVALID_INPUT",
      `${label} must be a stable identifier`,
      2,
    );
  }
  return value;
}

export function role(value: unknown): Role {
  if (typeof value !== "string" || !ROLES.some((x) => x === value)) {
    throw new MeldrailError(
      "INVALID_INPUT",
      "role must be orchestrator, explorer, planner, builder or judge",
      2,
    );
  }
  return value as Role;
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
    throw new MeldrailError(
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
    throw new MeldrailError(
      "INVALID_INPUT",
      "limit must be between 1 and 20",
      2,
    );
  return result;
}

export type Lane = "patch" | "feature";

export function lane(value: unknown): Lane {
  if (value === "patch" || value === "feature") return value;
  throw new MeldrailError("INVALID_INPUT", "lane must be patch or feature", 2);
}

export function keyName(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9._-]{0,39}$/.test(value)
  ) {
    throw new MeldrailError(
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
    throw new MeldrailError(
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
    throw new MeldrailError(
      "INVALID_INPUT",
      "cwd must stay relative inside the repository (no leading /, \\, or ..)",
      2,
    );
  }
  return value;
}

export function checkArgv(argv: readonly string[]): string[] {
  if (argv.length === 0 || argv.length > 64) {
    throw new MeldrailError(
      "INVALID_INPUT",
      "check argv must contain 1–64 arguments after --",
      2,
    );
  }
  const cleaned = argv.map((arg, idx) => {
    if (typeof arg !== "string" || arg.length === 0 || arg.length > 1000) {
      throw new MeldrailError(
        "INVALID_INPUT",
        `argv[${idx}] must be 1–1000 characters`,
        2,
      );
    }
    for (let i = 0; i < arg.length; i++) {
      const c = arg.charCodeAt(i);
      if (c === 0 || c === 127 || (c < 32 && c !== 9)) {
        throw new MeldrailError(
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
    throw new MeldrailError(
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
