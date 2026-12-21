// GET /sessions/:id/context in a personal workspace (routeApiRequest + the
// runtime over the local graph db, a FakeRunnerAdapter standing in for the
// runner), and the pure mapping of the SDK's /context answer. The team
// workspace half (the sync agent's router against a fake central) lives in
// test/agent-router-sessions.test.ts.

import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ulid } from "ulid";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { setDbForTesting } from "../apps/server/infra/db.js";
import { routeApiRequest } from "../apps/server/api/router.js";
import { registerAdapter, clearRegistryForTests } from "../apps/server/domain/runner/registry.js";
import { FakeRunnerAdapter, type FakeRunnerAdapterOptions } from "../apps/server/domain/runner/adapters/fake.js";
import { DbSessionStore } from "../apps/server/domain/runner/store.js";
import { createSessionRuntime } from "../apps/server/domain/runner/session-runtime.js";
import { setSessionRuntimeForTesting } from "../apps/server/boot/session-runtime.js";
import { contextBreakdown } from "../apps/server/domain/runner/claude-capabilities.js";
import { createSession } from "../apps/server/domain/sessions.js";
import { installTestContentDb } from "./helpers/content-db.js";
import type { SessionContentStore } from "../apps/server/domain/runner/store-content.js";
import type { ProvisionRunResult } from "../apps/server/domain/runner/provision.js";
import { makeSharedDb, type SharedDb } from "./helpers/shared-db.js";
import type { RequestIdentity } from "../apps/server/auth/request-identity.js";
import type {
  RunnerCapabilitiesInfo,
  RunnerContextBreakdownInfo,
  SessionContextInfo,
  SessionSummary,
} from "../apps/server/shared/api-types.js";
import { capturingResponse, fakeRequest } from "./helpers/http-fakes.js";
import { insertIgnore } from "../apps/server/infra/sql.js";

const BREAKDOWN: RunnerContextBreakdownInfo = {
  categories: [
    { name: "System prompt", tokens: 3_000, kind: "used" },
    { name: "System tools", tokens: 12_000, kind: "used" },
    { name: "MCP tools", tokens: 4_000, kind: "used" },
    { name: "Messages", tokens: 21_000, kind: "used" },
    { name: "Free space", tokens: 127_000, kind: "free" },
    { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
  ],
  total_tokens: 40_000,
  max_tokens: 200_000,
  model: "claude-sonnet-5-5",
};

const LIMITS: RunnerCapabilitiesInfo = {
  commands: [],
  account: null,
  limits: {
    available: true,
    windows: [
      { id: "five_hour", utilization: 42, resets_at: "2026-12-19T15:00:00Z" },
      { id: "seven_day", utilization: 7, resets_at: "2026-12-24T09:00:00Z" },
    ],
  },
  probed_at: "2026-12-19T10:00:00Z",
};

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
    mcp: { url: "http://localhost:4011/mcp", token: "tok", homeNodeId: input.nodeId },
    portuniRoot: "/tmp",
    mirrors: ["/tmp/mirror"],
  });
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

async function getContext(sessionId: string, who = "U1"): Promise<{ status: number; body: SessionContextInfo }> {
  const res = await call(identity(who), "GET", `/sessions/${sessionId}/context`);
  return { status: res.statusCode, body: JSON.parse(res.body) as SessionContextInfo };
}

describe("GET /sessions/:id/context (personal workspace)", () => {
  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "portuni-session-context-"));
    process.env.PORTUNI_DATA_DIR = dataDir;
    process.env.PORTUNI_HOST_ID = "test-host-1";
    process.env.PORTUNI_HOST_LABEL = "Test Host 1";
  });

  after(async () => {
    setDbForTesting(null);
    setSessionRuntimeForTesting(null);
    clearRegistryForTests();
    delete process.env.PORTUNI_DATA_DIR;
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

  test("a live run answers its categories and the account's plan limits", async () => {
    const adapter = await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const session = await startLive();
    const { status, body } = await getContext(session.id);
    assert.equal(status, 200);
    assert.equal(body.breakdown_status, "live");
    assert.deepEqual(body.breakdown, BREAKDOWN);
    assert.equal(body.limits_status, "ok");
    assert.deepEqual(
      body.limits.map((w) => [w.id, w.utilization, w.resets_at]),
      [
        ["five_hour", 42, "2026-12-19T15:00:00Z"],
        ["seven_day", 7, "2026-12-24T09:00:00Z"],
      ],
    );
    assert.equal(body.host, null);
    assert.equal(adapter.contextUsageCalls, 1);
  });

  test("opening the panel runs no model turn and leaves the thread as it was", async () => {
    await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const session = await startLive();
    const eventsBefore = await content.listEvents(session.id);
    const recordBefore = await call(identity("U1"), "GET", `/sessions/${session.id}`);

    for (let i = 0; i < 2; i++) assert.equal((await getContext(session.id)).status, 200);

    const eventsAfter = await content.listEvents(session.id);
    assert.deepEqual(
      eventsAfter.map((e) => e.kind),
      eventsBefore.map((e) => e.kind),
      "no event, no user_message, no turn",
    );
    const recordAfter = await call(identity("U1"), "GET", `/sessions/${session.id}`);
    const before = JSON.parse(recordBefore.body) as SessionSummary;
    const after = JSON.parse(recordAfter.body) as SessionSummary;
    assert.equal(after.state, before.state);
    assert.equal(after.last_active_at, before.last_active_at);
  });

  test("a thread without a live run answers the record's last counters and the limits", async () => {
    await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const session = await createSession(dbFixture.db, "U1", {
      node_id: dbFixture.nodeId,
      session_type: "interactive_task",
      runner: "fake",
      host_id: "test-host-1",
    });
    await new DbSessionStore(dbFixture.db).patchSession(session.id, {
      context_used_tokens: 61_000,
      context_max_tokens: 200_000,
    });
    const { status, body } = await getContext(session.id);
    assert.equal(status, 200);
    assert.equal(body.breakdown_status, "no_run");
    assert.equal(body.breakdown, null);
    assert.equal(body.used_tokens, 61_000);
    assert.equal(body.max_tokens, 200_000);
    assert.equal(body.limits_status, "ok");
    assert.equal(body.limits.length, 2);
  });

  test("an account without plan limits hides them; the breakdown stays", async () => {
    await installRuntime({
      contextUsage: BREAKDOWN,
      capabilities: { ...LIMITS, limits: { available: false, windows: [] } },
    });
    const session = await startLive();
    const { body } = await getContext(session.id);
    assert.equal(body.breakdown_status, "live");
    assert.equal(body.limits_status, "none");
    assert.deepEqual(body.limits, []);
  });

  test("a runner that cannot tell its limits hides them", async () => {
    await installRuntime({ contextUsage: BREAKDOWN });
    const session = await startLive();
    const { body } = await getContext(session.id);
    assert.equal(body.limits_status, "none");
  });

  test("limits that cannot be read say so and leave the breakdown", async () => {
    for (const capabilities of [new Error("usage call failed"), { ...LIMITS, limits: null }]) {
      await installRuntime({ contextUsage: BREAKDOWN, capabilities });
      const session = await startLive();
      const { status, body } = await getContext(session.id);
      assert.equal(status, 200);
      assert.equal(body.limits_status, "failed");
      assert.equal(body.breakdown_status, "live");
      assert.deepEqual(body.breakdown, BREAKDOWN);
    }
  });

  test("a live run that does not answer leaves the counters and the limits", async () => {
    await installRuntime({ contextUsage: new Error("no answer"), capabilities: LIMITS });
    const session = await startLive();
    const { status, body } = await getContext(session.id);
    assert.equal(status, 200);
    assert.equal(body.breakdown_status, "failed");
    assert.equal(body.breakdown, null);
    assert.equal(body.limits_status, "ok");
  });

  test("a runner without the call answers unsupported", async () => {
    await installRuntime({ capabilities: LIMITS });
    const session = await startLive();
    const { body } = await getContext(session.id);
    assert.equal(body.breakdown_status, "unsupported");
  });

  test("a thread another device ran names that device and reads nothing here", async () => {
    const adapter = await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const session = await createSession(dbFixture.db, "U1", {
      node_id: dbFixture.nodeId,
      session_type: "interactive_task",
      runner: "fake",
      host_id: "other-host",
    });
    const { status, body } = await getContext(session.id);
    assert.equal(status, 200);
    assert.equal(body.breakdown_status, "elsewhere");
    assert.equal(body.limits_status, "elsewhere");
    assert.equal(body.host, "other-host");
    assert.equal(adapter.contextUsageCalls, 0);
  });

  test("?part= reads one half alone; the limits ask the runner for an answer under a minute old", async () => {
    const adapter = await installRuntime({ contextUsage: BREAKDOWN });
    const asked: Array<number | undefined> = [];
    adapter.capabilities = async (input) => {
      asked.push(input.maxAgeMs);
      return LIMITS;
    };
    const session = await startLive();
    const breakdown = await call(identity("U1"), "GET", `/sessions/${session.id}/context?part=breakdown`);
    const b = JSON.parse(breakdown.body) as SessionContextInfo;
    assert.equal(b.breakdown_status, "live");
    assert.equal(b.limits_status, "skipped");
    assert.deepEqual(asked, [], "no limits probe for the breakdown");
    const limits = await call(identity("U1"), "GET", `/sessions/${session.id}/context?part=limits`);
    const l = JSON.parse(limits.body) as SessionContextInfo;
    assert.equal(l.breakdown_status, "skipped");
    assert.equal(l.limits_status, "ok");
    assert.equal(adapter.contextUsageCalls, 1, "no breakdown read for the limits");
    assert.deepEqual(asked, [60_000]);
  });

  test("a thread whose last run was on another device is elsewhere, whoever created it", async () => {
    await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const store = new DbSessionStore(dbFixture.db);
    const session = await createSession(dbFixture.db, "U1", {
      node_id: dbFixture.nodeId,
      session_type: "interactive_task",
      runner: "fake",
      host_id: "test-host-1",
    });
    const run = await store.createRun({ session_id: session.id, runner: "fake", instance_id: null, host_id: "druhy-mac" });
    await store.patchRun(run.id, { ended_at: new Date().toISOString(), end_reason: "completed" });
    const { body } = await getContext(session.id);
    assert.equal(body.breakdown_status, "elsewhere");
    assert.equal(body.host, "druhy-mac");
  });

  test("another user's thread and an unknown id answer 404", async () => {
    await installRuntime({ contextUsage: BREAKDOWN, capabilities: LIMITS });
    const session = await startLive();
    const foreign = await call(identity("U2"), "GET", `/sessions/${session.id}/context`);
    assert.equal(foreign.statusCode, 404);
    const unknown = await call(identity("U1"), "GET", `/sessions/${ulid()}/context`);
    assert.equal(unknown.statusCode, 404);
  });
});

describe("contextBreakdown (the SDK's /context answer)", () => {
  const answer = (over: Partial<SDKControlGetContextUsageResponse>): SDKControlGetContextUsageResponse => ({
      categories: [],
      totalTokens: 0,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 0,
      gridRows: [],
      model: "claude-sonnet-5-5",
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      apiUsage: null,
      ...over,
    });

  test("keeps each row's name, tokens and kind; drops empty and nameless rows", () => {
    const out = contextBreakdown(
      answer({
        totalTokens: 15_000,
        categories: [
          { name: "System prompt", tokens: 3_000, color: "x", kind: "used" },
          { name: "MCP tools", tokens: 12_000, color: "x", kind: "used" },
          { name: "Custom agents", tokens: 0, color: "x", kind: "used" },
          { name: "", tokens: 5, color: "x", kind: "used" },
          { name: "Deferred tools", tokens: 900, color: "x", kind: "deferred", isDeferred: true },
          { name: "Free space", tokens: 150_000, color: "x", kind: "free" },
          { name: "Autocompact buffer", tokens: 33_000, color: "x", kind: "buffer" },
        ],
      }),
    );
    assert.deepEqual(out, {
      categories: [
        { name: "System prompt", tokens: 3_000, kind: "used" },
        { name: "MCP tools", tokens: 12_000, kind: "used" },
        { name: "Deferred tools", tokens: 900, kind: "deferred" },
        { name: "Free space", tokens: 150_000, kind: "free" },
        { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      ],
      total_tokens: 15_000,
      max_tokens: 200_000,
      model: "claude-sonnet-5-5",
    });
  });

  test("an unknown kind is read as used, a missing one by isDeferred; an odd shape never throws", () => {
    const out = contextBreakdown(
      answer({
        categories: [
          { name: "New thing", tokens: 10, color: "x", kind: "brand-new" as "used" },
          { name: "Old deferred", tokens: 20, color: "x", isDeferred: true } as never,
        ],
        maxTokens: 0,
        model: "",
      }),
    );
    assert.deepEqual(
      out.categories.map((c) => c.kind),
      ["used", "deferred"],
    );
    assert.equal(out.max_tokens, null);
    assert.equal(out.model, null);
    assert.deepEqual(contextBreakdown(null), { categories: [], total_tokens: 0, max_tokens: null, model: null });
    assert.deepEqual(contextBreakdown({ categories: "nope" } as never).categories, []);
  });
});
