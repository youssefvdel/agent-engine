import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { Store } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import type { ObjectRow } from "./model.ts";
import {
  recordObjectRow,
  sha256Bytes,
  verifyObjectFile,
  writeObjectBlob,
} from "./objects.ts";
import { identifier, nonempty } from "./validation.ts";

export type TaskBundle = {
  format: "bitdesk-task-bundle/v1";
  schema: number;
  exportedAt: string;
  taskId: string;
  tables: {
    projects: Record<string, unknown>[];
    repository_bindings: Record<string, unknown>[];
    agents: Record<string, unknown>[];
    sessions: Record<string, unknown>[];
    tasks: Record<string, unknown>[];
    contracts: Record<string, unknown>[];
    requirements: Record<string, unknown>[];
    acceptance_checks: Record<string, unknown>[];
    check_requirements: Record<string, unknown>[];
    snapshots: Record<string, unknown>[];
    artifacts: Record<string, unknown>[];
    artifact_requirements: Record<string, unknown>[];
    objects: Record<string, unknown>[];
    check_runs: Record<string, unknown>[];
    reviews: Record<string, unknown>[];
    findings: Record<string, unknown>[];
    review_draft_findings: Record<string, unknown>[];
    finding_resolutions: Record<string, unknown>[];
    delivery_records: Record<string, unknown>[];
    messages: Record<string, unknown>[];
    message_deliveries: Record<string, unknown>[];
    events: Record<string, unknown>[];
  };
  blobs: Array<{
    sha256: string;
    byteSize: number;
    mediaType: string;
    redacted: number;
    base64: string;
  }>;
};

function collectObjectShas(
  checkRuns: Record<string, unknown>[],
  artifacts: Record<string, unknown>[],
  messages: Record<string, unknown>[],
): Set<string> {
  const shas = new Set<string>();
  for (const r of checkRuns) {
    if (typeof r.stdout_sha256 === "string") shas.add(r.stdout_sha256);
    if (typeof r.stderr_sha256 === "string") shas.add(r.stderr_sha256);
  }
  for (const a of artifacts) {
    if (typeof a.body_json === "string") {
      try {
        const body = JSON.parse(a.body_json) as { evidence?: unknown };
        if (Array.isArray(body.evidence)) {
          for (const ev of body.evidence) {
            if (ev && typeof ev === "object") {
              const sha = (ev as Record<string, unknown>).sha256;
              if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) {
                shas.add(sha);
              }
            }
          }
        }
      } catch {
        // Ignore malformed body_json.
      }
    }
  }
  for (const m of messages) {
    if (typeof m.body === "string") {
      for (const hit of m.body.matchAll(
        /\[attachment:[^\]]+\s+sha=([0-9a-f]{64})/g,
      )) {
        shas.add(hit[1]!);
      }
    }
  }
  return shas;
}

export function exportTaskBundle(
  store: Store,
  taskId: string,
  outPath: string,
): { taskId: string; outPath: string; blobs: number; bytes: number } {
  const cleanTaskId = identifier(taskId, "task");
  const task = store.db
    .query<Record<string, unknown>, [string]>("SELECT * FROM tasks WHERE id=?")
    .get(cleanTaskId);
  ensure(task, "NOT_FOUND", `Task ${cleanTaskId} not found`, 3);

  const projectId = String(task.project_id);
  const projects = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM projects WHERE id=?",
    )
    .all(projectId);
  const repository_bindings = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM repository_bindings WHERE project_id=?",
    )
    .all(projectId);
  const contracts = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM contracts WHERE task_id=? ORDER BY revision",
    )
    .all(cleanTaskId);
  const contractIds = contracts.map((c) => String(c.id));
  const byIn = (table: string, col: string, ids: string[]) => {
    if (ids.length === 0) return [] as Record<string, unknown>[];
    const ph = ids.map(() => "?").join(",");
    return store.db
      .query<Record<string, unknown>, string[]>(
        `SELECT * FROM ${table} WHERE ${col} IN (${ph})`,
      )
      .all(...ids);
  };

  const requirements = byIn("requirements", "contract_id", contractIds);
  const acceptance_checks = byIn(
    "acceptance_checks",
    "contract_id",
    contractIds,
  );
  const check_requirements = byIn(
    "check_requirements",
    "contract_id",
    contractIds,
  );
  const snapshots = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM snapshots WHERE task_id=?",
    )
    .all(cleanTaskId);
  const artifacts = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM artifacts WHERE task_id=? ORDER BY CASE kind WHEN 'research' THEN 0 WHEN 'plan' THEN 1 ELSE 2 END, revision",
    )
    .all(cleanTaskId);
  const artifactIds = artifacts.map((a) => String(a.id));
  const artifact_requirements = byIn(
    "artifact_requirements",
    "artifact_id",
    artifactIds,
  );
  const check_runs = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM check_runs WHERE task_id=? ORDER BY created_at, id",
    )
    .all(cleanTaskId);
  const reviews = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM reviews WHERE task_id=? ORDER BY created_at, id",
    )
    .all(cleanTaskId);
  const reviewIds = reviews.map((r) => String(r.id));
  const findings = byIn("findings", "review_id", reviewIds);
  const findingIds = findings.map((f) => String(f.id));
  const review_draft_findings = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM review_draft_findings WHERE task_id=?",
    )
    .all(cleanTaskId);
  const finding_resolutions = byIn(
    "finding_resolutions",
    "finding_id",
    findingIds,
  );
  const delivery_records = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM delivery_records WHERE task_id=?",
    )
    .all(cleanTaskId);
  const messages = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM messages WHERE task_id=? ORDER BY id",
    )
    .all(cleanTaskId);
  const messageIds = messages.map((m) => String(m.id));
  const message_deliveries = byIn(
    "message_deliveries",
    "message_id",
    messageIds,
  );
  const events = store.db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM events WHERE task_id=? ORDER BY seq",
    )
    .all(cleanTaskId);

  const sessionIds = new Set<string>();
  const addSid = (v: unknown) => {
    if (typeof v === "string" && v.length > 0) sessionIds.add(v);
  };
  addSid(task.created_by_session_id);
  for (const c of contracts) addSid(c.sealed_by_session_id);
  for (const a of artifacts) addSid(a.created_by_session_id);
  for (const cr of check_runs) addSid(cr.initiated_by_session_id);
  for (const r of reviews) addSid(r.reviewer_session_id);
  for (const rdf of review_draft_findings) addSid(rdf.reviewer_session_id);
  for (const fr of finding_resolutions) addSid(fr.resolved_by_session_id);
  for (const d of delivery_records) addSid(d.delivered_by_session_id);
  for (const m of messages) addSid(m.sender_session_id);
  for (const md of message_deliveries) addSid(md.target_session_id);
  for (const e of events) addSid(e.actor_session_id);

  const sessions = byIn("sessions", "id", Array.from(sessionIds));
  const agentIds = Array.from(new Set(sessions.map((s) => String(s.agent_id))));
  const agents = byIn("agents", "id", agentIds);

  const referencedShas = collectObjectShas(check_runs, artifacts, messages);
  const objects = byIn("objects", "sha256", Array.from(referencedShas));
  const blobs: TaskBundle["blobs"] = [];
  for (const obj of objects) {
    const buf = verifyObjectFile(store.directory, obj as ObjectRow);
    blobs.push({
      sha256: String(obj.sha256),
      byteSize: Number(obj.byte_size),
      mediaType: String(obj.media_type),
      redacted: Number(obj.redacted),
      base64: buf.toString("base64"),
    });
  }

  const bundle: TaskBundle = {
    format: "bitdesk-task-bundle/v1",
    schema: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    taskId: cleanTaskId,
    tables: {
      projects,
      repository_bindings,
      agents,
      sessions,
      tasks: [task],
      contracts,
      requirements,
      acceptance_checks,
      check_requirements,
      snapshots,
      artifacts,
      artifact_requirements,
      objects,
      check_runs,
      reviews,
      findings,
      review_draft_findings,
      finding_resolutions,
      delivery_records,
      messages,
      message_deliveries,
      events,
    },
    blobs,
  };

  const dest = resolve(nonempty(outPath, "out path", 2048));
  mkdirSync(dirname(dest), { recursive: true });
  const encoded = Buffer.from(JSON.stringify(bundle), "utf8");
  writeFileSync(dest, encoded, { mode: 0o600 });
  return {
    taskId: cleanTaskId,
    outPath: dest,
    blobs: blobs.length,
    bytes: encoded.byteLength,
  };
}

function insertRow(
  store: Store,
  table: string,
  row: Record<string, unknown>,
  ignore = false,
): void {
  const cols = Object.keys(row);
  if (cols.length === 0) return;
  const placeholders = cols.map(() => "?").join(",");
  const mode = ignore ? "INSERT OR IGNORE" : "INSERT";
  const values = cols.map((c) => {
    const v = row[c];
    if (
      v === null ||
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "bigint"
    ) {
      return v;
    }
    return JSON.stringify(v);
  });
  store.db
    .query(`${mode} INTO ${table}(${cols.join(",")}) VALUES (${placeholders})`)
    .run(...values);
}

export function importTaskBundle(
  store: Store,
  bundlePath: string,
): { taskId: string; blobs: number; events: number } {
  const full = resolve(nonempty(bundlePath, "bundle path", 2048));
  ensure(existsSync(full), "NOT_FOUND", `Bundle not found: ${bundlePath}`, 3);
  const st = statSync(full);
  ensure(
    st.isFile(),
    "INVALID_INPUT",
    `Bundle is not a file: ${bundlePath}`,
    2,
  );

  let bundle: TaskBundle;
  try {
    bundle = JSON.parse(readFileSync(full, "utf8")) as TaskBundle;
  } catch {
    throw new BitDeskError("INVALID_INPUT", "Invalid bundle JSON", 2);
  }
  ensure(
    bundle &&
      bundle.format === "bitdesk-task-bundle/v1" &&
      bundle.tables &&
      Array.isArray(bundle.tables.tasks) &&
      bundle.tables.tasks.length === 1 &&
      Array.isArray(bundle.blobs),
    "INVALID_INPUT",
    "Unrecognized task bundle format",
    2,
  );
  ensure(
    bundle.schema <= SCHEMA_VERSION,
    "SCHEMA_MISMATCH",
    `Bundle schema ${bundle.schema} is newer than supported ${SCHEMA_VERSION}`,
    9,
  );

  // Verify and stage all blobs BEFORE opening the SQLite write transaction.
  const stagedBlobs = bundle.blobs.map((b) => {
    const buf = Buffer.from(b.base64, "base64");
    ensure(
      buf.byteLength === b.byteSize && sha256Bytes(buf) === b.sha256,
      "IO_FAILURE",
      `Bundle blob checksum mismatch for ${b.sha256.slice(0, 12)}`,
      8,
    );
    return writeObjectBlob(
      store.directory,
      buf,
      b.mediaType,
      b.redacted === 1 ? 1 : 0,
    );
  });

  const taskRow = bundle.tables.tasks[0]!;
  const taskId = String(taskRow.id);
  const existing = store.db
    .query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id=?")
    .get(taskId);
  ensure(
    !existing,
    "ALREADY_EXISTS",
    `Task ${taskId} already exists in target database`,
    4,
  );

  store.write(() => {
    const t = bundle.tables;
    for (const row of t.projects) insertRow(store, "projects", row, true);
    for (const row of t.repository_bindings) {
      insertRow(store, "repository_bindings", row, true);
    }
    for (const row of t.agents) insertRow(store, "agents", row, true);
    for (const row of t.sessions) insertRow(store, "sessions", row, true);

    // Insert task with NULL active pointers and initial stage 'draft' so FK/trigger checks pass in order.
    const finalStage = String(taskRow.stage);
    const hasDelivery = t.delivery_records.length > 0;
    insertRow(store, "tasks", {
      ...taskRow,
      stage: hasDelivery ? "verified" : finalStage,
      current_contract_id: null,
      current_plan_id: null,
      current_work_id: null,
    });

    for (const row of t.contracts) insertRow(store, "contracts", row);
    for (const row of t.requirements) insertRow(store, "requirements", row);
    for (const row of t.acceptance_checks) {
      insertRow(store, "acceptance_checks", row);
    }
    for (const row of t.check_requirements) {
      insertRow(store, "check_requirements", row);
    }
    for (const row of t.snapshots) insertRow(store, "snapshots", row);
    for (const row of t.artifacts) insertRow(store, "artifacts", row);
    for (const row of t.artifact_requirements) {
      insertRow(store, "artifact_requirements", row);
    }
    for (const meta of stagedBlobs) recordObjectRow(store.db, meta);
    for (const row of t.check_runs) insertRow(store, "check_runs", row);
    for (const row of t.reviews) insertRow(store, "reviews", row);
    for (const row of t.findings) insertRow(store, "findings", row);
    for (const row of t.review_draft_findings) {
      insertRow(store, "review_draft_findings", row);
    }
    for (const row of t.finding_resolutions) {
      insertRow(store, "finding_resolutions", row);
    }

    // Wire active pointers before delivery_records guard runs.
    store.db
      .query(
        "UPDATE tasks SET current_contract_id=?, current_plan_id=?, current_work_id=? WHERE id=?",
      )
      .run(
        (taskRow.current_contract_id as string | null) ?? null,
        (taskRow.current_plan_id as string | null) ?? null,
        (taskRow.current_work_id as string | null) ?? null,
        taskId,
      );

    for (const row of t.delivery_records) {
      insertRow(store, "delivery_records", row);
    }
    if (hasDelivery && finalStage !== "verified") {
      store.db
        .query("UPDATE tasks SET stage=? WHERE id=?")
        .run(finalStage, taskId);
    }

    const msgIdMap = new Map<number, number>();
    for (const row of t.messages) {
      const oldId = Number(row.id);
      const { id: _ignored, ...rest } = row;
      void _ignored;
      insertRow(store, "messages", rest);
      const newRow = store.db
        .query<{ id: number }, []>("SELECT last_insert_rowid() AS id")
        .get()!;
      msgIdMap.set(oldId, newRow.id);
    }
    for (const row of t.message_deliveries) {
      const mapped = msgIdMap.get(Number(row.message_id));
      if (mapped === undefined) continue;
      const { id: _ignored, ...rest } = row;
      void _ignored;
      insertRow(
        store,
        "message_deliveries",
        { ...rest, message_id: mapped },
        true,
      );
    }
    for (const row of t.events) {
      const { seq: _ignored, ...rest } = row;
      void _ignored;
      insertRow(store, "events", rest);
    }
  });

  return {
    taskId,
    blobs: stagedBlobs.length,
    events: bundle.tables.events.length,
  };
}
