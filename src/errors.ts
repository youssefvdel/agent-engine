export type ErrorCode =
  | "USAGE"
  | "INVALID_INPUT"
  | "NOT_INITIALIZED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "WRONG_STAGE"
  | "BLOCKED_DEPENDENCY"
  | "ROLE_TAKEN"
  | "VERSION_CONFLICT"
  | "STALE_DRAFT"
  | "STALE_ARTIFACT"
  | "STALE_SNAPSHOT"
  | "MISSING_EVIDENCE"
  | "LEASE_EXPIRED"
  | "ROLE_DENIED"
  | "SESSION_REQUIRED"
  | "IDEMPOTENCY_CONFLICT"
  | "RECIPIENT_DENIED"
  | "CHECK_FAILED"
  | "GIT_ERROR"
  | "SCHEMA_MISMATCH"
  | "CONSTRAINT_VIOLATION"
  | "DB_BUSY"
  | "IO_FAILURE"
  | "INTERNAL";

export class BitDeskError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly exitCode: number,
    public readonly next?: string,
  ) {
    super(message);
    this.name = "BitDeskError";
  }
}

export function ensure(
  condition: unknown,
  code: ErrorCode,
  message: string,
  exitCode: number,
): asserts condition {
  if (!condition) throw new BitDeskError(code, message, exitCode);
}

export function classify(error: unknown): BitDeskError {
  if (error instanceof BitDeskError) return error;
  if (
    error instanceof Error &&
    /database is locked|database is busy/i.test(error.message)
  ) {
    return new BitDeskError(
      "DB_BUSY",
      "SQLite is busy; retry the same operation",
      8,
    );
  }
  if (
    error instanceof Error &&
    /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(
      error.message,
    )
  ) {
    return new BitDeskError(
      "ALREADY_EXISTS",
      "A unique record already exists",
      4,
    );
  }
  if (error instanceof Error && /SQLITE_CONSTRAINT/i.test(error.message)) {
    return new BitDeskError(
      "CONSTRAINT_VIOLATION",
      "Database invariant rejected the operation",
      9,
    );
  }
  return new BitDeskError(
    "INTERNAL",
    "Internal error; inspect local diagnostics",
    9,
  );
}
