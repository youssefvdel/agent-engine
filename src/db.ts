import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BitDeskError, ensure } from "./errors.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations.ts";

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
    process.env.BITDESK_HOME ??
    join(homedir(), ".local", "state", "bitdesk");
  return resolve(value);
}

export function objectStoreDir(home?: string): string {
  return join(homePath(home), "objects");
}

export function worktreesDir(home?: string): string {
  return join(homePath(home), "worktrees");
}

export function backupsDir(home?: string): string {
  return join(homePath(home), "backups");
}

export function ensureSecureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Non-fatal on filesystems that disallow chmod; doctor reports mode.
  }
  return dir;
}

export function hardenFileMode(file: string): void {
  if (!existsSync(file)) return;
  try {
    chmodSync(file, 0o600);
  } catch {
    // Non-fatal on filesystems that disallow chmod; doctor reports mode.
  }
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

function assertMigrationChecksums(db: Database, upToVersion: number): void {
  const rows = db
    .query<{ version: number; checksum: string }, []>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    )
    .all();
  const known = new Map<number, string>();
  for (const m of MIGRATIONS) known.set(m.version, digest(m.sql));
  const applied = new Map<number, string>();
  for (const r of rows) {
    const expected = known.get(r.version);
    if (!expected) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Unknown migration version ${r.version} recorded in database`,
        9,
      );
    }
    if (r.checksum !== expected) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Migration ${r.version} checksum mismatch`,
        9,
      );
    }
    applied.set(r.version, r.checksum);
  }
  for (const m of MIGRATIONS) {
    if (m.version > upToVersion) continue;
    if (!applied.has(m.version)) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Missing migration record for version ${m.version}`,
        9,
      );
    }
  }
}

function assertSchema(db: Database): void {
  const version = migrationVersion(db);
  if (version !== SCHEMA_VERSION) {
    const next =
      version < SCHEMA_VERSION
        ? "Run 'bk migrate' to upgrade the database"
        : "Upgrade the bk CLI to match the database schema";
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      `Database schema ${version} does not match supported ${SCHEMA_VERSION}`,
      9,
      next,
    );
  }
  assertMigrationChecksums(db, SCHEMA_VERSION);
}

const ID_TABLES = new Set([
  "projects",
  "repository_bindings",
  "agents",
  "sessions",
  "tasks",
  "assignments",
  "contracts",
  "contract_drafts",
  "requirements",
  "acceptance_checks",
  "research_drafts",
  "plan_drafts",
  "artifacts",
  "snapshots",
  "check_runs",
  "reviews",
  "review_draft_findings",
  "findings",
  "delivery_records",
] as const);
type IdTable = typeof ID_TABLES extends Set<infer T> ? T : never;

export class Store {
  readonly db: Database;
  readonly directory: string;
  readonly file: string;
  readonly lastMigration: {
    from: number;
    to: number;
    applied: number;
    backup: string | null;
  } | null = null;

  constructor(
    options: { home?: string; initialize?: boolean; migrate?: boolean } = {},
  ) {
    this.directory = homePath(options.home);
    this.file = join(this.directory, "bitdesk.sqlite");
    const initializing = options.initialize === true;
    const migrating = options.migrate === true;
    if (!initializing && !existsSync(this.file)) {
      throw new BitDeskError("NOT_INITIALIZED", "Run 'bk init' first", 3);
    }
    if (initializing) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    }
    this.db = new Database(this.file, { create: initializing });
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA foreign_keys=ON");
    if (initializing) {
      this.db.exec("PRAGMA journal_mode=WAL");
      this.lastMigration = this.applyPendingMigrations(true);
      hardenFileMode(this.file);
    } else if (migrating) {
      this.db.exec("PRAGMA journal_mode=WAL");
      this.lastMigration = this.applyPendingMigrations(false);
      hardenFileMode(this.file);
    } else {
      assertSchema(this.db);
    }
  }

  /**
   * Generates the next short sequential ID (`T-1`, `P-1`, `W-1`, ...) for
   * `table`. Ignores any legacy hex IDs. Call inside `store.write()`.
   */
  nextId(prefix: string, table: IdTable): string {
    if (!ID_TABLES.has(table)) {
      throw new BitDeskError("INTERNAL", `Invalid ID table: ${table}`, 9);
    }
    const startIdx = prefix.length + 2; // 1-indexed SQLite SUBSTR past `${prefix}-`
    const pattern = `${prefix}-[0-9]*`;
    const row = this.db
      .query<{ next_n: number }, [number, string, number]>(
        `SELECT COALESCE(MAX(CAST(SUBSTR(id, ?) AS INTEGER)), 0) + 1 AS next_n
         FROM ${table}
         WHERE id GLOB ? AND SUBSTR(id, ?) NOT GLOB '*[^0-9]*'`,
      )
      .get(startIdx, pattern, startIdx);
    return `${prefix}-${row?.next_n ?? 1}`;
  }

  machineId(): string {
    const idFile = join(this.directory, "machine-id");
    if (existsSync(idFile)) {
      const value = readFileSync(idFile, "utf8").trim();
      if (/^M-[0-9a-f]{20}$/.test(value)) return value;
    }
    const created = makeId("M");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(idFile, `${created}\n`, { mode: 0o600 });
    hardenFileMode(idFile);
    return created;
  }

  backup(label: string): string {
    const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
    const stamp = utc().replace(/[:.]/g, "-");
    const target = join(
      this.directory,
      `bitdesk.sqlite.bak-${safeLabel}-${stamp}`,
    );
    const escaped = target.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    hardenFileMode(target);
    return target;
  }

  migrate(): {
    from: number;
    to: number;
    applied: number;
    backup: string | null;
  } {
    return this.applyPendingMigrations(false);
  }

  private applyPendingMigrations(allowFreshBootstrap: boolean): {
    from: number;
    to: number;
    applied: number;
    backup: string | null;
  } {
    const before = migrationVersion(this.db);
    if (before > SCHEMA_VERSION) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Database schema ${before} is newer than supported ${SCHEMA_VERSION}`,
        9,
      );
    }
    if (before > 0) {
      assertMigrationChecksums(this.db, before);
    }
    const pending = MIGRATIONS.filter((m) => m.version > before);
    if (pending.length === 0) {
      assertSchema(this.db);
      return { from: before, to: before, applied: 0, backup: null };
    }
    if (before === 0 && !allowFreshBootstrap) {
      throw new BitDeskError("NOT_INITIALIZED", "Run 'bk init' first", 3);
    }

    // Create an online backup before altering any existing database.
    const backupPath = before > 0 ? this.backup(`v${before}`) : null;
    const needsFkOff = pending.some((m) => m.version === 5 || m.version === 6);
    if (needsFkOff) this.db.exec("PRAGMA foreign_keys=OFF");
    try {
      this.write(() => {
        const current = migrationVersion(this.db);
        if (current > SCHEMA_VERSION) {
          throw new BitDeskError(
            "SCHEMA_MISMATCH",
            `Database schema ${current} is newer than supported ${SCHEMA_VERSION}`,
            9,
          );
        }
        if (current > 0) assertMigrationChecksums(this.db, current);
        const todo = MIGRATIONS.filter((m) => m.version > current);
        const timestamp = utc();
        for (const m of todo) {
          this.db.exec(m.sql);
          if (m.version === 1) {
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
          }
          this.db
            .query(
              "INSERT INTO schema_migrations (version,checksum,installed_at) VALUES (?,?,?)",
            )
            .run(m.version, digest(m.sql), timestamp);
          this.db.exec(`PRAGMA user_version=${m.version}`);
          this.db
            .query(
              "INSERT INTO events (task_id,actor_session_id,type,payload_json,created_at) VALUES (NULL,?,?,?,?)",
            )
            .run(
              OPERATOR_SESSION,
              m.version === 1 ? "system.initialized" : "system.migrated",
              JSON.stringify({ version: m.version, name: m.name }),
              timestamp,
            );
        }
      });
    } finally {
      if (needsFkOff) this.db.exec("PRAGMA foreign_keys=ON");
    }
    if (needsFkOff) {
      const fkErrs = this.db.query("PRAGMA foreign_key_check").all();
      if (fkErrs.length > 0) {
        throw new BitDeskError(
          "SCHEMA_MISMATCH",
          `Foreign key check failed after migration 5 (${fkErrs.length} error(s))`,
          9,
        );
      }
    }

    return {
      from: before,
      to: SCHEMA_VERSION,
      applied: pending.length,
      backup: backupPath,
    };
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
