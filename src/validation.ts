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

export function preview(value: string, max = 100): string {
  const clean = Array.from(value, (char) => {
    const c = char.charCodeAt(0);
    return c < 32 || c === 127 ? " " : char;
  }).join("");
  const safe = clean.replace(/\s+/g, " ").trim();
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
}
