import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { MeldrailError, classify, type ErrorCode } from "../src/errors.ts";
import { dispatch, parseCliArgs } from "../src/cli.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "meldrail-test-"));
  const home = join(root, "private-state");
  const repo = join(root, "sample-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Meldrail Test"]);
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
    if (!(error instanceof MeldrailError)) throw error;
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
    schema: 1,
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
    ["project", "add", f.repo, "--name", "CLI project"],
    f.home,
  );
  expect(project).toStartWith("OK project=");
  const version = dispatch(["version"], f.home);
  expect(version).toBe("meldrail v0.1.0 schema=1");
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
      ["task", "list", "--project", project.match(/project=([^ ]+)/)![1]!],
      f.home,
    ),
  ).toBe("EMPTY tasks");
});

test("CLI parser rejects duplicate/unknown flags and missing values", () => {
  errorCode(
    () => parseCliArgs(["task", "show", "T-1", "--foo", "bar"]),
    "USAGE",
  );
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
    () => dispatch(["task", "new", "--project", "P-fake"], f.home),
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
    ["inbox", "show", "M-1", "--session", t.judgeSession.id],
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
