import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "../src/cli.ts";
import { Store } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { recordObjectRow, writeObjectBlob } from "../src/objects.ts";
import { handleWebRequest, startWebServer } from "../src/web_server.ts";

type Fixture = {
  root: string;
  home: string;
  repo: string;
  webDir: string;
  store: Store;
  engine: Engine;
};

const created: Fixture[] = [];

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-web-test-"));
  const home = join(root, "state");
  const repo = join(root, "repo");
  const webDir = join(root, "web");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(
    join(webDir, "index.html"),
    "<html><body>BitDesk</body></html>",
  );
  writeFileSync(join(webDir, "assets", "app.js"), "console.log('ok');");

  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "BitDesk Test"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "test@example.invalid",
  ]);
  writeFileSync(join(repo, "README.md"), "# sample\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

  const store = new Store({ home, initialize: true });
  const engine = new Engine(store);
  const f = { root, home, repo, webDir, store, engine };
  created.push(f);
  return f;
}

afterEach(() => {
  while (created.length > 0) {
    const f = created.pop()!;
    try {
      f.store.close();
    } catch {
      // ignore already closed
    }
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("handleWebRequest serves overview, project, task, evidence, and static assets", async () => {
  const f = createFixture();
  const { project } = f.engine.registerProject({
    name: "sample",
    path: f.repo,
  });
  const agent = f.engine.registerAgent({
    name: "codex",
    provider: "openai",
    model: "gpt-5",
  });
  const session = f.engine.startSession({
    agent: agent.id,
    adapter: "cli",
    externalRef: "ref-1",
  });
  const task = f.engine.createTask({
    project: project.id,
    title: "Add health endpoint",
    goal: "Expose /healthz",
    lane: "patch",
  });
  f.engine.assign({
    task: task.id,
    session: session.id,
    role: "builder",
    expectedVersion: task.version,
  });
  const meta = writeObjectBlob(f.home, "all tests passed\nline 2\n");
  const evSha = f.store.write(() => recordObjectRow(f.store.db, meta)).sha256;

  const ovRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/api/overview"),
  );
  expect(ovRes.status).toBe(200);
  const ov = (await ovRes.json()) as {
    projects: Array<{ id: string; counts: { total: number; active: number } }>;
    agents: Array<{ id: string }>;
    sessions: Array<{ id: string }>;
  };
  expect(ov.projects).toHaveLength(1);
  expect(ov.projects[0]?.id).toBe(project.id);
  expect(ov.projects[0]?.counts.total).toBe(1);
  expect(ov.projects[0]?.counts.active).toBe(1);
  expect(ov.agents.some((a) => a.id === agent.id)).toBe(true);
  expect(ov.sessions.some((s) => s.id === session.id)).toBe(true);

  const prRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request(`http://127.0.0.1/api/projects/${project.id}`),
  );
  expect(prRes.status).toBe(200);
  const pr = (await prRes.json()) as {
    tasks: Array<{ id: string }>;
    waves: Array<{ wave: number; tasks: Array<{ task: { id: string } }> }>;
    liveAssignments: Array<{ task_id: string; role: string }>;
  };
  expect(pr.tasks.map((t) => t.id)).toEqual([task.id]);
  expect(pr.waves[0]?.tasks.map((item) => item.task.id)).toEqual([task.id]);
  expect(pr.liveAssignments[0]?.role).toBe("builder");

  const taskRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request(`http://127.0.0.1/api/tasks/${task.id}`),
  );
  expect(taskRes.status).toBe(200);
  const td = (await taskRes.json()) as {
    task: { id: string; title: string };
    assignments: Array<{ role: string }>;
  };
  expect(td.task.title).toBe("Add health endpoint");
  expect(td.assignments).toHaveLength(1);

  const evRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request(`http://127.0.0.1/api/evidence/${evSha}?lines=10`),
  );
  expect(evRes.status).toBe(200);
  const ev = (await evRes.json()) as { sha256: string; excerpt: string };
  expect(ev.sha256).toBe(evSha);
  expect(ev.excerpt).toContain("all tests passed");

  const badEv = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/api/evidence/not-a-sha"),
  );
  expect(badEv.status).toBe(400);

  const bySlugAndNum = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/api/projects/sample/tasks/1"),
  );
  expect(bySlugAndNum.status).toBe(200);
  const sn = (await bySlugAndNum.json()) as {
    task: { id: string; number: number; project_slug: string };
  };
  expect(sn.task.id).toBe(task.id);
  expect(sn.task.number).toBe(1);
  expect(sn.task.project_slug).toBe("sample");

  const missingTask = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/api/tasks/T-does-not-exist"),
  );
  expect(missingTask.status).toBe(404);

  const postRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/api/overview", { method: "POST" }),
  );
  expect(postRes.status).toBe(405);

  const htmlRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/"),
  );
  expect(htmlRes.status).toBe(200);
  expect(await htmlRes.text()).toContain("BitDesk");

  const traversalRes = handleWebRequest(
    f.store,
    f.webDir,
    new Request("http://127.0.0.1/../../etc/passwd"),
  );
  expect(traversalRes.status).toBe(200);
  expect(await traversalRes.text()).toContain("BitDesk");
});

test("startWebServer binds custom host/port, serves HTTP, and stops cleanly", async () => {
  const f = createFixture();
  f.engine.registerProject({ name: "live-repo", path: f.repo });
  f.store.close();

  const server = startWebServer({
    home: f.home,
    host: "127.0.0.1",
    port: 0,
    webDir: f.webDir,
  });
  try {
    expect(server.host).toBe("127.0.0.1");
    expect(server.url).toStartWith("http://127.0.0.1:");
    const res = await fetch(`${server.url}/api/overview`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: Array<{ name: string }>;
    };
    expect(body.projects[0]?.name).toBe("live-repo");

    const ui = await fetch(server.url);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain("BitDesk");
  } finally {
    server.stop();
  }
});

test("startWebServer auto-initializes when run against a brand-new home dir", async () => {
  const root = mkdtempSync(join(tmpdir(), "bitdesk-web-empty-"));
  const home = join(root, "fresh-state");
  const webDir = join(root, "web");
  mkdirSync(webDir, { recursive: true });
  writeFileSync(
    join(webDir, "index.html"),
    "<!doctype html><title>BitDesk</title>",
  );
  const server = startWebServer({
    home,
    host: "127.0.0.1",
    port: 0,
    webDir,
  });
  try {
    const res = await fetch(`${server.url}/api/overview`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: unknown[] };
    expect(body.projects).toEqual([]);
  } finally {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli help covers web --host/--port and sync dispatch rejects web", () => {
  const f = createFixture();
  expect(dispatch(["web", "--help"], f.home)).toContain(
    "bk web [--host HOST] [--port N]",
  );
  expect(() => dispatch(["web"], f.home)).toThrow("Use dispatchAsync for web");
  expect(() =>
    startWebServer({ home: f.home, host: "bad host", port: 0 }),
  ).toThrow("Invalid --host value");
});
