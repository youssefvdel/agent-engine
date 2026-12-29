import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  ensureSecureDir,
  hardenFileMode,
  objectStoreDir,
  utc,
  type Store,
} from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import type { ObjectRow } from "./model.ts";
import { nonnegativeInteger, sha256Hex } from "./validation.ts";

export type StagedObjectMeta = {
  sha256: string;
  byteSize: number;
  logicalRelativePath: string;
  mediaType: string;
  redacted: 0 | 1;
};

export function sha256Bytes(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function objectRelativePath(sha256: string): string {
  const clean = sha256Hex(sha256);
  return `objects/sha256/${clean.slice(0, 2)}/${clean}`;
}

export function resolveObjectFile(homeDir: string, relPath: string): string {
  const base = resolve(homeDir);
  const full = resolve(base, relPath);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new BitDeskError(
      "IO_FAILURE",
      `Object path escapes home directory: ${relPath}`,
      8,
    );
  }
  return full;
}

export function writeObjectBlob(
  homeDir: string,
  content: string | Uint8Array,
  mediaType = "text/plain; charset=utf-8",
  redacted: 0 | 1 = 1,
): StagedObjectMeta {
  const buf =
    typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha = sha256Bytes(buf);
  const prefix = sha.slice(0, 2);
  const objectsRoot = ensureSecureDir(objectStoreDir(homeDir));
  const shaRoot = ensureSecureDir(join(objectsRoot, "sha256"));
  const bucketDir = ensureSecureDir(join(shaRoot, prefix));
  const target = join(bucketDir, sha);
  const logicalRelativePath = objectRelativePath(sha);

  if (existsSync(target)) {
    try {
      const existing = readFileSync(target);
      if (sha256Bytes(existing) === sha) {
        hardenFileMode(target);
        return {
          sha256: sha,
          byteSize: buf.byteLength,
          logicalRelativePath,
          mediaType,
          redacted,
        };
      }
    } catch {
      // Overwrite corrupted/unreadable object via atomic rename below.
    }
  }

  const tmp = join(
    bucketDir,
    `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmp, buf, { mode: 0o600 });
    hardenFileMode(tmp);
    renameSync(tmp, target);
    hardenFileMode(target);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw new BitDeskError(
      "IO_FAILURE",
      `Failed to write object blob ${sha.slice(0, 12)}`,
      8,
    );
  }

  return {
    sha256: sha,
    byteSize: buf.byteLength,
    logicalRelativePath,
    mediaType,
    redacted,
  };
}

export function recordObjectRow(
  db: Database,
  meta: StagedObjectMeta,
  createdAt = utc(),
): ObjectRow {
  const existing = db
    .query<ObjectRow, [string]>("SELECT * FROM objects WHERE sha256=?")
    .get(meta.sha256);
  if (existing) {
    ensure(
      existing.byte_size === meta.byteSize &&
        existing.logical_relative_path === meta.logicalRelativePath,
      "IO_FAILURE",
      `Object metadata mismatch for ${meta.sha256}`,
      8,
    );
    return existing;
  }
  db.query(
    "INSERT INTO objects(sha256,byte_size,media_type,logical_relative_path,redacted,created_at) VALUES (?,?,?,?,?,?)",
  ).run(
    meta.sha256,
    meta.byteSize,
    meta.mediaType,
    meta.logicalRelativePath,
    meta.redacted,
    createdAt,
  );
  return db
    .query<ObjectRow, [string]>("SELECT * FROM objects WHERE sha256=?")
    .get(meta.sha256)!;
}

export function verifyObjectFile(homeDir: string, row: ObjectRow): Buffer {
  const file = resolveObjectFile(homeDir, row.logical_relative_path);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(file);
  } catch {
    throw new BitDeskError(
      "IO_FAILURE",
      `Missing object blob ${row.sha256.slice(0, 12)}`,
      8,
    );
  }
  if (!st.isFile()) {
    throw new BitDeskError(
      "IO_FAILURE",
      `Corrupt object entry ${row.sha256.slice(0, 12)}`,
      8,
    );
  }
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch {
    throw new BitDeskError(
      "IO_FAILURE",
      `Unreadable object blob ${row.sha256.slice(0, 12)}`,
      8,
    );
  }
  if (buf.byteLength !== row.byte_size || sha256Bytes(buf) !== row.sha256) {
    throw new BitDeskError(
      "IO_FAILURE",
      `Object checksum mismatch for ${row.sha256.slice(0, 12)}`,
      8,
    );
  }
  return buf;
}

export const MAX_EXCERPT_LINES = 5000;

export function resolveObjectSha(store: Store, prefixOrFull: string): string {
  const clean = prefixOrFull.trim();
  if (/^[0-9a-f]{64}$/.test(clean)) return clean;
  ensure(
    /^[0-9a-f]{7,63}$/.test(clean),
    "INVALID_INPUT",
    `Invalid object SHA or prefix: ${clean}`,
    2,
  );
  const matches = store.db
    .query<{ sha256: string }, [string]>(
      "SELECT sha256 FROM objects WHERE sha256 LIKE ? LIMIT 2",
    )
    .all(`${clean}%`);
  ensure(matches.length > 0, "NOT_FOUND", `Object ${clean} not found`, 3);
  ensure(
    matches.length === 1,
    "INVALID_INPUT",
    `Ambiguous object SHA prefix ${clean}; pass more hex characters`,
    2,
  );
  return matches[0]!.sha256;
}

export function readObjectExcerpt(
  store: Store,
  sha256: string,
  maxLines = 40,
  maxBytes = 4096,
  offset = 0,
): { row: ObjectRow; excerpt: string; truncated: boolean } {
  const cleanSha = sha256Hex(sha256, "object sha256");
  const lineCap = nonnegativeInteger(maxLines, "lines", MAX_EXCERPT_LINES);
  ensure(
    lineCap >= 1,
    "INVALID_INPUT",
    `lines must be between 1 and ${MAX_EXCERPT_LINES}`,
    2,
  );
  const startOffset = nonnegativeInteger(
    offset,
    "offset",
    Number.MAX_SAFE_INTEGER,
  );
  const row = store.db
    .query<ObjectRow, [string]>("SELECT * FROM objects WHERE sha256=?")
    .get(cleanSha);
  ensure(row, "NOT_FOUND", `Object ${cleanSha.slice(0, 12)} not found`, 3);
  const buf = verifyObjectFile(store.directory, row);
  const fullText = buf.toString("utf8");
  const allLines = fullText.split("\n");
  if (allLines.length > 1 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  let truncated = false;
  let selected = allLines;
  if (startOffset > 0) {
    selected = selected.slice(startOffset);
  }
  if (selected.length > lineCap) {
    selected = selected.slice(0, lineCap);
    truncated = true;
  }
  let text = selected.join("\n");
  const textBuf = Buffer.from(text, "utf8");
  if (textBuf.byteLength > maxBytes) {
    let end = maxBytes;
    while (end > 0 && (textBuf[end]! & 0xc0) === 0x80) end--;
    text = textBuf.subarray(0, end).toString("utf8");
    truncated = true;
  }
  return { row, excerpt: text, truncated };
}
