#!/usr/bin/env python3
"""Non-production adversarial DDL audit for docs/schema-target.sql.

Uses only stdlib sqlite3, an in-memory DB, and synthetic fixtures. No user data.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

SCHEMA = Path(__file__).resolve().parents[1] / "db" / "schema-target.sql"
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


if __name__ == "__main__":
    main()
