// GET/POST /sessions/:id/mcp in a personal workspace (routeApiRequest + the
// runtime over the local graph db, a FakeRunnerAdapter standing in for the
// runner and its CLI): the thread's MCP server panel, toggles, sign-in with
// success, failure and cancel, a thread without a live run, a thread on
// another device and another user's thread. The team workspace half lives
// in test/agent-router-sessions.test.ts; the Claude adapter's own CLI
// calls in test/runner-claude-mcp.test.ts.

import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setDbForTesting } from "../apps/server/infra/db.js";
import { routeApiRequest } from "../apps/server/api/router.js";
import { registerAdapter, clearRegistryForTests } from "../apps/server/domain/runner/registry.js";
import { FakeRunnerAdapter, type FakeRunnerAdapterOptions } from "../apps/server/domain/runner/adapters/fake.js";
import { DbSessionStore } from "../apps/server/domain/runner/store.js";
import { createSessionRuntime } from "../apps/server/domain/runner/session-runtime.js";
import { setSessionRuntimeForTesting } from "../apps/server/boot/session-runtime.js";
import { createSession } from "../apps/server/domain/sessions.js";
import { installTestContentDb } from "./helpers/content-db.js";
import type { SessionContentStore } from "../apps/server/domain/runner/store-content.js";
import type { ProvisionRunResult } from "../apps/server/domain/runner/provision.js";
import type { RunnerMcpLoginResult, RunnerMcpServer } from "../apps/server/domain/runner/types.js";
import { makeSharedDb, type SharedDb } from "./helpers/shared-db.js";
import type { RequestIdentity } from "../apps/server/auth/request-identity.js";
import type { SessionMcpInfo, SessionSummary } from "../apps/server/shared/api-types.js";
import { capturingResponse, fakeRequest } from "./helpers/http-fakes.js";
import { insertIgnore } from "../apps/server/infra/sql.js";
import { registerMirror } from "../apps/server/domain/sync/mirror-registry.js";
import { resetLocalDbForTests } from "../apps/server/domain/sync/local-db.js";

// The run's MCP bearer, and what a sign-in's terminal output would carry:
// neither may end up in the transcript or the audit log.
const RUN_TOKEN = "portuni-run-token-SECRET-5c1d";
const LOGIN_URL_SECRET = "state=OAUTH-STATE-SECRET-77";

const LIVE: RunnerMcpServer[] = [
  { name: "portuni", origin: "portuni", status: "connected", error: null, managed: true, remote: true },
  { name: "authy", origin: "profile", status: "needs_auth", error: null, managed: false, remote: true },
  { name: "good-one", origin: "profile", status: "connected", error: null, managed: false, remote: false },
  { name: "plugin:ctx:ctx", origin: "plugin", status: "connected", error: null, managed: false, remote: false },
];

const PROFILE: RunnerMcpServer[] = [
  { name: "authy", origin: "profile", status: "needs_auth", error: null, managed: false, remote: true },
  { name: "broken", origin: "profile", status: "failed", error: "ENOENT", managed: false, remote: false },
];

function identity(userId: string): RequestIdentity {
  return {
    userId,
    email: `${userId.toLowerCase()}@x.com`,
    name: userId,
    globalScope: "write",
    groups: [],
    groupIds: [],
    via: "env",
  };
}

async function call(who: RequestIdentity, method: string, path: string, body?: unknown) {
  const captured = { statusCode: 0, body: "" };
  const req = fakeRequest(
    method,
    path,
    body !== undefined ? { "content-type": "application/json" } : {},
    body !== undefined ? JSON.stringify(body) : "",
  );
  const res = capturingResponse(req, captured);
  await routeApiRequest(req, res, new URL(`http://localhost${path}`), who);
  return captured;
}

function stubProvision() {
  return async (input: { nodeId: string }): Promise<ProvisionRunResult> => ({
    cwd: "/tmp/mirror",
    orientation: "orientation text",
    mcp: { url: "http://localhost:4011/mcp", token: RUN_TOKEN, homeNodeId: input.nodeId },
    portuniRoot: "/tmp",
    mirrors: ["/tmp/mirror"],
  });
}

// A sign-in the test finishes: each call waits until the test resolves it
// (or, with `onAbort`, until the runtime aborts its signal).
function controllableLogin(onAbort?: RunnerMcpLoginResult) {
  const calls: Array<{
    name: string;
    instanceEnv: Readonly<Record<string, string>>;
    signal: AbortSignal;
    cwd?: string;
  }> = [];
  const resolvers: Array<(r: RunnerMcpLoginResult) => void> = [];
  const login: NonNullable<FakeRunnerAdapterOptions["login"]> = (input) => {
    calls.push(input);
    return new Promise<RunnerMcpLoginResult>((resolve) => {
      resolvers.push(resolve);
      if (onAbort) input.signal.addEventListener("abort", () => resolve(onAbort), { once: true });
    });
  };
  return {
    login,
    calls,
    finish(result: RunnerMcpLoginResult): void {
      const r = resolvers.shift();
      assert.ok(r, "a sign-in is pending");
      r(result);
    },
  };
}

let dbFixture: SharedDb;
let dataDir: string;
let content: SessionContentStore;

async function installRuntime(opts: Omit<FakeRunnerAdapterOptions, "script"> = {}): Promise<FakeRunnerAdapter> {
  clearRegistryForTests();
  const adapter = new FakeRunnerAdapter({ script: [{ wait: "message" }], ...opts });
  registerAdapter(adapter);
  content = (await installTestContentDb()).content;
  setSessionRuntimeForTesting(
    createSessionRuntime({
      store: new DbSessionStore(dbFixture.db),
      content,
      registry: { getAdapter: (id) => (id === adapter.id ? adapter : null) },
      provision: stubProvision(),
    }),
  );
  return adapter;
}

async function startLive(): Promise<SessionSummary> {
  const res = await call(identity("U1"), "POST", "/sessions", {
    node_id: dbFixture.nodeId,
    brief: "x",
    runner: "fake",
  });
  assert.equal(res.statusCode, 201, res.body);
  return (JSON.parse(res.body) as { session: SessionSummary }).session;
}

async function noRunSession(hostId: string): Promise<string> {
  const session = await createSession(dbFixture.db, "U1", {
    node_id: dbFixture.nodeId,
    session_type: "interactive_task",
    runner: "fake",
    host_id: hostId,
  });
  return session.id;
}

async function getMcp(sessionId: string, query = "", who = "U1"): Promise<{ status: number; body: SessionMcpInfo }> {
  const res = await call(identity(who), "GET", `/sessions/${sessionId}/mcp${query}`);
  return { status: res.statusCode, body: JSON.parse(res.body) as SessionMcpInfo };
}

async function postMcp(
  sessionId: string,
  body: { action: string; server?: string },
  who = "U1",
): Promise<{ status: number; body: SessionMcpInfo & { code?: string; params?: Record<string, string> } }> {
  const res = await call(identity(who), "POST", `/sessions/${sessionId}/mcp`, body);
  return { status: res.statusCode, body: JSON.parse(res.body) as SessionMcpInfo & { code?: string } };
}

// Polls the sign-in alone until it is no longer running; bounded, no timer.
async function loginDone(sessionId: string): Promise<NonNullable<SessionMcpInfo["login"]>> {
  for (let i = 0; i < 500; i++) {
    const { body } = await getMcp(sessionId, "?part=login");
    if (body.login && body.login.state !== "running") return body.login;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("the sign-in never finished");
}

function row(info: SessionMcpInfo, name: string) {
  const server = info.servers.find((s) => s.name === name);
  assert.ok(server, `server ${name} listed`);
  return server;
}

describe("GET/POST /sessions/:id/mcp (personal workspace)", () => {
  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "portuni-session-mcp-"));
    process.env.PORTUNI_DATA_DIR = dataDir;
    process.env.PORTUNI_WORKSPACE_ROOT = dataDir;
    resetLocalDbForTests();
    process.env.PORTUNI_HOST_ID = "test-host-1";
    process.env.PORTUNI_HOST_LABEL = "Test Host 1";
  });

  after(async () => {
    setDbForTesting(null);
    setSessionRuntimeForTesting(null);
    clearRegistryForTests();
    resetLocalDbForTests();
    delete process.env.PORTUNI_DATA_DIR;
    delete process.env.PORTUNI_WORKSPACE_ROOT;
    delete process.env.PORTUNI_HOST_ID;
    delete process.env.PORTUNI_HOST_LABEL;
    await rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dbFixture = await makeSharedDb();
    await dbFixture.db.execute({
      sql: insertIgnore(dbFixture.db.dialect, "INSERT OR IGNORE INTO users (id, email, name) VALUES (?, ?, ?)"),
      args: ["U2", "u2@x.com", "U2"],
    });
    setDbForTesting(dbFixture.db);
  });

  test("a live run lists its servers with origin, status and what can be signed in to", async () => {
    const adapter = await installRuntime({ mcpServers: LIVE, profileMcpServers: PROFILE });
    const session = await startLive();
    const { status, body } = await getMcp(session.id);
    assert.equal(status, 200);
    assert.equal(body.source, "live");
    assert.equal(body.host, null);
    assert.equal(body.login, null);
    assert.deepEqual(
      body.servers.map((s) => [s.name, s.origin, s.status, s.managed, s.can_login]),
      [
        ["portuni", "portuni", "connected", true, false],
        ["authy", "profile", "needs_auth", false, true],
        ["good-one", "profile", "connected", false, false],
        ["plugin:ctx:ctx", "plugin", "connected", false, false],
      ],
    );
    assert.equal(adapter.listMcpServersCalls, 0, "a live run is asked, not the CLI");
  });

  test("disable then enable a profile server; managed, unknown and run-less toggles are refused", async () => {
    const adapter = await installRuntime({ mcpServers: LIVE, profileMcpServers: PROFILE });
    const session = await startLive();

    const off = await postMcp(session.id, { action: "disable", server: "good-one" });
    assert.equal(off.status, 200);
    assert.equal(off.body.source, "live");
    assert.equal(row(off.body, "good-one").status, "disabled");
    const on = await postMcp(session.id, { action: "enable", server: "good-one" });
    assert.equal(on.status, 200);
    assert.equal(row(on.body, "good-one").status, "connected");
    assert.deepEqual(adapter.mcpActions, [
      { name: "good-one", action: "disable" },
      { name: "good-one", action: "enable" },
    ]);

    const managed = await postMcp(session.id, { action: "disable", server: "portuni" });
    assert.equal(managed.status, 409);
    assert.equal(managed.body.code, "MCP_SERVER_MANAGED");
    const unknown = await postMcp(session.id, { action: "reconnect", server: "nope" });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, "MCP_SERVER_NOT_FOUND");
    assert.equal(adapter.mcpActions.length, 2, "a refused act never reaches the runner");

    const idle = await noRunSession("test-host-1");
    const noRun = await postMcp(idle, { action: "disable", server: "authy" });
    assert.equal(noRun.status, 409);
    assert.equal(noRun.body.code, "NO_LIVE_RUN");
  });

  // The SDK applies an enable or a reconnect and then rejects when the
  // server does not come up connected (CLI 2.1.353: "Server status:
  // needs-auth", "ECONNREFUSED: ..."); the fake does the same.
  test("turn on or reconnect that leaves the server needing a sign-in or failed answers the server as it is now", async () => {
    const adapter = await installRuntime({
      mcpServers: LIVE,
      connectsAs: { authy: "needs_auth", "good-one": "failed" },
    });
    const session = await startLive();
    assert.equal((await postMcp(session.id, { action: "disable", server: "authy" })).status, 200);
    const on = await postMcp(session.id, { action: "enable", server: "authy" });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(row(on.body, "authy").status, "needs_auth");
    assert.equal(row(on.body, "authy").can_login, true, "Sign in is offered at once");

    const again = await postMcp(session.id, { action: "reconnect", server: "good-one" });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(row(again.body, "good-one").status, "failed");

    assert.equal((await postMcp(session.id, { action: "disable", server: "good-one" })).status, 200);
    const onFailed = await postMcp(session.id, { action: "enable", server: "good-one" });
    assert.equal(onFailed.status, 200, JSON.stringify(onFailed.body));
    assert.equal(row(onFailed.body, "good-one").status, "failed");

    // A reconnect that rejects and leaves the server exactly as it was did
    // nothing the panel could show: that stays a refusal.
    const same = await postMcp(session.id, { action: "reconnect", server: "good-one" });
    assert.equal(same.status, 409);
    assert.equal(same.body.code, "MCP_ACTION_FAILED");
    assert.equal(adapter.mcpActions.length, 6);
  });

  test("a sign-in whose reconnect fails for another reason says so", async () => {
    const fakeLogin = controllableLogin();
    await installRuntime({ mcpServers: LIVE, connectsAs: { authy: "failed" }, login: fakeLogin.login });
    const session = await startLive();
    assert.equal((await postMcp(session.id, { action: "login", server: "authy" })).status, 200);
    fakeLogin.finish({ ok: true, next_start: false });
    const login = await loginDone(session.id);
    assert.equal(login.state, "succeeded");
    assert.equal(login.reconnect, "failed");
  });

  test("an act the runner refuses or does not answer is a clear refusal, not a 500", async () => {
    await installRuntime({ mcpServers: LIVE, mcpActionError: new Error("the runner did not answer in time") });
    const session = await startLive();
    const res = await postMcp(session.id, { action: "reconnect", server: "good-one" });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "MCP_ACTION_FAILED");
  });

  test("a sign-in without a live run whose listing fails is a clear refusal", async () => {
    await installRuntime({ profileMcpServers: new Error("claude mcp list failed"), login: async () => ({ ok: true, next_start: false }) });
    const idle = await noRunSession("test-host-1");
    const res = await postMcp(idle, { action: "login", server: "authy" });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "MCP_ACTION_FAILED");
  });

  test("a sign-in that succeeds reconnects the live run's server; nothing of it reaches the transcript", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, profileMcpServers: PROFILE, login: fakeLogin.login });
    const session = await startLive();
    const eventsBefore = await content.listEvents(session.id);

    const started = await postMcp(session.id, { action: "login", server: "authy" });
    assert.equal(started.status, 200);
    assert.equal(started.body.source, "skipped");
    assert.equal(started.body.login?.server, "authy");
    assert.equal(started.body.login?.state, "running");
    assert.equal(fakeLogin.calls.length, 1);
    assert.equal(fakeLogin.calls[0].name, "authy");

    const pending = await getMcp(session.id, "?part=login");
    assert.equal(pending.body.login?.state, "running");
    assert.equal(pending.body.login?.finished_at, null);

    const second = await postMcp(session.id, { action: "login", server: "authy" });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "MCP_LOGIN_RUNNING");
    assert.equal(fakeLogin.calls.length, 1, "no second sign-in started");

    fakeLogin.finish({ ok: true, next_start: false });
    const login = await loginDone(session.id);
    assert.equal(login.state, "succeeded");
    assert.equal(login.error, null);
    assert.equal(login.reconnect, "reconnected");
    assert.equal(typeof login.finished_at, "string");
    assert.deepEqual(adapter.mcpActions, [{ name: "authy", action: "reconnect" }]);
    assert.equal(row((await getMcp(session.id)).body, "authy").status, "connected");

    const eventsAfter = await content.listEvents(session.id);
    assert.deepEqual(
      eventsAfter.map((e) => e.kind),
      eventsBefore.map((e) => e.kind),
      "the panel writes no event",
    );
    const transcript = JSON.stringify(eventsAfter);
    assert.equal(transcript.includes(RUN_TOKEN), false, "the run's token is not in the transcript");
    assert.equal(transcript.includes(LOGIN_URL_SECRET), false);
    const audit = await dbFixture.db.execute({ sql: "SELECT * FROM audit_log WHERE target_id = ?", args: [session.id] });
    const auditText = JSON.stringify(audit.rows);
    assert.equal(auditText.includes(RUN_TOKEN), false, "nor in the audit log");
    assert.equal(auditText.includes(LOGIN_URL_SECRET), false);
  });

  test("a sign-in the running process does not take over says a new session will", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, reconnectKeepsNeedsAuth: true, login: fakeLogin.login });
    const session = await startLive();
    assert.equal((await postMcp(session.id, { action: "login", server: "authy" })).status, 200);
    fakeLogin.finish({ ok: true, next_start: false });
    const login = await loginDone(session.id);
    assert.equal(login.state, "succeeded");
    assert.equal(login.reconnect, "new_session");
    assert.deepEqual(adapter.mcpActions, [{ name: "authy", action: "reconnect" }]);
  });

  test("a sign-in that fails names why and leaves the run alone", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, login: fakeLogin.login });
    const session = await startLive();
    assert.equal((await postMcp(session.id, { action: "login", server: "authy" })).status, 200);
    fakeLogin.finish({ ok: false, error: "not_interactive" });
    const login = await loginDone(session.id);
    assert.equal(login.state, "failed");
    assert.equal(login.error, "not_interactive");
    assert.equal(login.reconnect, null);
    assert.deepEqual(adapter.mcpActions, []);
  });

  test("cancel_login aborts the running sign-in", async () => {
    const fakeLogin = controllableLogin({ ok: false, error: "cancelled" });
    await installRuntime({ mcpServers: LIVE, login: fakeLogin.login });
    const session = await startLive();
    assert.equal((await postMcp(session.id, { action: "login", server: "authy" })).status, 200);
    const cancel = await postMcp(session.id, { action: "cancel_login" });
    assert.equal(cancel.status, 200);
    assert.equal(fakeLogin.calls[0].signal.aborted, true);
    const login = await loginDone(session.id);
    assert.equal(login.state, "cancelled");
    assert.equal(login.error, null);
  });

  test("a managed or unknown server cannot be signed in to", async () => {
    const fakeLogin = controllableLogin();
    await installRuntime({ mcpServers: LIVE, login: fakeLogin.login });
    const session = await startLive();
    const managed = await postMcp(session.id, { action: "login", server: "portuni" });
    assert.equal(managed.status, 409);
    assert.equal(managed.body.code, "MCP_SERVER_MANAGED");
    const unknown = await postMcp(session.id, { action: "login", server: "nope" });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, "MCP_SERVER_NOT_FOUND");
    assert.equal(fakeLogin.calls.length, 0);
  });

  test("a thread without a live run lists the runner's profile and signs in there", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, profileMcpServers: PROFILE, login: fakeLogin.login });
    const sessionId = await noRunSession("test-host-1");

    const { status, body } = await getMcp(sessionId);
    assert.equal(status, 200);
    assert.equal(body.source, "profile");
    assert.equal(body.host, null);
    assert.deepEqual(
      body.servers.map((s) => [s.name, s.status, s.error, s.can_login]),
      [
        ["authy", "needs_auth", null, true],
        ["broken", "failed", "ENOENT", false],
      ],
    );
    assert.equal(adapter.listMcpServersCalls, 1);

    const onlyLogin = await getMcp(sessionId, "?part=login");
    assert.equal(onlyLogin.body.source, "skipped");
    assert.deepEqual(onlyLogin.body.servers, []);
    assert.equal(adapter.listMcpServersCalls, 1, "?part=login never asks the CLI");

    assert.equal((await postMcp(sessionId, { action: "login", server: "authy" })).status, 200);
    assert.equal(adapter.listMcpServersCalls, 1, "the sign-in checks the name against the panel's last listing");
    fakeLogin.finish({ ok: true, next_start: false });
    const login = await loginDone(sessionId);
    assert.equal(login.state, "succeeded");
    assert.equal(login.reconnect, "no_run");
    assert.deepEqual(adapter.mcpActions, []);
  });

  // The profile can configure a server for one folder alone; the runner
  // lists it and signs in to it only from there, as its runs run there.
  test("a thread without a live run lists and signs in from its folder on this device", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ profileMcpServers: PROFILE, login: fakeLogin.login });
    const sessionId = await noRunSession("test-host-1");

    // No folder on this device: the runner's neutral folder.
    await getMcp(sessionId);
    const missing = join(dataDir, "no-such-mirror");
    await registerMirror("U1", dbFixture.nodeId, missing);
    await getMcp(sessionId);
    const folder = await mkdtemp(join(dataDir, "mirror-"));
    await registerMirror("U1", dbFixture.nodeId, folder);
    await getMcp(sessionId);
    assert.deepEqual(adapter.listMcpServersCwds, [undefined, undefined, folder]);

    assert.equal((await postMcp(sessionId, { action: "login", server: "authy" })).status, 200);
    assert.equal(fakeLogin.calls[0]?.cwd, folder);
    fakeLogin.finish({ ok: false, error: "failed" });
    await loginDone(sessionId);
  });

  test("a thread another device runs names that device and refuses every act", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, profileMcpServers: PROFILE, login: fakeLogin.login });
    const sessionId = await noRunSession("other-host");
    const { status, body } = await getMcp(sessionId);
    assert.equal(status, 200);
    assert.equal(body.source, "elsewhere");
    assert.equal(body.host, "other-host");
    assert.deepEqual(body.servers, []);
    assert.equal(adapter.listMcpServersCalls, 0);
    for (const act of [
      { action: "disable", server: "authy" },
      { action: "login", server: "authy" },
    ]) {
      const res = await postMcp(sessionId, act);
      assert.equal(res.status, 409, act.action);
      assert.equal(res.body.code, "MCP_RUN_ELSEWHERE");
    }
    assert.equal(fakeLogin.calls.length, 0);
  });

  test("another user's thread is 404 on GET and POST", async () => {
    const fakeLogin = controllableLogin();
    const adapter = await installRuntime({ mcpServers: LIVE, login: fakeLogin.login });
    const session = await startLive();
    const get = await call(identity("U2"), "GET", `/sessions/${session.id}/mcp`);
    assert.equal(get.statusCode, 404);
    assert.equal((JSON.parse(get.body) as { code: string }).code, "SESSION_NOT_FOUND");
    for (const act of [
      { action: "disable", server: "good-one" },
      { action: "login", server: "authy" },
    ]) {
      const post = await call(identity("U2"), "POST", `/sessions/${session.id}/mcp`, act);
      assert.equal(post.statusCode, 404, act.action);
      assert.equal((JSON.parse(post.body) as { code: string }).code, "SESSION_NOT_FOUND");
    }
    assert.deepEqual(adapter.mcpActions, []);
    assert.equal(fakeLogin.calls.length, 0);
  });

  test("a body without a server is refused before the runtime", async () => {
    const adapter = await installRuntime({ mcpServers: LIVE });
    const session = await startLive();
    const res = await call(identity("U1"), "POST", `/sessions/${session.id}/mcp`, { action: "disable" });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(adapter.mcpActions, []);
  });
});
