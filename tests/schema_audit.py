#!/usr/bin/env python3
"""Non-production adversarial DDL audit for docs/schema-target.sql.

Uses only stdlib sqlite3, an in-memory DB, and synthetic fixtures. No user data.
"""
from __future__ import annotations

import re
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "db" / "schema-target.sql"
MIGRATIONS_TS = ROOT / "src" / "migrations.ts"
ZERO = "0" * 64
ONE = "1" * 64
A40 = "a" * 40
B40 = "b" * 40
TOTAL = [0]


def query(db: sqlite3.Connection, sql: str, params: tuple[object, ...] = ()) -> object:
    return db.execute(sql, params).fetchone()


def accepted(db: sqlite3.Connection, label: str, statement: str, *args: object) -> None:
    db.execute("SAVEPOINT acceptance")
    try:
        db.execute(statement, args)
        db.execute("RELEASE acceptance")
    except Exception:
        db.execute("ROLLBACK TO acceptance")
        db.execute("RELEASE acceptance")
        raise
    TOTAL[0] += 1
    print(f"PASS allowed: {label}")


def rejected(db: sqlite3.Connection, label: str, statement: str, *args: object) -> None:
    db.execute("SAVEPOINT rejection")
    caught = False
    try:
        db.execute(statement, args)
    except sqlite3.IntegrityError:
        caught = True
    finally:
        db.execute("ROLLBACK TO rejection")
        db.execute("RELEASE rejection")
    if not caught:
        raise AssertionError(f"DDL accepted invalid operation: {label}")
    TOTAL[0] += 1
    print(f"PASS denied: {label}")


def main() -> None:
    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA.read_text())
    db.execute("PRAGMA foreign_keys=ON")
    assert query(db, "PRAGMA foreign_keys") == (1,)
    count = query(db, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")[0]
    assert count == 29, count

    # Synthetic project, agents and sessions.
    for p in ("P1", "P2"):
        db.execute("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,?,?)", (p,p,"2026-01-01","2026-01-01"))
    db.execute("INSERT INTO repository_bindings VALUES ('B1','P1','linux','/tmp/p1','/tmp/p1/.git','sha1','now')")
    db.execute("INSERT INTO repository_bindings VALUES ('B2','P2','linux','/tmp/p2','/tmp/p2/.git','sha1','now')")
    for ag in ("A1","A2"):
        db.execute("INSERT INTO agents(id,display_name,provider,registered_at) VALUES (?,?,?,?)", (ag,ag,"local","now"))
    for sid, ag in (("S1","A1"),("S2","A2"),("S3","A1")):
        db.execute("INSERT INTO sessions(id,agent_id,adapter,created_at,last_seen_at) VALUES (?,?,'cli','now','now')", (sid,ag))
    for tid, pid, sid in (("T1","P1","S1"),("T2","P2","S2"),("T3","P1","S1")):
        db.execute("""INSERT INTO tasks(id,project_id,human_key,title,goal,created_by_session_id,created_at,updated_at)
                   VALUES (?,?,?,?,?,?,?,?)""", (tid,pid,tid,tid,"goal",sid,"now","now"))
    for po, pi in (("PO1","P1"),("PO2","P2")):
        db.execute("""INSERT INTO policies(id,project_id,revision,policy_json,content_sha256,created_at)
                   VALUES (?,?,1,'{}',?,'now')""", (po,pi,ZERO))
    for ci, ti, si in (("C1","T1","S1"),("C2","T2","S2")):
        db.execute("""INSERT INTO contracts(id,task_id,revision,body_json,content_sha256,submitted_by_session_id,created_at)
                   VALUES (?,?,1,'{}',?,?,'now')""", (ci,ti,ZERO,si))
    for req, ci in (("R1","C1"),("R2","C2")):
        db.execute("INSERT INTO requirements VALUES (?,?,?,'description','must')", (req,ci,req))
    for ck, ci in (("CK1","C1"),("CK2","C2")):
        db.execute("INSERT INTO acceptance_checks(id,contract_id,check_key,description,argv_json,timeout_ms) VALUES (?,?,?,'description','[\"bun\",\"test\"]',1000)",(ck,ci,ck))
    for sn, task, binding in (("G1","T1","B1"),("G2","T2","B2")):
        db.execute("INSERT INTO snapshots(id,task_id,repository_binding_id,commit_oid,tree_oid,object_format,git_status_sha256,captured_at) VALUES (?,?,?,?,?,'sha1',?,'now')",
                   (sn,task,binding,A40,B40,ZERO))
    for name,task,kind,contract,plan,snapshot,author in (
        ("PL1","T1","plan","C1",None,None,"S1"),
        ("W1","T1","work","C1","PL1","G1","S1"),
        ("PL2","T2","plan","C2",None,None,"S2"),
    ):
        db.execute("""INSERT INTO artifacts(id,task_id,kind,revision,contract_id,plan_artifact_id,snapshot_id,
                   created_by_session_id,body_json,body_sha256,created_at)
                   VALUES (?,?,?,?,?,?,?,?,'{}',?,'now')""",
                   (name,task,kind,1,contract,plan,snapshot,author,ZERO))
    accepted(db, "valid plan review by distinct agent",
        "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,verdict,note,artifact_sha256,created_at) VALUES ('V1','T1','PL1','S2','approve','ok',?,'now')", ZERO)
    accepted(db, "valid check requirement in same contract",
        "INSERT INTO check_requirements VALUES ('CK1','R1')")
    accepted(db, "valid artifact requirement in same contract",
        "INSERT INTO artifact_requirements VALUES ('PL1','R1','addresses')")
    accepted(db, "valid task-specific draft",
        "INSERT INTO drafts(id,task_id,owner_session_id,kind,body_json,updated_at) VALUES ('D1','T1','S1','plan','{}','now')")
    accepted(db, "valid check run",
        """INSERT INTO check_runs(id,task_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,command_sha256,environment_sha256,created_at,finished_at,exit_code)
           VALUES ('CR1','T1','CK1','C1','G1','S1','passed',1,?,?,'now','now',0)""", ZERO, ZERO)
    accepted(db, "valid independent work review with snapshot",
        "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,verdict,note,artifact_sha256,snapshot_id,created_at) VALUES ('VW1','T1','W1','S2','approve','ok',?,'G1','now')", ZERO)
    accepted(db, "valid message",
        "INSERT INTO messages(sender_session_id,kind,body,created_at) VALUES ('S1','plain','hi','now')")
    accepted(db, "valid dependency",
        "INSERT INTO task_dependencies VALUES ('T3','T1','verified','now')")

    rejected(db, "different-contract check->requirement",
             "INSERT INTO check_requirements VALUES ('CK1','R2')")
    rejected(db, "different-contract artifact->requirement",
             "INSERT INTO artifact_requirements VALUES ('PL1','R2','addresses')")
    rejected(db, "snapshot binding from another project",
             "INSERT INTO snapshots(id,task_id,repository_binding_id,commit_oid,tree_oid,object_format,git_status_sha256,captured_at) VALUES ('BAD','T1','B2',?,?,'sha1',?,'now')",A40,B40,ZERO)
    rejected(db, "reviewer same agent different session",
             "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,verdict,note,artifact_sha256,created_at) VALUES ('BAD','T1','PL1','S3','approve','ok',?,'now')", ZERO)
    rejected(db, "wrong review hash",
             "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,verdict,note,artifact_sha256,created_at) VALUES ('BAD','T1','PL1','S2','approve','ok',?,'now')", ONE)
    rejected(db, "wrong review snapshot",
             "INSERT INTO reviews(id,task_id,artifact_id,reviewer_session_id,verdict,note,artifact_sha256,snapshot_id,created_at) VALUES ('BAD','T1','PL1','S2','approve','ok',?,'G1','now')", ZERO)
    rejected(db, "work artifact without plan or snapshot",
             "INSERT INTO artifacts(id,task_id,kind,revision,contract_id,created_by_session_id,body_json,body_sha256,created_at) VALUES ('BAD','T1','work',2,'C1','S1','{}',?,'now')",ZERO)
    rejected(db, "work artifact references research as plan",
             "INSERT INTO artifacts(id,task_id,kind,revision,contract_id,plan_artifact_id,snapshot_id,created_by_session_id,body_json,body_sha256,created_at) VALUES ('BAD','T1','work',2,'C1','W1','G1','S1','{}',?,'now')",ZERO)
    rejected(db, "cross-project active policy",
             "UPDATE projects SET active_policy_id='PO2' WHERE id='P1'")
    rejected(db, "cross-project task policy",
             "UPDATE tasks SET active_policy_id='PO2' WHERE id='T1'")
    rejected(db, "cross-task active contract",
             "UPDATE tasks SET current_contract_id='C2' WHERE id='T1'")
    rejected(db, "cross-task active plan",
             "UPDATE tasks SET current_plan_id='PL2' WHERE id='T1'")
    rejected(db, "cross-task plan draft review",
             "INSERT INTO drafts(id,task_id,owner_session_id,kind,target_artifact_id,body_json,updated_at) VALUES ('BAD','T1','S1','review','PL2','{}','now')")
    rejected(db, "cross-project dependency",
             "INSERT INTO task_dependencies VALUES ('T1','T2','verified','now')")
    rejected(db, "dependency cycle",
             "INSERT INTO task_dependencies VALUES ('T1','T3','verified','now')")
    rejected(db, "self dependency",
             "INSERT INTO task_dependencies VALUES ('T1','T1','verified','now')")
    rejected(db, "dependency change bypass",
             "UPDATE task_dependencies SET task_id='T1' WHERE task_id='T3'")
    rejected(db, "task changed project",
             "UPDATE tasks SET project_id='P2' WHERE id='T1'")
    rejected(db, "invalid session resume agent",
             "INSERT INTO sessions(id,agent_id,adapter,resumed_from_session_id,created_at,last_seen_at) VALUES ('BAD','A2','cli','S1','now','now')")
    rejected(db, "check against another contract",
             """INSERT INTO check_runs(id,task_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,command_sha256,environment_sha256,created_at)
             VALUES ('BAD','T1','CK2','C1','G1','S1','queued',1,?,?,'now')""",ZERO,ZERO)
    rejected(db, "update immutable artifact",
             "UPDATE artifacts SET body_json='[]' WHERE id='PL1'")
    rejected(db, "delete immutable review",
             "DELETE FROM reviews WHERE id='V1'")
    rejected(db, "update immutable contract",
             "UPDATE contracts SET body_json='[]' WHERE id='C1'")
    rejected(db, "update immutable message",
             "UPDATE messages SET body='changed' WHERE id=1")
    rejected(db, "update terminal check run",
             "UPDATE check_runs SET status='queued' WHERE id='CR1'")
    rejected(db, "invalid draft JSON",
             "INSERT INTO drafts(id,task_id,owner_session_id,kind,body_json,updated_at) VALUES ('BAD','T1','S1','plan','[]','now')")
    rejected(db, "duplicate active draft",
             "INSERT INTO drafts(id,task_id,owner_session_id,kind,body_json,updated_at) VALUES ('BAD','T1','S1','plan','{}','now')")

    db.execute("PRAGMA foreign_key_check")
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert query(db,"PRAGMA integrity_check") == ("ok",)
    print(f"PASS FINAL: {TOTAL[0]} allowed/denied invariant checks; {count} tables; empty FK check; integrity ok")
    db.close()

    audit_live_migrations()


def extract_ts_sql(source: str, const_name: str) -> str:
    match = re.search(rf"export const {const_name}\s*=\s*`([^`]*)`;", source, re.S)
    assert match is not None, f"Could not find {const_name} in {MIGRATIONS_TS}"
    return match.group(1)


def audit_live_migrations() -> None:
    src = MIGRATIONS_TS.read_text(encoding="utf8")
    v1_sql = extract_ts_sql(src, "INITIAL_SCHEMA")
    v2_sql = extract_ts_sql(src, "MIGRATION_2_CONTRACTS")
    v3_sql = extract_ts_sql(src, "MIGRATION_3_WORKFLOW")
    v4_sql = extract_ts_sql(src, "MIGRATION_4_DEPENDENCIES")
    v5_sql = extract_ts_sql(src, "MIGRATION_5_TIMEOUT")
    v6_sql = extract_ts_sql(src, "MIGRATION_6_UNLIMITED_TIMEOUT")

    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript(v1_sql)
    db.executescript(v2_sql)
    db.executescript(v3_sql)
    db.executescript(v4_sql)
    db.execute("PRAGMA foreign_keys=OFF")
    db.executescript(v5_sql)
    db.executescript(v6_sql)
    db.execute("PRAGMA foreign_keys=ON")
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert query(db, "PRAGMA foreign_keys") == (1,)

    live_tables = {
        r[0]
        for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        ).fetchall()
    }
    expected_tables = {
        # v1
        "installation",
        "schema_migrations",
        "projects",
        "repository_bindings",
        "agents",
        "sessions",
        "tasks",
        "assignments",
        "messages",
        "message_deliveries",
        "events",
        # v2
        "contracts",
        "contract_drafts",
        "contract_draft_reqs",
        "contract_draft_checks",
        "requirements",
        "acceptance_checks",
        "check_requirements",
        # v3
        "snapshots",
        "artifacts",
        "research_drafts",
        "research_draft_items",
        # v4
        "task_dependencies",
        "plan_drafts",
        "plan_draft_steps",
        "artifact_requirements",
        "objects",
        "check_runs",
        "review_draft_findings",
        "reviews",
        "findings",
        "finding_resolutions",
        "delivery_records",
        "idempotency_records",
    }
    missing = expected_tables - live_tables
    assert not missing, f"Missing live migration tables: {missing}"

    live_count = [0]

    def live_ok(label: str, sql: str, *args: object) -> None:
        accepted(db, f"[live] {label}", sql, *args)
        live_count[0] += 1

    def live_bad(label: str, sql: str, *args: object) -> None:
        rejected(db, f"[live] {label}", sql, *args)
        live_count[0] += 1

    # Seed valid live entities.
    for p in ("P1", "P2"):
        db.execute(
            "INSERT INTO projects(id,name,status,version,created_at,updated_at) VALUES (?,?,'active',0,'now','now')",
            (p, p),
        )
    db.execute("INSERT INTO repository_bindings(id,project_id,machine_id,absolute_path,git_dir,object_format,verified_at) VALUES ('B1','P1','M1','/tmp/p1','/tmp/p1/.git','sha1','now')")
    db.execute("INSERT INTO repository_bindings(id,project_id,machine_id,absolute_path,git_dir,object_format,verified_at) VALUES ('B2','P2','M1','/tmp/p2','/tmp/p2/.git','sha1','now')")
    for ag in ("A1", "A2"):
        db.execute("INSERT INTO agents(id,display_name,provider,enabled,created_at) VALUES (?,?,?,1,'now')", (ag, ag, "local"))
    for sid, ag in (("S1", "A1"), ("S2", "A2"), ("S3", "A1")):
        db.execute("INSERT INTO sessions(id,agent_id,adapter,status,created_at,last_seen_at) VALUES (?,?,'cli','active','now','now')", (sid, ag))
    db.execute(
        "INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES ('T1','P1','T1','goal','building','feature',0,0,'S1','now','now')"
    )
    db.execute(
        "INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES ('T2','P2','T2','goal','building','patch',0,0,'S2','now','now')"
    )
    db.execute(
        "INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES ('TP1','P1','TP1','goal','verified','patch',0,0,'S1','now','now')"
    )
    db.execute(
        "INSERT INTO contracts(id,task_id,revision,goal,research_waived,digest,sealed_by_session_id,sealed_at) VALUES ('C1','T1',1,'g',0,?,'S1','now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO contracts(id,task_id,revision,goal,research_waived,digest,sealed_by_session_id,sealed_at) VALUES ('C2','T2',1,'g',0,?,'S2','now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO contracts(id,task_id,revision,goal,research_waived,digest,sealed_by_session_id,sealed_at) VALUES ('CP1','TP1',1,'g',0,?,'S1','now')",
        (ZERO,),
    )
    db.execute("INSERT INTO requirements VALUES ('R1','C1','REQ-1','t','d',1)")
    db.execute("INSERT INTO requirements VALUES ('R2','C2','REQ-2','t','d',1)")
    db.execute(
        "INSERT INTO acceptance_checks VALUES ('CK1','C1','ACC-1','t','[\"bun\",\"test\"]','.',60,1,?)",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO acceptance_checks VALUES ('CK2','C2','ACC-2','t','[\"bun\",\"test\"]','.',60,1,?)",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO snapshots VALUES ('G1','T1','B1',?,?,'sha1','main',?,'now')",
        (A40, B40, ZERO),
    )
    db.execute(
        "INSERT INTO snapshots VALUES ('G2','T2','B2',?,?,'sha1','main',?,'now')",
        (A40, B40, ZERO),
    )
    db.execute(
        "INSERT INTO snapshots VALUES ('GP1','TP1','B1',?,?,'sha1','main',?,'now')",
        (A40, B40, ZERO),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('RS1','T1','research',1,'C1',NULL,NULL,'S1','sum','{}',?,'now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('PL1','T1','plan',1,'C1',NULL,NULL,'S1','sum','{}',?,'now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('W1','T1','work',1,'C1','PL1','G1','S1','sum','{}',?,'now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('W2','T1','work',2,'C1','PL1','G1','S1','sum2','{\"v\":2}',?,'now')",
        (ONE,),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('PL2','T2','plan',1,'C2',NULL,NULL,'S2','sum','{}',?,'now')",
        (ZERO,),
    )
    db.execute(
        "INSERT INTO artifacts VALUES ('WP1','TP1','work',1,'CP1',NULL,'GP1','S1','sum','{}',?,'now')",
        (ZERO,),
    )

    live_ok("patch work artifact without plan", "INSERT INTO artifacts VALUES ('W_PATCH','T2','work',1,'C2',NULL,'G2','S2','patch','{}',?,'now')", ZERO)
    live_ok("valid artifact_requirements in same contract", "INSERT INTO artifact_requirements VALUES ('PL1','R1','addresses')")
    live_ok("valid check_run", "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,command_sha256,environment_sha256,created_at,started_at,lease_expires_at) VALUES ('CR1','T1','W1','CK1','C1','G1','S1','running',1,?,?,'now','now','later')", ZERO, ZERO)
    live_ok("valid review by distinct agent", "INSERT INTO reviews VALUES ('V1','T1','W1','S2','A2','reject','fix',?,'G1','now')", ZERO)
    live_ok("valid finding in same contract", "INSERT INTO findings VALUES ('F1','V1','major','R1','missing test','now')")
    live_ok("valid resolution on newer work revision", "INSERT INTO finding_resolutions VALUES ('F1','W2','fixed','added test','S1','now')")
    live_ok("valid delivery on verified task", "INSERT INTO delivery_records VALUES ('DL1','TP1',NULL,'S1','handoff','main',?,'done','now')", A40)
    live_ok("valid object", "INSERT INTO objects VALUES (?,12,'text/plain','objects/sha256/00/00',1,'now')", ZERO)
    live_ok("valid idempotency record", "INSERT INTO idempotency_records VALUES ('S1','work.submit','k1',?,'OK','now')", ZERO)
    live_ok("valid research_draft", "INSERT INTO research_drafts VALUES ('RD1','T1','S1','C1','editing',0,'now','now')")
    live_ok("valid plan_draft", "INSERT INTO plan_drafts VALUES ('PD1','T1','S1','C1','editing',0,'now','now')")

    # Adversarial checks on live Migration 3 triggers
    live_bad("snapshot binding from another project", "INSERT INTO snapshots VALUES ('BAD','T1','B2',?,?,'sha1','main',?,'now')", A40, B40, ZERO)
    live_bad("artifact contract from another task", "INSERT INTO artifacts VALUES ('BAD','T1','plan',2,'C2',NULL,NULL,'S1','sum','{}',?,'now')", ZERO)
    live_bad("feature work without plan_artifact_id", "INSERT INTO artifacts VALUES ('BAD','T1','work',3,'C1',NULL,'G1','S1','sum','{}',?,'now')", ZERO)
    live_bad("work referencing research artifact as plan", "INSERT INTO artifacts VALUES ('BAD','T1','work',3,'C1','RS1','G1','S1','sum','{}',?,'now')", ZERO)
    live_bad("task current_plan_id pointing to work artifact", "UPDATE tasks SET current_plan_id='W1' WHERE id='T1'")
    live_bad("task current_work_id pointing to another task", "UPDATE tasks SET current_work_id='WP1' WHERE id='T1'")
    live_bad("research draft with cross-task contract", "INSERT INTO research_drafts VALUES ('BAD','T1','S1','C2','editing',0,'now','now')")
    live_bad("plan draft with cross-task contract", "INSERT INTO plan_drafts VALUES ('BAD','T1','S1','C2','editing',0,'now','now')")
    live_bad("duplicate editing research draft", "INSERT INTO research_drafts VALUES ('BAD','T1','S1','C1','editing',0,'now','now')")
    live_bad("duplicate editing plan draft", "INSERT INTO plan_drafts VALUES ('BAD','T1','S1','C1','editing',0,'now','now')")
    live_bad("artifact_requirements across contracts", "INSERT INTO artifact_requirements VALUES ('PL1','R2','addresses')")
    live_bad("check_run mismatched contract/check", "INSERT INTO check_runs(id,task_id,work_artifact_id,check_id,contract_id,snapshot_id,initiated_by_session_id,status,attempt,command_sha256,environment_sha256,created_at) VALUES ('BAD','T1','W1','CK2','C1','G1','S1','queued',1,?,?,'now')", ZERO, ZERO)
    live_bad("self-review across different session of same agent", "INSERT INTO reviews VALUES ('BAD','T1','W1','S3','A1','approve','ok',?,'G1','now')", ZERO)
    live_bad("review with mismatched agent_id", "INSERT INTO reviews VALUES ('BAD','T1','W1','S2','A1','approve','ok',?,'G1','now')", ZERO)
    live_bad("review with wrong artifact_sha256", "INSERT INTO reviews VALUES ('BAD','T1','W2','S2','A2','approve','ok',?,'G1','now')", ZERO)
    live_bad("review with wrong snapshot_id", "INSERT INTO reviews VALUES ('BAD','T1','W2','S2','A2','approve','ok',?,'G2','now')", ONE)
    live_bad("finding referencing another contract requirement", "INSERT INTO findings VALUES ('BAD','V1','major','R2','cross','now')")
    live_bad("finding resolution against same revision", "INSERT INTO finding_resolutions VALUES ('F1','W1','fixed','nope','S1','now')")
    live_bad("delivery on non-verified task", "INSERT INTO delivery_records VALUES ('BAD','T1','W1','S1','handoff','main',?,'nope','now')", A40)
    live_bad("check_run revert running -> queued", "UPDATE check_runs SET status='queued' WHERE id='CR1'")
    live_bad("check_run immutable identity", "UPDATE check_runs SET attempt=99 WHERE id='CR1'")
    live_bad("update immutable snapshot", "UPDATE snapshots SET source_ref='evil' WHERE id='G1'")
    live_bad("delete immutable artifact", "DELETE FROM artifacts WHERE id='W1'")
    live_bad("update immutable review", "UPDATE reviews SET verdict='approve' WHERE id='V1'")
    live_bad("update immutable object", "UPDATE objects SET redacted=0 WHERE sha256=?", ZERO)
    live_bad("delete check_run", "DELETE FROM check_runs WHERE id='CR1'")
    live_bad("update immutable delivery_record", "UPDATE delivery_records SET note='tampered' WHERE id='DL1'")
    live_bad("update immutable idempotency_record", "UPDATE idempotency_records SET output_text='tampered' WHERE idempotency_key='k1'")

    # Test terminal check_run immutability directly after transitioning CR1 -> passed
    db.execute("UPDATE check_runs SET status='passed', exit_code=0, finished_at='now' WHERE id='CR1'")
    live_bad("mutate terminal passed check_run", "UPDATE check_runs SET status='failed', exit_code=1 WHERE id='CR1'")

    # Migration 4: task_dependencies DAG checks
    db.execute("INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES ('T3','P1','T3','G3','draft','patch',0,0,'S1','now','now')")
    live_ok("valid task dependency edge", "INSERT INTO task_dependencies VALUES ('T3','T1','verified','now')")
    live_bad("self dependency edge", "INSERT INTO task_dependencies VALUES ('T1','T1','verified','now')")
    live_bad("cross-project dependency edge", "INSERT INTO task_dependencies VALUES ('T2','T1','verified','now')")
    live_bad("cycle dependency edge", "INSERT INTO task_dependencies VALUES ('T1','T3','verified','now')")
    live_bad("update immutable dependency edge", "UPDATE task_dependencies SET dependency_kind='delivered' WHERE task_id='T3' AND depends_on_task_id='T1'")

    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert query(db, "PRAGMA integrity_check") == ("ok",)
    print(f"PASS LIVE MIGRATIONS: {live_count[0]} allowed/denied invariant checks; {len(live_tables)} tables; empty FK check; integrity ok")
    db.close()


if __name__ == "__main__":
    main()
