import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, digest, makeId, utc } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { BitDeskError, classify, type ErrorCode } from "../src/errors.ts";
import { dispatch, dispatchAsync, parseCliArgs } from "../src/cli.ts";
import { INITIAL_SCHEMA, SCHEMA_VERSION } from "../src/migrations.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-test-"));
  const home = join(root, "private-state");
  const repo = join(root, "sample-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "BitDesk Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "test@example.invalid",
  ]);
  writeFileSync(join(repo, "README.md"), "test repository");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "initial"]);
  const engine = new Engine(new Store({ home, initialize: true }));
  const fixture = { root, home, repo, engine };
  created.push(fixture);
  return fixture;
}

afterEach(() => {
  for (const x of created.splice(0)) {
    try {
      x.engine.close();
    } catch {
      // An explicit restart test may already have closed this.
    }
    rmSync(x.root, { recursive: true, force: true });
  }
});

function setupTeam(f: Fixture) {
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Example",
  }).project;
  const builder = f.engine.registerAgent({
    name: "Builder",
    provider: "opencode",
    model: "weak-model",
  });
  const judge = f.engine.registerAgent({
    name: "Judge",
    provider: "external",
    model: "strong-model",
  });
  const builderSession = f.engine.startSession({ agent: builder.id });
  const judgeSession = f.engine.startSession({ agent: judge.id });
  const task = f.engine.createTask({
    project: project.id,
    title: "Handle token expiration",
    goal: "Add expiry coverage",
  });
  return { project, builder, judge, builderSession, judgeSession, task };
}

function errorCode(call: () => unknown, code: ErrorCode): void {
  try {
    call();
    throw new Error(`Expected ${code}, but operation succeeded`);
  } catch (error) {
    if (!(error instanceof BitDeskError)) throw error;
    expect(error.code).toBe(code);
  }
}

test("installation is idempotent and self-checks migration hash", () => {
  const f = createFixture();
  const first = f.engine.installation();
  const same = new Engine(new Store({ home: f.home, initialize: true }));
  expect(same.installation()).toBe(first);
  same.close();
  expect(f.engine.doctor()).toEqual({
    schema: SCHEMA_VERSION,
    integrity: "ok",
    foreignKeyErrors: 0,
  });
  const row = f.engine.store.db
    .query<{ checksum: string }, []>(
      "SELECT checksum FROM schema_migrations WHERE version=1",
    )
    .get();
  expect(row?.checksum).toMatch(/^[0-9a-f]{64}$/);
});

test("project identity and Git root checks", () => {
  const f = createFixture();
  const p = f.engine.registerProject({ path: f.repo, name: "My project" });
  expect(p.project.id).toStartWith("P-");
  expect(f.engine.listProjects()[0]?.id).toBe(p.project.id);
  errorCode(
    () => f.engine.registerProject({ path: f.repo, name: "duplicate" }),
    "ALREADY_EXISTS",
  );
  const folder = join(f.repo, "src");
  mkdirSync(folder);
  errorCode(
    () => f.engine.registerProject({ path: folder, name: "subdirectory" }),
    "INVALID_INPUT",
  );
  errorCode(
    () =>
      f.engine.registerProject({
        path: join(f.root, "does-not-exist"),
        name: "missing",
      }),
    "NOT_FOUND",
  );
});

test("task creation is durable and stages are explicit", () => {
  const f = createFixture();
  const { project, task } = setupTeam(f);
  expect(task.project_id).toBe(project.id);
  expect(task.stage).toBe("draft");
  expect(task.version).toBe(0);
  expect(f.engine.listTasks(project.id)[0]?.id).toBe(task.id);
  const row = f.engine.task(task.id);
  expect(row.goal).toBe("Add expiry coverage");
});

test("offered assignment cannot be claimed by another session", () => {
  const f = createFixture();
  const team = setupTeam(f);
  const assignment = f.engine.assign({
    task: team.task.id,
    session: team.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  expect(assignment.status).toBe("offered");
  errorCode(
    () =>
      f.engine.claim({
        task: team.task.id,
        session: team.judgeSession.id,
        role: "builder",
      }),
    "ROLE_DENIED",
  );
  const claimed = f.engine.claim({
    task: team.task.id,
    session: team.builderSession.id,
    role: "builder",
  });
  expect(claimed.status).toBe("active");
  expect(
    f.engine.claim({
      task: team.task.id,
      session: team.builderSession.id,
      role: "builder",
    }).id,
  ).toBe(claimed.id);
  expect(f.engine.heartbeat(team.task.id, team.builderSession.id).id).toBe(
    claimed.id,
  );
  expect(
    f.engine.next(team.task.id, team.builderSession.id).assignment.role,
  ).toBe("builder");
});

test("role ownership prevents second active assignment", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  errorCode(
    () =>
      f.engine.assign({
        task: t.task.id,
        session: t.judgeSession.id,
        role: "builder",
        expectedVersion: 1,
      }),
    "ROLE_TAKEN",
  );
  expect(f.engine.task(t.task.id).version).toBe(1);
  errorCode(
    () =>
      f.engine.assign({
        task: t.task.id,
        session: t.judgeSession.id,
        role: "judge",
        expectedVersion: 0,
      }),
    "VERSION_CONFLICT",
  );
  f.engine.assign({
    task: t.task.id,
    session: t.judgeSession.id,
    role: "judge",
    expectedVersion: 1,
  });
  expect(f.engine.task(t.task.id).version).toBe(2);
});

test("expired assignments are fenced and can be replaced", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const item = f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.store.db
    .query(
      "UPDATE assignments SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
    )
    .run(item.id);
  errorCode(
    () =>
      f.engine.claim({
        task: t.task.id,
        session: t.builderSession.id,
        role: "builder",
      }),
    "LEASE_EXPIRED",
  );
  const next = f.engine.assign({
    task: t.task.id,
    session: t.judgeSession.id,
    role: "builder",
    expectedVersion: 1,
  });
  expect(next.id).not.toBe(item.id);
  expect(
    f.engine.claim({
      task: t.task.id,
      session: t.judgeSession.id,
      role: "builder",
    }).status,
  ).toBe("active");
  errorCode(() => f.engine.next(t.task.id, t.builderSession.id), "ROLE_DENIED");
});

test("short message, exact idempotency, durable inbox and ACK", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  const sent = f.engine.send({
    from: t.builderSession.id,
    to: t.judgeSession.id,
    task: t.task.id,
    body: "Implementation ready for review",
    key: "review-T-42-v1",
  });
  expect(sent.id).toBe(1);
  expect(f.engine.inbox(t.judgeSession.id)).toHaveLength(1);
  expect(
    f.engine.send({
      from: t.builderSession.id,
      to: t.judgeSession.id,
      task: t.task.id,
      body: "Implementation ready for review",
      key: "review-T-42-v1",
    }).id,
  ).toBe(sent.id);
  errorCode(
    () =>
      f.engine.send({
        from: t.builderSession.id,
        to: t.judgeSession.id,
        task: t.task.id,
        body: "Changed content",
        key: "review-T-42-v1",
      }),
    "IDEMPOTENCY_CONFLICT",
  );
  errorCode(
    () => f.engine.acknowledge(t.builderSession.id, "M-1"),
    "NOT_FOUND",
  );
  expect(
    f.engine.acknowledge(t.judgeSession.id, "M-1").acknowledged_at,
  ).not.toBeNull();
  expect(f.engine.acknowledge(t.judgeSession.id, "M-1").id).toBe(1);
  expect(f.engine.inbox(t.judgeSession.id)).toHaveLength(0);
  const count = f.engine.store.db
    .query<{ count: number }, []>("SELECT count(*) AS count FROM messages")
    .get();
  expect(count?.count).toBe(1);
});

test("unassigned sessions cannot send task-linked messages", () => {
  const f = createFixture();
  const t = setupTeam(f);
  errorCode(
    () =>
      f.engine.send({
        from: t.builderSession.id,
        to: t.judgeSession.id,
        body: "Pretend progress",
        task: t.task.id,
      }),
    "ROLE_DENIED",
  );
  expect(f.engine.inbox(t.judgeSession.id)).toHaveLength(0);
});

test("messages survive closing and reopening the database", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const sent = f.engine.send({
    from: t.builderSession.id,
    to: t.judgeSession.id,
    body: "hello",
  });
  f.engine.close();
  const reopened = new Engine(new Store({ home: f.home }));
  expect(reopened.inbox(t.judgeSession.id)[0]?.id).toBe(sent.id);
  expect(reopened.message(t.judgeSession.id, `M-${sent.id}`).body).toBe(
    "hello",
  );
  reopened.close();
});

test("events cannot be edited or deleted", () => {
  const f = createFixture();
  const team = setupTeam(f);
  const events = f.engine.timeline(team.task.id);
  expect(events[0]?.type).toBe("task.created");
  expect(() => f.engine.store.db.query("DELETE FROM events").run()).toThrow();
  expect(() =>
    f.engine.store.db.query("UPDATE events SET type='forged'").run(),
  ).toThrow();
  expect(f.engine.doctor().integrity).toBe("ok");
});

test("CLI output is compact plain text and does not leak JSON", () => {
  const f = createFixture();
  const project = dispatch(
    ["lead", "project", "add", f.repo, "--name", "CLI project"],
    f.home,
  );
  expect(project).toStartWith("OK project=");
  const version = dispatch(["version"], f.home);
  expect(version).toBe(`bk v0.0.1 schema=${SCHEMA_VERSION}`);
  const agent = dispatch(
    ["agent", "register", "--name", "CLI builder", "--provider", "test"],
    f.home,
  );
  expect(agent).toStartWith("OK agent=");
  const id = agent.match(/agent=([^ ]+)/)?.[1];
  expect(id).toBeDefined();
  const started = dispatch(["session", "start", "--agent", id!], f.home);
  const session = started.match(/session=([^ ]+)/)?.[1];
  expect(session).toBeDefined();
  expect(dispatch(["inbox", "--session", session!], f.home)).toBe(
    "EMPTY inbox",
  );
  expect(dispatch(["doctor"], f.home)).toContain("integrity=ok");
  expect(project).not.toContain("{");
  expect(project.split("\n")).toHaveLength(1);
  expect(
    dispatch(
      [
        "lead",
        "task",
        "list",
        "--project",
        project.match(/project=([^ ]+)/)![1]!,
      ],
      f.home,
    ),
  ).toBe("EMPTY tasks");
});

test("CLI parser rejects duplicate/unknown flags and missing values", () => {
  errorCode(() => parseCliArgs(["show", "T-1", "--foo", "bar"]), "USAGE");
  errorCode(
    () => parseCliArgs(["inbox", "--session", "S-1", "--session", "S-2"]),
    "USAGE",
  );
  errorCode(() => parseCliArgs(["inbox", "--session"]), "USAGE");
  expect(
    parseCliArgs(["message", "send", "--text", "hello world"]).flags.get(
      "text",
    ),
  ).toBe("hello world");
});

test("replaying a committed message remains idempotent after lease expiry", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const assignment = f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  const send = {
    from: t.builderSession.id,
    to: t.judgeSession.id,
    task: t.task.id,
    body: "Evidence is ready",
    key: "safe-retry-1",
  };
  const first = f.engine.send(send);
  f.engine.store.db
    .query(
      "UPDATE assignments SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
    )
    .run(assignment.id);
  expect(f.engine.send(send).id).toBe(first.id);
  errorCode(() => f.engine.send({ ...send, key: "new-key" }), "LEASE_EXPIRED");
  expect(f.engine.inbox(t.judgeSession.id)).toHaveLength(1);
});

test("ignored operator flags and invalid output bounds are rejected", () => {
  const f = createFixture();
  errorCode(
    () => dispatch(["agent", "list", "--session", "S-fake"], f.home),
    "USAGE",
  );
  errorCode(
    () =>
      dispatch(["inbox", "--session", "S-operator", "--limit", "0"], f.home),
    "INVALID_INPUT",
  );
  errorCode(
    () => dispatch(["agent", "list", "--limit", "21"], f.home),
    "INVALID_INPUT",
  );
  errorCode(
    () => dispatch(["lead", "task", "new", "--project", "P-fake"], f.home),
    "USAGE",
  );
});

test("operator revocation immediately fences a crashed session", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const old = f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  errorCode(
    () =>
      f.engine.revoke({
        task: t.task.id,
        role: "builder",
        expectedVersion: 1,
        reason: "stale attempt",
      }),
    "VERSION_CONFLICT",
  );
  const revoked = f.engine.revoke({
    task: t.task.id,
    role: "builder",
    expectedVersion: 2,
    reason: "builder session exited unexpectedly",
  });
  expect(revoked.id).toBe(old.id);
  expect(revoked.status).toBe("revoked");
  errorCode(() => f.engine.next(t.task.id, t.builderSession.id), "ROLE_DENIED");
  const fresh = f.engine.assign({
    task: t.task.id,
    session: t.judgeSession.id,
    role: "builder",
    expectedVersion: 3,
  });
  expect(fresh.id).not.toBe(old.id);
  expect(
    f.engine.claim({
      task: t.task.id,
      session: t.judgeSession.id,
      role: "builder",
    }).status,
  ).toBe("active");
});

test("lease_epoch increments monotonically and multi-role per session is rejected", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const first = f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  expect(first.lease_epoch).toBe(1);
  errorCode(
    () =>
      f.engine.assign({
        task: t.task.id,
        session: t.builderSession.id,
        role: "judge",
        expectedVersion: 1,
      }),
    "ROLE_DENIED",
  );
  f.engine.revoke({
    task: t.task.id,
    role: "builder",
    expectedVersion: 1,
    reason: "reassign",
  });
  const second = f.engine.assign({
    task: t.task.id,
    session: t.judgeSession.id,
    role: "builder",
    expectedVersion: 2,
  });
  expect(second.lease_epoch).toBe(2);
});

test("heartbeat updates last_seen_at without spamming events", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  f.engine.store.db
    .query(
      "UPDATE sessions SET last_seen_at='2000-01-01T00:00:00.000Z' WHERE id=?",
    )
    .run(t.builderSession.id);
  const before = f.engine.timeline(t.task.id, 20).length;
  f.engine.heartbeat(t.task.id, t.builderSession.id, "builder");
  const after = f.engine.timeline(t.task.id, 20).length;
  expect(after).toBe(before);
  expect(f.engine.session(t.builderSession.id).last_seen_at).not.toBe(
    "2000-01-01T00:00:00.000Z",
  );
});

test("classify distinguishes UNIQUE from CHECK/FK/trigger constraints", () => {
  expect(
    classify(new Error("UNIQUE constraint failed: projects.id")).code,
  ).toBe("ALREADY_EXISTS");
  expect(
    classify(new Error("SQLITE_CONSTRAINT_CHECK: CHECK constraint failed"))
      .code,
  ).toBe("CONSTRAINT_VIOLATION");
  expect(
    classify(new Error("SQLITE_CONSTRAINT_FOREIGNKEY: FOREIGN KEY failed"))
      .code,
  ).toBe("CONSTRAINT_VIOLATION");
  expect(
    classify(new Error("SQLITE_CONSTRAINT_TRIGGER: immutable event")).code,
  ).toBe("CONSTRAINT_VIOLATION");
});

test("lifecycle: session close, agent disable, task cancel, and release", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  const released = f.engine.releaseAssignment({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  expect(released.status).toBe("released");
  const nextA = f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 3,
  });
  expect(nextA.lease_epoch).toBe(2);
  f.engine.closeSession(t.builderSession.id, "exited");
  errorCode(() => f.engine.session(t.builderSession.id), "ROLE_DENIED");
  const disabled = f.engine.setAgentEnabled(t.judge.id, false);
  expect(disabled.enabled).toBe(0);
  errorCode(() => f.engine.session(t.judgeSession.id), "ROLE_DENIED");
  const canceled = f.engine.cancelTask({
    task: t.task.id,
    expectedVersion: 5,
    reason: "not needed",
  });
  expect(canceled.stage).toBe("canceled");
  errorCode(
    () =>
      f.engine.claim({
        task: t.task.id,
        session: t.judgeSession.id,
        role: "builder",
      }),
    "ROLE_DENIED",
  );
  errorCode(
    () =>
      f.engine.revoke({
        task: t.task.id,
        role: "builder",
        expectedVersion: 6,
        reason: "late",
      }),
    "WRONG_STAGE",
  );
});

test("cursor pagination reaches beyond 20 unread messages and inbox show preserves full body", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const longBody = `line1\n${"x".repeat(1500)}\nline3`;
  f.engine.send({
    from: t.builderSession.id,
    to: t.judgeSession.id,
    body: longBody,
  });
  for (let i = 0; i < 24; i++) {
    f.engine.send({
      from: t.builderSession.id,
      to: t.judgeSession.id,
      body: `msg-${i}`,
    });
  }
  const seen = new Set<number>();
  let cursor: string | undefined;
  while (true) {
    const page = f.engine.inboxPage(t.judgeSession.id, 10, cursor);
    for (const row of page.items) seen.add(row.id);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  expect(seen.size).toBe(25);
  const shown = dispatch(
    ["show", "M-1", "--session", t.judgeSession.id],
    f.home,
  );
  expect(shown).toContain("line1\n");
  expect(shown).toContain("\nline3");
  expect(shown.length).toBeGreaterThan(1500);
});

test("send idempotency replay succeeds even after recipient session closes", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const payload = {
    from: t.builderSession.id,
    to: t.judgeSession.id,
    body: "durable notice",
    key: "closed-recipient-key",
  };
  const first = f.engine.send(payload);
  f.engine.closeSession(t.judgeSession.id, "done");
  expect(f.engine.send(payload).id).toBe(first.id);
});

test("linked Git worktree is detected as duplicate of canonical repository", () => {
  const f = createFixture();
  f.engine.registerProject({ path: f.repo, name: "Canonical" });
  const wt = join(f.root, "linked-worktree");
  execFileSync("git", ["-C", f.repo, "worktree", "add", "-q", "-b", "wt", wt]);
  errorCode(
    () => f.engine.registerProject({ path: wt, name: "Worktree" }),
    "ALREADY_EXISTS",
  );
});

test("v1 migration triggers block edits to immutable messages and entity identities", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.send({
    from: t.builderSession.id,
    to: t.judgeSession.id,
    body: "immutable",
  });
  expect(() =>
    f.engine.store.db.query("UPDATE messages SET body='tampered'").run(),
  ).toThrow();
  expect(() => f.engine.store.db.query("DELETE FROM messages").run()).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE projects SET id='P-fake' WHERE id=?")
      .run(t.project.id),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE tasks SET project_id='P-fake' WHERE id=?")
      .run(t.task.id),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE agents SET provider='spoofed' WHERE id=?")
      .run(t.builder.id),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE sessions SET agent_id='A-fake' WHERE id=?")
      .run(t.builderSession.id),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE repository_bindings SET project_id='P-fake'")
      .run(),
  ).toThrow();
});

test("v1 database migrates cleanly to v2 with online backup and preserves data", () => {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-migrate-"));
  try {
    const home = join(root, "state");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const dbPath = join(home, "bitdesk.sqlite");
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(INITIAL_SCHEMA);
    const stamp = utc();
    db.query(
      "INSERT INTO installation(singleton,id,created_at) VALUES (1,?,?)",
    ).run(makeId("I"), stamp);
    db.query(
      "INSERT INTO agents(id,display_name,provider,created_at) VALUES ('A-operator','Local operator','local',?)",
    ).run(stamp);
    db.query(
      "INSERT INTO sessions(id,agent_id,adapter,status,created_at,last_seen_at) VALUES ('S-operator','A-operator','cli','active',?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO projects(id,name,status,version,created_at,updated_at) VALUES ('P-old','Old','active',0,?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO tasks(id,project_id,title,goal,stage,version,created_by_session_id,created_at,updated_at) VALUES ('T-old','P-old','Legacy','Keep me','draft',0,'S-operator',?,?)",
    ).run(stamp, stamp);
    db.query(
      "INSERT INTO schema_migrations(version,checksum,installed_at) VALUES (1,?,?)",
    ).run(digest(INITIAL_SCHEMA), stamp);
    db.exec("PRAGMA user_version=1");
    db.close();

    // Opening normally rejects stale schema before migration.
    errorCode(() => new Store({ home }), "SCHEMA_MISMATCH");

    const out = dispatch(["migrate"], home);
    expect(out).toBe(
      `OK schema=${SCHEMA_VERSION} from=1 applied=${SCHEMA_VERSION - 1}`,
    );
    const files = readdirSync(home);
    expect(
      files.some((name) => name.startsWith("bitdesk.sqlite.bak-v1-")),
    ).toBe(true);

    const store = new Store({ home });
    const engine = new Engine(store);
    const legacy = engine.task("T-old");
    expect(legacy.title).toBe("Legacy");
    expect(legacy.lane).toBe("feature");
    expect(legacy.paused).toBe(0);
    expect(legacy.current_contract_id).toBeNull();
    expect(engine.doctor()).toEqual({
      schema: SCHEMA_VERSION,
      integrity: "ok",
      foreignKeyErrors: 0,
    });
    const migratedEvent = store.db
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM events WHERE type='system.migrated'",
      )
      .get();
    expect(migratedEvent?.count).toBe(SCHEMA_VERSION - 1);
    engine.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("contract slice: feature/research, waiver, and patch lanes seal atomically", () => {
  const f = createFixture();
  const project = f.engine.registerProject({
    path: f.repo,
    name: "Contracts",
  }).project;
  const feature = f.engine.createTask({
    project: project.id,
    title: "Feature A",
    goal: "Full flow",
    lane: "feature",
  });
  const waived = f.engine.createTask({
    project: project.id,
    title: "Feature B",
    goal: "Skip research",
    lane: "feature",
  });
  const patch = f.engine.createTask({
    project: project.id,
    title: "Patch C",
    goal: "Tiny fix",
    lane: "patch",
  });

  // Feature -> researching
  const d1 = f.engine.startContractDraft({
    task: feature.id,
    session: "S-operator",
  });
  expect(d1.version).toBe(0);
  f.engine.addContractRequirement({
    task: feature.id,
    session: "S-operator",
    key: "REQ-1",
    title: "Handle expiry",
    detail: "Reject expired tokens",
  });
  f.engine.addContractCheck({
    task: feature.id,
    session: "S-operator",
    key: "ACC-1",
    title: "Unit test",
    argv: ["bun", "test", "tests/auth.test.ts"],
    reqKeys: ["REQ-1"],
  });
  const s1 = f.engine.sealContract({
    task: feature.id,
    session: "S-operator",
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  expect(s1.task.stage).toBe("researching");
  expect(s1.task.current_contract_id).toBe(s1.contract.id);
  expect(s1.contract.revision).toBe(1);
  expect(s1.contract.digest).toMatch(/^[0-9a-f]{64}$/);

  // Waived research -> planning
  f.engine.startContractDraft({
    task: waived.id,
    session: "S-operator",
    waiveResearchReason: "Existing API already verified",
  });
  f.engine.addContractRequirement({
    task: waived.id,
    session: "S-operator",
    key: "REQ-1",
    title: "Req",
    detail: "Detail",
  });
  f.engine.addContractCheck({
    task: waived.id,
    session: "S-operator",
    key: "ACC-1",
    title: "Check",
    argv: ["bun", "test"],
    reqKeys: ["REQ-1"],
  });
  const s2 = f.engine.sealContract({
    task: waived.id,
    session: "S-operator",
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  expect(s2.task.stage).toBe("planning");

  // Patch -> building directly
  f.engine.startContractDraft({
    task: patch.id,
    session: "S-operator",
  });
  f.engine.addContractRequirement({
    task: patch.id,
    session: "S-operator",
    key: "REQ-1",
    title: "Fix typo",
    detail: "Correct flag label",
  });
  f.engine.addContractCheck({
    task: patch.id,
    session: "S-operator",
    key: "ACC-1",
    title: "Check",
    argv: ["bun", "test"],
    reqKeys: ["REQ-1"],
  });
  const s3 = f.engine.sealContract({
    task: patch.id,
    session: "S-operator",
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  expect(s3.task.stage).toBe("building");
});

test("contract validation rejects incomplete coverage, bad argv/cwd, stale versions, and unauthorized roles", () => {
  const f = createFixture();
  const t = setupTeam(f);
  f.engine.assign({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: t.task.id,
    session: t.builderSession.id,
    role: "builder",
  });
  errorCode(
    () =>
      f.engine.startContractDraft({
        task: t.task.id,
        session: t.builderSession.id,
      }),
    "ROLE_DENIED",
  );
  f.engine.startContractDraft({ task: t.task.id, session: "S-operator" });
  errorCode(
    () =>
      f.engine.sealContract({
        task: t.task.id,
        session: "S-operator",
        expectedDraftVersion: 0,
        expectedVersion: 2,
      }),
    "INVALID_INPUT",
  );
  f.engine.addContractRequirement({
    task: t.task.id,
    session: "S-operator",
    key: "REQ-1",
    title: "Must cover",
    detail: "Needs mandatory check",
  });
  errorCode(
    () =>
      f.engine.addContractRequirement({
        task: t.task.id,
        session: "S-operator",
        key: "REQ-1",
        title: "Dup",
        detail: "Dup",
      }),
    "ALREADY_EXISTS",
  );
  errorCode(
    () =>
      f.engine.addContractCheck({
        task: t.task.id,
        session: "S-operator",
        key: "ACC-bad",
        title: "Empty argv",
        argv: [],
        reqKeys: ["REQ-1"],
      }),
    "INVALID_INPUT",
  );
  errorCode(
    () =>
      f.engine.addContractCheck({
        task: t.task.id,
        session: "S-operator",
        key: "ACC-bad",
        title: "Traversal cwd",
        argv: ["bun", "test"],
        cwd: "../escape",
        reqKeys: ["REQ-1"],
      }),
    "INVALID_INPUT",
  );
  errorCode(
    () =>
      f.engine.addContractCheck({
        task: t.task.id,
        session: "S-operator",
        key: "ACC-bad",
        title: "Unknown req",
        argv: ["bun", "test"],
        reqKeys: ["REQ-999"],
      }),
    "NOT_FOUND",
  );
  // Optional check cannot cover a mandatory requirement.
  f.engine.addContractCheck({
    task: t.task.id,
    session: "S-operator",
    key: "ACC-opt",
    title: "Optional only",
    argv: ["bun", "test"],
    reqKeys: ["REQ-1"],
    mandatory: false,
  });
  errorCode(
    () =>
      f.engine.sealContract({
        task: t.task.id,
        session: "S-operator",
        expectedDraftVersion: 2,
        expectedVersion: 2,
      }),
    "INVALID_INPUT",
  );
  errorCode(
    () =>
      f.engine.removeContractCheck({
        task: t.task.id,
        session: "S-operator",
        key: "ACC-opt",
        expectedDraftVersion: 1,
      }),
    "STALE_DRAFT",
  );
  // Pause blocks contract edits; resume unblocks.
  f.engine.setTaskPaused({
    task: t.task.id,
    paused: true,
    expectedVersion: 2,
    reason: "hold",
  });
  errorCode(
    () =>
      f.engine.removeContractCheck({
        task: t.task.id,
        session: "S-operator",
        key: "ACC-opt",
        expectedDraftVersion: 2,
      }),
    "WRONG_STAGE",
  );
  f.engine.setTaskPaused({
    task: t.task.id,
    paused: false,
    expectedVersion: 3,
    reason: "continue",
  });
  f.engine.removeContractCheck({
    task: t.task.id,
    session: "S-operator",
    key: "ACC-opt",
    expectedDraftVersion: 2,
  });
  f.engine.addContractCheck({
    task: t.task.id,
    session: "S-operator",
    key: "ACC-1",
    title: "Mandatory",
    argv: ["bun", "test"],
    reqKeys: ["REQ-1"],
  });
  errorCode(
    () =>
      f.engine.sealContract({
        task: t.task.id,
        session: "S-operator",
        expectedDraftVersion: 4,
        expectedVersion: 2,
      }),
    "VERSION_CONFLICT",
  );
});

test("migration 2 triggers enforce immutability, cross-task isolation, and assignment state guards", () => {
  const f = createFixture();
  const t = setupTeam(f);
  const t2 = f.engine.createTask({
    project: t.project.id,
    title: "Other task",
    goal: "Separate scope",
    lane: "patch",
  });
  f.engine.startContractDraft({ task: t.task.id, session: "S-operator" });
  f.engine.addContractRequirement({
    task: t.task.id,
    session: "S-operator",
    key: "REQ-1",
    title: "R1",
    detail: "D1",
  });
  f.engine.addContractCheck({
    task: t.task.id,
    session: "S-operator",
    key: "ACC-1",
    title: "C1",
    argv: ["bun", "test"],
    reqKeys: ["REQ-1"],
  });
  const sealed = f.engine.sealContract({
    task: t.task.id,
    session: "S-operator",
    expectedDraftVersion: 2,
    expectedVersion: 0,
  });
  expect(() =>
    f.engine.store.db.query("UPDATE contracts SET goal='forged'").run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db.query("DELETE FROM contracts").run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db.query("UPDATE requirements SET title='forged'").run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db.query("DELETE FROM acceptance_checks").run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE contract_drafts SET status='editing'")
      .run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query(
        "INSERT INTO contract_draft_reqs(draft_id,req_key,title,detail,mandatory) SELECT id,'REQ-2','late','nope',1 FROM contract_drafts LIMIT 1",
      )
      .run(),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE tasks SET current_contract_id=? WHERE id=?")
      .run(sealed.contract.id, t2.id),
  ).toThrow();

  // Assignment cannot be resurrected or have lease_epoch rewritten.
  const a = f.engine.assign({
    task: t2.id,
    session: t.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.revoke({
    task: t2.id,
    role: "builder",
    expectedVersion: 1,
    reason: "revoked",
  });
  expect(() =>
    f.engine.store.db
      .query("UPDATE assignments SET status='active' WHERE id=?")
      .run(a.id),
  ).toThrow();
  expect(() =>
    f.engine.store.db
      .query("UPDATE assignments SET lease_epoch=99 WHERE id=?")
      .run(a.id),
  ).toThrow();
});

test("bk start, session ensure, and top-level bk next automate setup and discovery", () => {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-auto-"));
  try {
    const home = join(root, "state");
    const repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Auto Test"]);
    execFileSync("git", [
      "-C",
      repo,
      "config",
      "user.email",
      "auto@example.invalid",
    ]);
    writeFileSync(join(repo, "README.md"), "auto\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);

    // One-command start initializes DB, registers repo, creates + seals patch contract.
    const started = dispatch(
      [
        "lead",
        "start",
        "--path",
        repo,
        "--title",
        "Auto patch",
        "--goal",
        "Fix bug cleanly",
        "--",
        "bun",
        "test",
      ],
      home,
    );
    expect(started).toStartWith("OK task=T-");
    expect(started).toContain("stage=building version=1");
    const taskId = started.match(/task=([^ ]+)/)![1]!;

    // Re-running start on same repo reuses existing project without ALREADY_EXISTS.
    const second = dispatch(
      [
        "lead",
        "start",
        "--path",
        repo,
        "--title",
        "Second patch",
        "--goal",
        "Another fix",
        "--",
        "bun",
        "test",
      ],
      home,
    );
    expect(second).toStartWith("OK task=T-");
    const project1 = started.match(/project=([^ ]+)/)![1]!;
    const project2 = second.match(/project=([^ ]+)/)![1]!;
    expect(project2).toBe(project1);

    // session ensure reuses active session instead of creating duplicates.
    const ag = dispatch(
      ["agent", "register", "--name", "Worker", "--provider", "opencode"],
      home,
    );
    const agentId = ag.match(/agent=([^ ]+)/)![1]!;
    const s1 = dispatch(
      ["session", "start", "--agent", agentId, "--external-ref", "tab-1"],
      home,
    );
    const s2 = dispatch(
      ["session", "start", "--agent", agentId, "--external-ref", "tab-1"],
      home,
    );
    expect(s1).toBe(s2);
    const sessionId = s1.match(/session=([^ ]+)/)![1]!;

    // 0 active tasks -> EMPTY assignments
    expect(dispatch(["next", "--session", sessionId], home)).toBe(
      "EMPTY assignments",
    );

    // Assign & claim 1 task -> bk next auto-discovers it without task ID.
    dispatch(
      [
        "lead",
        "task",
        "assign",
        taskId,
        "--to",
        sessionId,
        "--role",
        "builder",
        "--if-version",
        "1",
      ],
      home,
    );
    const store = new Store({ home });
    try {
      new Engine(store).claim({
        task: taskId,
        session: sessionId,
        role: "builder",
      });
    } finally {
      store.close();
    }
    const nextSingle = dispatch(["next", "--session", sessionId], home);
    expect(nextSingle).toContain(`TASK ${taskId} stage=building`);
    expect(nextSingle).toContain("NEXT bk build finish");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("task dependency DAG enforces serial/parallel waves, blocks cycles and cross-project edges, and gates claim", () => {
  const f = createFixture();
  const team = setupTeam(f);
  const t1 = team.task;
  const t2 = f.engine.createTask({
    project: team.project.id,
    title: "Parallel task",
    goal: "Can run in wave 1",
    lane: "patch",
  });
  const t3 = f.engine.createTask({
    project: team.project.id,
    title: "Serial task",
    goal: "Depends on T1 and T2",
    lane: "patch",
  });
  const otherProj = f.engine.registerProject({
    path: (() => {
      const p2 = join(f.root, "repo2");
      mkdirSync(p2);
      execFileSync("git", ["init", "-q", p2]);
      return p2;
    })(),
    name: "Other",
  }).project;
  const tOther = f.engine.createTask({
    project: otherProj.id,
    title: "Foreign task",
    goal: "Cross project",
  });

  // Self-dependency and cross-project dependency rejected.
  errorCode(
    () =>
      f.engine.addDependency({
        task: t1.id,
        dependsOn: t1.id,
        expectedVersion: 0,
      }),
    "INVALID_INPUT",
  );
  errorCode(
    () =>
      f.engine.addDependency({
        task: t3.id,
        dependsOn: tOther.id,
        expectedVersion: 0,
      }),
    "INVALID_INPUT",
  );

  // Add T3 -> T1 and T3 -> T2
  f.engine.addDependency({
    task: t3.id,
    dependsOn: t1.id,
    expectedVersion: 0,
  });
  f.engine.addDependency({
    task: t3.id,
    dependsOn: t2.id,
    expectedVersion: 1,
  });

  // Cycle T1 -> T3 rejected.
  errorCode(
    () =>
      f.engine.addDependency({
        task: t1.id,
        dependsOn: t3.id,
        expectedVersion: 0,
      }),
    "INVALID_INPUT",
  );

  // Schedule has Wave 1 (T1, T2 parallel/ready) and Wave 2 (T3 serial/blocked).
  const waves = f.engine.projectSchedule(team.project.id);
  expect(waves).toHaveLength(2);
  expect(waves[0]!.wave).toBe(1);
  expect(waves[0]!.tasks.map((x) => x.task.id)).toEqual([t1.id, t2.id]);
  expect(waves[0]!.tasks.every((x) => x.status === "ready")).toBe(true);
  expect(waves[1]!.wave).toBe(2);
  expect(waves[1]!.tasks[0]!.task.id).toBe(t3.id);
  expect(waves[1]!.tasks[0]!.status).toBe("blocked");

  // Claiming T3 while T1/T2 are unverified is blocked.
  f.engine.assign({
    task: t3.id,
    session: team.builderSession.id,
    role: "builder",
    expectedVersion: 2,
  });
  errorCode(
    () =>
      f.engine.claim({
        task: t3.id,
        session: team.builderSession.id,
        role: "builder",
      }),
    "BLOCKED_DEPENDENCY",
  );

  // Removing dependencies unblocks claim.
  f.engine.removeDependency({
    task: t3.id,
    dependsOn: t1.id,
    expectedVersion: 3,
  });
  f.engine.removeDependency({
    task: t3.id,
    dependsOn: t2.id,
    expectedVersion: 4,
  });
  const claimed = f.engine.claim({
    task: t3.id,
    session: team.builderSession.id,
    role: "builder",
  });
  expect(claimed.status).toBe("active");
});

test("git/gh-style status, universal show, log, and per-command help work cleanly", () => {
  const f = createFixture();
  const team = setupTeam(f);
  f.engine.assign({
    task: team.task.id,
    session: team.builderSession.id,
    role: "builder",
    expectedVersion: 0,
  });
  f.engine.claim({
    task: team.task.id,
    session: team.builderSession.id,
    role: "builder",
  });

  // Progressive help: top-level, topic, and <group> --help / -h
  expect(dispatch(["help"], f.home)).toContain("usage: bk <role|command>");
  expect(dispatch(["help", "task"], f.home)).toContain("bk lead task <");
  expect(dispatch(["review", "--help"], f.home)).toContain(
    "bk review <command>",
  );
  expect(dispatch(["status", "-h"], f.home)).toContain(
    "bk status [--session ID]",
  );
  errorCode(() => dispatch(["help", "nope"], f.home), "USAGE");

  // bk status (<=4 lines)
  const st = dispatch(["status", "--session", team.builderSession.id], f.home);
  expect(st.split("\n").length).toBeLessThanOrEqual(4);
  expect(st).toContain(`ACTIVE ${team.task.id} "`);
  expect(st).toContain("stage=draft role=builder");
  expect(st).toContain("INBOX 0 unread");

  // bk show auto-routes T-* and P-*
  expect(dispatch(["show", team.task.id], f.home)).toContain(
    `TASK ${team.task.id}`,
  );
  expect(dispatch(["show", team.project.id], f.home)).toContain(
    `PROJECT ${team.project.id}`,
  );

  // bk log auto-discovers active task
  const logOut = dispatch(["log", "--session", team.builderSession.id], f.home);
  expect(logOut).toContain("EVENT E-");
  expect(logOut).toContain("assignment.claimed");
});

test("CLI auto-resolves omitted task ID and --if-version from single active session task", async () => {
  const f = createFixture();
  const team = setupTeam(f);
  const startOut = dispatch(
    [
      "lead",
      "start",
      "--path",
      f.repo,
      "--title",
      "Auto task",
      "--goal",
      "Verify omitted task ID and version",
      "--to",
      team.builderSession.id,
      "--role",
      "builder",
      "--",
      "echo",
      "ok",
    ],
    f.home,
  );
  const autoTaskId = /task=(T-[A-Za-z0-9]+)/.exec(startOut)![1]!;
  f.engine.claim({
    task: autoTaskId,
    session: team.builderSession.id,
    role: "builder",
  });

  // explicit stale --if-version still fails with VERSION_CONFLICT
  await expect(
    dispatchAsync(
      [
        "build",
        "finish",
        "--summary",
        "Stale",
        "--if-version",
        "0",
        "--session",
        team.builderSession.id,
        "--worktree",
        f.repo,
      ],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

  // builder omits both task ID and --if-version on build finish
  writeFileSync(join(f.repo, "auto.txt"), "ok\n");
  execFileSync("git", ["-C", f.repo, "add", "auto.txt"]);
  execFileSync("git", ["-C", f.repo, "commit", "-q", "-m", "auto submit"]);
  const workOut = await dispatchAsync(
    [
      "build",
      "finish",
      "--summary",
      "Auto task and version",
      "--session",
      team.builderSession.id,
      "--worktree",
      f.repo,
    ],
    f.home,
  );
  expect(workOut).toContain("stage=verifying");
  const workId = /work=(W-[A-Za-z0-9]+)/.exec(workOut)![1]!;

  // check list auto-picks task from --session
  const chkList = dispatch(
    ["build", "check", "list", "--session", team.builderSession.id],
    f.home,
  );
  expect(chkList).toContain("CHECK ACC-1");

  // missing task ID with unassigned session fails cleanly with USAGE
  const idleAgent = f.engine.registerAgent({
    name: "idle",
    provider: "local",
  });
  const idleSession = f.engine.startSession({
    agent: idleAgent.id,
    adapter: "cli",
  });
  await expect(
    dispatchAsync(
      ["build", "finish", "--summary", "Nope", "--session", idleSession.id],
      f.home,
    ),
  ).rejects.toMatchObject({ code: "USAGE" });
  expect(workId).toStartWith("W-");
});
