import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MeldrailError, ensure } from "./errors.ts";
import { INITIAL_SCHEMA, SCHEMA_VERSION } from "./migrations.ts";

export const OPERATOR_AGENT = "A-operator";
export const OPERATOR_SESSION = "S-operator";

export function utc(): string {
  return new Date().toISOString();
}

export function makeId(prefix: string): string {
  return `${prefix}-${randomBytes(10).toString("hex")}`;
}

export function digest(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function homePath(home?: string): string {
  const value =
    home ??
    process.env.MELDRAIL_HOME ??
    join(homedir(), ".local", "state", "meldrail");
  return resolve(value);
}

function migrationVersion(db: Database): number {
  const row = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get();
  ensure(
    row !== null,
    "SCHEMA_MISMATCH",
    "Cannot read database schema version",
    9,
  );
  return row.user_version;
}

function assertSchema(db: Database): void {
  const version = migrationVersion(db);
  if (version !== SCHEMA_VERSION) {
    throw new MeldrailError(
      "SCHEMA_MISMATCH",
      `Database schema ${version} does not match supported ${SCHEMA_VERSION}`,
      9,
    );
  }
  const record = db
    .query<{ checksum: string }, [number]>(
      "SELECT checksum FROM schema_migrations WHERE version=?",
    )
    .get(SCHEMA_VERSION);
  if (!record || record.checksum !== digest(INITIAL_SCHEMA)) {
    throw new MeldrailError(
      "SCHEMA_MISMATCH",
      "Migration checksum mismatch",
      9,
    );
  }
}

export class Store {
  readonly db: Database;
  readonly directory: string;

  constructor(options: { home?: string; initialize?: boolean } = {}) {
    this.directory = homePath(options.home);
    const file = join(this.directory, "meldrail.sqlite");
    const initializing = options.initialize === true;
    if (!initializing && !existsSync(file)) {
      throw new MeldrailError(
        "NOT_INITIALIZED",
        "Run 'meldrail init' first",
        3,
      );
    }
    if (initializing)
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.db = new Database(file, { create: initializing });
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA foreign_keys=ON");
    if (initializing) {
      this.db.exec("PRAGMA journal_mode=WAL");
      this.initialize();
      chmodSync(file, 0o600);
    } else {
      assertSchema(this.db);
    }
  }

  private initialize(): void {
    this.write(() => {
      const existingVersion = migrationVersion(this.db);
      if (existingVersion !== 0) {
        assertSchema(this.db);
        return;
      }
      // Migrations and metadata, including bootstrap identities, commit atomically.
      this.db.exec(INITIAL_SCHEMA);
      const timestamp = utc();
      this.db
        .query(
          "INSERT INTO installation (singleton,id,created_at) VALUES (1,?,?)",
        )
        .run(makeId("I"), timestamp);
      this.db
        .query(
          "INSERT INTO agents (id,display_name,provider,created_at) VALUES (?,?,?,?)",
        )
        .run(OPERATOR_AGENT, "Local operator", "local", timestamp);
      this.db
        .query(
          "INSERT INTO sessions (id,agent_id,adapter,status,created_at,last_seen_at) VALUES (?,?,'cli','active',?,?)",
        )
        .run(OPERATOR_SESSION, OPERATOR_AGENT, timestamp, timestamp);
      this.db
        .query(
          "INSERT INTO schema_migrations (version,checksum,installed_at) VALUES (?,?,?)",
        )
        .run(SCHEMA_VERSION, digest(INITIAL_SCHEMA), timestamp);
      this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      this.db
        .query(
          "INSERT INTO events (task_id,actor_session_id,type,payload_json,created_at) VALUES (NULL,?,'system.initialized','{}',?)",
        )
        .run(OPERATOR_SESSION, timestamp);
    });
  }

  write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }

  integrity(): { schema: number; integrity: string; foreignKeyErrors: number } {
    assertSchema(this.db);
    const integrity = this.db
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
      .get();
    const foreignKeyErrors = this.db
      .query<Record<string, unknown>, []>("PRAGMA foreign_key_check")
      .all().length;
    return {
      schema: SCHEMA_VERSION,
      integrity: integrity?.integrity_check ?? "failed",
      foreignKeyErrors,
    };
  }

  close(): void {
    this.db.close();
  }
}
