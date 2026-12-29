import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  backupsDir,
  digest,
  ensureSecureDir,
  hardenFileMode,
  homePath,
  Store,
  utc,
} from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { checkedRepository } from "./git.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations.ts";
import type { ObjectRow, RepositoryBindingRow } from "./model.ts";
import {
  objectRelativePath,
  resolveObjectFile,
  sha256Bytes,
  verifyObjectFile,
} from "./objects.ts";
import { nonempty } from "./validation.ts";

export type BackupManifestObject = {
  sha256: string;
  byte_size: number;
  logical_relative_path: string;
};

export type BackupManifest = {
  schema: number;
  db_sha256: string;
  machine_id: string | null;
  created_at: string;
  objects: BackupManifestObject[];
};

export type BackupResult = {
  dir: string;
  schema: number;
  dbSha256: string;
  machineId: string | null;
  objectCount: number;
  createdAt: string;
};

export type RestoreResult = {
  home: string;
  schema: number;
  objectCount: number;
  machineId: string | null;
};

export type DoctorDetailedResult = {
  schema: number;
  integrity: string;
  foreignKeyErrors: number;
  objectsTotal: number;
  objectsValid: number;
  objectsMissingOrCorrupt: number;
  reposTotal: number;
  reposValid: number;
  reposInvalid: number;
  permsOk: boolean;
  permIssues: string[];
  staleRuns: number;
};

const MACHINE_ID_RE = /^M-[0-9a-f]{20}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function verifyDatabaseIntegrityAndSchema(db: Database): number {
  let versionRow: { user_version: number } | null;
  try {
    versionRow = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get();
  } catch {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      "Backup database is corrupt or unreadable",
      9,
    );
  }
  if (!versionRow) {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      "Cannot read backup database schema version",
      9,
    );
  }
  if (versionRow.user_version !== SCHEMA_VERSION) {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      `Backup schema ${versionRow.user_version} does not match supported ${SCHEMA_VERSION}`,
      9,
    );
  }

  let migrationRows: Array<{ version: number; checksum: string }>;
  try {
    migrationRows = db
      .query<{ version: number; checksum: string }, []>(
        "SELECT version, checksum FROM schema_migrations ORDER BY version",
      )
      .all();
  } catch {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      "Backup database is missing valid schema_migrations table",
      9,
    );
  }

  const known = new Map<number, string>();
  for (const m of MIGRATIONS) known.set(m.version, digest(m.sql));
  const applied = new Map<number, string>();
  for (const r of migrationRows) {
    const expected = known.get(r.version);
    if (!expected) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Unknown migration version ${r.version} in backup database`,
        9,
      );
    }
    if (r.checksum !== expected) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Backup migration ${r.version} checksum mismatch`,
        9,
      );
    }
    applied.set(r.version, r.checksum);
  }
  for (const m of MIGRATIONS) {
    if (m.version > SCHEMA_VERSION) continue;
    if (!applied.has(m.version)) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Missing migration record for version ${m.version} in backup database`,
        9,
      );
    }
  }

  let integrityRow: { integrity_check: string } | null;
  let fkRows: Record<string, unknown>[];
  try {
    integrityRow = db
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
      .get();
    fkRows = db
      .query<Record<string, unknown>, []>("PRAGMA foreign_key_check")
      .all();
  } catch {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      "Backup database failed SQLite integrity check",
      9,
    );
  }

  if (integrityRow?.integrity_check !== "ok") {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      `Backup database integrity check failed: ${integrityRow?.integrity_check ?? "unknown"}`,
      9,
    );
  }
  if (fkRows.length > 0) {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      `Backup database has ${fkRows.length} foreign key error(s)`,
      9,
    );
  }

  return versionRow.user_version;
}

function writeSecureFile(path: string, data: string | Buffer): void {
  ensureSecureDir(dirname(path));
  writeFileSync(path, data, { mode: 0o600 });
  hardenFileMode(path);
}

function cleanupBackupDirOnFailure(
  targetDir: string,
  existedBefore: boolean,
): void {
  try {
    if (!existedBefore) {
      rmSync(targetDir, { recursive: true, force: true });
      return;
    }
    if (existsSync(targetDir)) {
      for (const entry of readdirSync(targetDir)) {
        rmSync(join(targetDir, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // Preserve original backup failure.
  }
}

export function backupStore(store: Store, outDir?: string): BackupResult {
  const createdAt = utc();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const targetDir =
    outDir === undefined
      ? join(backupsDir(store.directory), `backup-${stamp}`)
      : resolve(nonempty(outDir, "backup directory", 2048));

  const existedBefore = existsSync(targetDir);
  if (existedBefore) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(targetDir);
    } catch {
      throw new BitDeskError(
        "IO_FAILURE",
        `Cannot inspect backup directory ${targetDir}`,
        8,
      );
    }
    if (!st.isDirectory()) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Backup destination already exists and is not a directory: ${targetDir}`,
        4,
      );
    }
    if (readdirSync(targetDir).length > 0) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Backup directory already exists and is non-empty: ${targetDir}`,
        4,
      );
    }
  }

  let backupDb: Database | null = null;
  try {
    ensureSecureDir(targetDir);

    let machineId: string | null = null;
    const srcMachineIdPath = join(store.directory, "machine-id");
    if (existsSync(srcMachineIdPath)) {
      let rawMachineId: string;
      try {
        rawMachineId = readFileSync(srcMachineIdPath, "utf8").trim();
      } catch {
        throw new BitDeskError(
          "IO_FAILURE",
          "Failed to read machine-id during backup",
          8,
        );
      }
      ensure(
        MACHINE_ID_RE.test(rawMachineId),
        "IO_FAILURE",
        "Corrupt machine-id file in store directory",
        8,
      );
      machineId = rawMachineId;
      writeSecureFile(join(targetDir, "machine-id"), `${machineId}\n`);
    }

    const backupDbPath = join(targetDir, "bitdesk.sqlite");
    const escaped = backupDbPath.replace(/'/g, "''");
    store.db.exec(`VACUUM INTO '${escaped}'`);
    hardenFileMode(backupDbPath);

    backupDb = new Database(backupDbPath, { readonly: true });
    const schema = verifyDatabaseIntegrityAndSchema(backupDb);
    const objects = backupDb
      .query<ObjectRow, []>("SELECT * FROM objects ORDER BY sha256")
      .all();
    backupDb.close();
    backupDb = null;

    const manifestObjects: BackupManifestObject[] = [];
    for (const row of objects) {
      const buf = verifyObjectFile(store.directory, row);
      const destObjPath = resolveObjectFile(
        targetDir,
        row.logical_relative_path,
      );
      writeSecureFile(destObjPath, buf);
      manifestObjects.push({
        sha256: row.sha256,
        byte_size: row.byte_size,
        logical_relative_path: row.logical_relative_path,
      });
    }

    const dbBytes = readFileSync(backupDbPath);
    const dbSha256 = sha256Bytes(dbBytes);
    const manifest: BackupManifest = {
      schema,
      db_sha256: dbSha256,
      machine_id: machineId,
      created_at: createdAt,
      objects: manifestObjects,
    };
    writeSecureFile(
      join(targetDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    return {
      dir: targetDir,
      schema,
      dbSha256,
      machineId,
      objectCount: manifestObjects.length,
      createdAt,
    };
  } catch (error) {
    if (backupDb) {
      try {
        backupDb.close();
      } catch {
        // Ignore close failure.
      }
    }
    cleanupBackupDirOnFailure(targetDir, existedBefore);
    if (error instanceof BitDeskError) throw error;
    throw new BitDeskError(
      "IO_FAILURE",
      error instanceof Error
        ? `Backup failed: ${error.message}`
        : "Backup failed",
      8,
    );
  }
}

function parseManifest(backupDir: string): BackupManifest {
  const manifestPath = join(backupDir, "manifest.json");
  let rawText: string;
  try {
    const st = statSync(manifestPath);
    if (!st.isFile()) {
      throw new BitDeskError(
        "IO_FAILURE",
        "Backup manifest.json is not a regular file",
        8,
      );
    }
    rawText = readFileSync(manifestPath, "utf8");
  } catch (error) {
    if (error instanceof BitDeskError) throw error;
    throw new BitDeskError(
      "IO_FAILURE",
      `Missing or unreadable backup manifest.json in ${backupDir}`,
      8,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json contains invalid JSON",
      8,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json must be a JSON object",
      8,
    );
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.schema !== "number" || !Number.isInteger(obj.schema)) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json has invalid schema field",
      8,
    );
  }
  if (obj.schema !== SCHEMA_VERSION) {
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      `Backup schema ${obj.schema} does not match supported ${SCHEMA_VERSION}`,
      9,
    );
  }

  if (typeof obj.db_sha256 !== "string" || !SHA256_RE.test(obj.db_sha256)) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json has invalid db_sha256",
      8,
    );
  }

  if (
    obj.machine_id !== null &&
    (typeof obj.machine_id !== "string" || !MACHINE_ID_RE.test(obj.machine_id))
  ) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json has invalid machine_id",
      8,
    );
  }

  if (
    typeof obj.created_at !== "string" ||
    obj.created_at.trim().length === 0
  ) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json has invalid created_at",
      8,
    );
  }

  if (!Array.isArray(obj.objects)) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest.json objects field must be an array",
      8,
    );
  }

  const seenSha = new Set<string>();
  const objects: BackupManifestObject[] = [];
  for (const item of obj.objects) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new BitDeskError(
        "IO_FAILURE",
        "Backup manifest.json contains invalid object entry",
        8,
      );
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.sha256 !== "string" || !SHA256_RE.test(rec.sha256)) {
      throw new BitDeskError(
        "IO_FAILURE",
        "Backup manifest.json object entry has invalid sha256",
        8,
      );
    }
    if (
      typeof rec.byte_size !== "number" ||
      !Number.isSafeInteger(rec.byte_size) ||
      rec.byte_size < 0
    ) {
      throw new BitDeskError(
        "IO_FAILURE",
        `Backup manifest.json object ${rec.sha256.slice(0, 12)} has invalid byte_size`,
        8,
      );
    }
    const expectedPath = objectRelativePath(rec.sha256);
    if (rec.logical_relative_path !== expectedPath) {
      throw new BitDeskError(
        "IO_FAILURE",
        `Backup manifest.json object ${rec.sha256.slice(0, 12)} has invalid logical_relative_path`,
        8,
      );
    }
    if (seenSha.has(rec.sha256)) {
      throw new BitDeskError(
        "IO_FAILURE",
        `Duplicate object ${rec.sha256.slice(0, 12)} in backup manifest.json`,
        8,
      );
    }
    seenSha.add(rec.sha256);
    objects.push({
      sha256: rec.sha256,
      byte_size: rec.byte_size,
      logical_relative_path: rec.logical_relative_path,
    });
  }

  return {
    schema: obj.schema,
    db_sha256: obj.db_sha256,
    machine_id: obj.machine_id,
    created_at: obj.created_at,
    objects,
  };
}

function validateBackupDirectory(backupDir: string): {
  manifest: BackupManifest;
  dbBytes: Buffer;
  objectBuffers: Map<string, Buffer>;
} {
  let dirStat: ReturnType<typeof statSync>;
  try {
    dirStat = statSync(backupDir);
  } catch {
    throw new BitDeskError(
      "IO_FAILURE",
      `Backup directory not found: ${backupDir}`,
      8,
    );
  }
  if (!dirStat.isDirectory()) {
    throw new BitDeskError(
      "IO_FAILURE",
      `Backup path is not a directory: ${backupDir}`,
      8,
    );
  }

  const manifest = parseManifest(backupDir);

  if (manifest.machine_id !== null) {
    const machineFile = join(backupDir, "machine-id");
    let rawMachine: string;
    try {
      const st = statSync(machineFile);
      if (!st.isFile()) {
        throw new BitDeskError(
          "IO_FAILURE",
          "Backup machine-id is not a regular file",
          8,
        );
      }
      rawMachine = readFileSync(machineFile, "utf8").trim();
    } catch (error) {
      if (error instanceof BitDeskError) throw error;
      throw new BitDeskError(
        "IO_FAILURE",
        "Missing or unreadable machine-id in backup directory",
        8,
      );
    }
    if (rawMachine !== manifest.machine_id) {
      throw new BitDeskError(
        "IO_FAILURE",
        "Backup machine-id does not match manifest.json",
        8,
      );
    }
  }

  const backupDbPath = join(backupDir, "bitdesk.sqlite");
  let dbBytes: Buffer;
  try {
    const st = statSync(backupDbPath);
    if (!st.isFile()) {
      throw new BitDeskError(
        "IO_FAILURE",
        "Backup bitdesk.sqlite is not a regular file",
        8,
      );
    }
    dbBytes = readFileSync(backupDbPath);
  } catch (error) {
    if (error instanceof BitDeskError) throw error;
    throw new BitDeskError(
      "IO_FAILURE",
      "Missing or unreadable bitdesk.sqlite in backup directory",
      8,
    );
  }

  if (sha256Bytes(dbBytes) !== manifest.db_sha256) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup database SHA-256 does not match manifest.json",
      8,
    );
  }

  let backupDb: Database | null = null;
  let dbObjects: ObjectRow[];
  try {
    backupDb = new Database(backupDbPath, { readonly: true });
    const dbVersion = verifyDatabaseIntegrityAndSchema(backupDb);
    if (dbVersion !== manifest.schema) {
      throw new BitDeskError(
        "SCHEMA_MISMATCH",
        `Backup database schema ${dbVersion} does not match manifest schema ${manifest.schema}`,
        9,
      );
    }
    dbObjects = backupDb
      .query<ObjectRow, []>("SELECT * FROM objects ORDER BY sha256")
      .all();
  } catch (error) {
    if (error instanceof BitDeskError) throw error;
    throw new BitDeskError(
      "SCHEMA_MISMATCH",
      "Failed to validate backup SQLite database",
      9,
    );
  } finally {
    if (backupDb) {
      try {
        backupDb.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  const manifestBySha = new Map<string, BackupManifestObject>();
  for (const mObj of manifest.objects) {
    manifestBySha.set(mObj.sha256, mObj);
  }
  if (dbObjects.length !== manifestBySha.size) {
    throw new BitDeskError(
      "IO_FAILURE",
      "Backup manifest object list does not match database objects table",
      8,
    );
  }
  for (const dbObj of dbObjects) {
    const mObj = manifestBySha.get(dbObj.sha256);
    if (
      !mObj ||
      mObj.byte_size !== dbObj.byte_size ||
      mObj.logical_relative_path !== dbObj.logical_relative_path
    ) {
      throw new BitDeskError(
        "IO_FAILURE",
        `Backup manifest mismatch for object ${dbObj.sha256.slice(0, 12)}`,
        8,
      );
    }
  }

  const objectBuffers = new Map<string, Buffer>();
  for (const dbObj of dbObjects) {
    const buf = verifyObjectFile(backupDir, dbObj);
    objectBuffers.set(dbObj.sha256, buf);
  }

  return { manifest, dbBytes, objectBuffers };
}

export function restoreStore(
  homeDir: string,
  backupDir: string,
  force: boolean,
): RestoreResult {
  const resolvedHome = homePath(homeDir);
  const resolvedBackup = resolve(nonempty(backupDir, "backup directory", 2048));

  // Pre-validate backup completely before touching homeDir.
  const validated = validateBackupDirectory(resolvedBackup);

  const targetDbPath = join(resolvedHome, "bitdesk.sqlite");
  if (existsSync(resolvedHome)) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(resolvedHome);
    } catch {
      throw new BitDeskError(
        "IO_FAILURE",
        `Cannot access target home directory ${resolvedHome}`,
        8,
      );
    }
    if (!st.isDirectory()) {
      throw new BitDeskError(
        "IO_FAILURE",
        `Target home path is not a directory: ${resolvedHome}`,
        8,
      );
    }
    if (existsSync(targetDbPath) && !force) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `Store database already exists at ${targetDbPath}; pass --force to overwrite`,
        4,
      );
    }
  }

  ensureSecureDir(resolvedHome);
  const stagingDir = ensureSecureDir(
    join(
      resolvedHome,
      `.restore-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
    ),
  );

  try {
    const stagedDbPath = join(stagingDir, "bitdesk.sqlite");
    writeSecureFile(stagedDbPath, validated.dbBytes);

    if (validated.manifest.machine_id !== null) {
      writeSecureFile(
        join(stagingDir, "machine-id"),
        `${validated.manifest.machine_id}\n`,
      );
    }

    const stagedObjectsDir = ensureSecureDir(join(stagingDir, "objects"));
    for (const mObj of validated.manifest.objects) {
      const buf = validated.objectBuffers.get(mObj.sha256)!;
      const destObjPath = resolveObjectFile(
        stagingDir,
        mObj.logical_relative_path,
      );
      writeSecureFile(destObjPath, buf);
    }

    // Remove stale WAL/SHM/journal sidecars before swapping in restored database.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${targetDbPath}${suffix}`, { force: true });
    }

    renameSync(stagedDbPath, targetDbPath);
    hardenFileMode(targetDbPath);

    if (validated.manifest.machine_id !== null) {
      const targetMachinePath = join(resolvedHome, "machine-id");
      renameSync(join(stagingDir, "machine-id"), targetMachinePath);
      hardenFileMode(targetMachinePath);
    }

    const targetObjectsDir = join(resolvedHome, "objects");
    let oldObjectsBackup: string | null = null;
    if (existsSync(targetObjectsDir)) {
      oldObjectsBackup = join(
        resolvedHome,
        `.objects-old-${process.pid}-${randomBytes(6).toString("hex")}`,
      );
      renameSync(targetObjectsDir, oldObjectsBackup);
    }
    renameSync(stagedObjectsDir, targetObjectsDir);
    if (oldObjectsBackup !== null) {
      rmSync(oldObjectsBackup, { recursive: true, force: true });
    }

    const reopened = new Store({ home: resolvedHome });
    try {
      const check = reopened.integrity();
      ensure(
        check.integrity === "ok" && check.foreignKeyErrors === 0,
        "SCHEMA_MISMATCH",
        "Restored database failed integrity check",
        9,
      );
    } finally {
      reopened.close();
    }

    return {
      home: resolvedHome,
      schema: validated.manifest.schema,
      objectCount: validated.manifest.objects.length,
      machineId: validated.manifest.machine_id,
    };
  } catch (error) {
    if (error instanceof BitDeskError) throw error;
    throw new BitDeskError(
      "IO_FAILURE",
      error instanceof Error
        ? `Restore failed: ${error.message}`
        : "Restore failed",
      8,
    );
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup error.
    }
  }
}

export function doctorDetailed(store: Store): DoctorDetailedResult {
  const base = store.integrity();

  const permIssues: string[] = [];
  const checkMode = (target: string, expected: number, label: string) => {
    try {
      const st = statSync(target);
      const actual = st.mode & 0o777;
      if (actual !== expected) {
        permIssues.push(
          `${label} mode=${actual.toString(8).padStart(4, "0")} expected=${expected.toString(8).padStart(4, "0")}`,
        );
      }
    } catch {
      permIssues.push(`${label} unreadable`);
    }
  };

  checkMode(store.directory, 0o700, "home");
  checkMode(store.file, 0o600, "db");
  const machineIdPath = join(store.directory, "machine-id");
  let machineId: string | null = null;
  if (existsSync(machineIdPath)) {
    checkMode(machineIdPath, 0o600, "machine-id");
    try {
      const raw = readFileSync(machineIdPath, "utf8").trim();
      if (MACHINE_ID_RE.test(raw)) {
        machineId = raw;
      } else {
        permIssues.push("machine-id invalid");
      }
    } catch {
      permIssues.push("machine-id unreadable");
    }
  }

  const objectRows = store.db
    .query<ObjectRow, []>("SELECT * FROM objects ORDER BY sha256")
    .all();
  let objectsValid = 0;
  let objectsMissingOrCorrupt = 0;
  for (const row of objectRows) {
    try {
      verifyObjectFile(store.directory, row);
      objectsValid++;
    } catch {
      objectsMissingOrCorrupt++;
    }
  }

  const bindings =
    machineId === null
      ? []
      : store.db
          .query<RepositoryBindingRow, [string]>(
            "SELECT * FROM repository_bindings WHERE machine_id=? ORDER BY id",
          )
          .all(machineId);

  let reposValid = 0;
  let reposInvalid = 0;
  for (const binding of bindings) {
    try {
      if (!existsSync(binding.absolute_path)) {
        reposInvalid++;
        continue;
      }
      const repo = checkedRepository(binding.absolute_path);
      if (
        repo.path === binding.absolute_path &&
        repo.gitDir === binding.git_dir &&
        repo.format === binding.object_format
      ) {
        reposValid++;
      } else {
        reposInvalid++;
      }
    } catch {
      reposInvalid++;
    }
  }

  const staleRow = store.db
    .query<{ cnt: number }, [string]>(
      "SELECT count(*) AS cnt FROM check_runs WHERE status='running' AND lease_expires_at <= ?",
    )
    .get(utc());

  return {
    schema: base.schema,
    integrity: base.integrity,
    foreignKeyErrors: base.foreignKeyErrors,
    objectsTotal: objectRows.length,
    objectsValid,
    objectsMissingOrCorrupt,
    reposTotal: bindings.length,
    reposValid,
    reposInvalid,
    permsOk: permIssues.length === 0,
    permIssues,
    staleRuns: staleRow?.cnt ?? 0,
  };
}

const DEFAULT_AUTO_BACKUP_KEEP = 5;

function parseAutoBackupKeep(): number {
  const raw = process.env.BITDESK_AUTO_BACKUP_KEEP;
  if (!raw) return DEFAULT_AUTO_BACKUP_KEEP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_AUTO_BACKUP_KEEP;
}

/**
 * Create an automatic backup under `backups/auto-<stamp>-<taskId>/` and prune
 * older `auto-*` backups while leaving manual and pre-migration backups intact.
 */
export function autoBackupOnDeliver(store: Store, taskId: string): string {
  const safeTask = taskId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
  const stamp = utc().replace(/[:.]/g, "-");
  const root = backupsDir(store.directory);
  const targetDir = join(root, `auto-${stamp}-${safeTask}`);
  const res = backupStore(store, targetDir);

  const keep = parseAutoBackupKeep();
  try {
    const autos = readdirSync(root)
      .filter((name) => name.startsWith("auto-"))
      .sort();
    while (autos.length > keep) {
      const oldest = autos.shift()!;
      rmSync(join(root, oldest), { recursive: true, force: true });
    }
  } catch {
    // Non-fatal pruning error; new backup already succeeded.
  }

  return res.dir;
}
