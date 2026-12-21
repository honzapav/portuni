// Tests for the session/task routes agent-router.ts mounts in central/
// agent mode (runner batch, #323): the SAME session runtime as local mode,
// bound to CentralSessionStore instead of DbSessionStore. In the style of
// test/agent-router.test.ts (a real http server + createAgentRouter(fake)),
// with a fake CentralClient implementing just the session methods for
// real (backed by in-memory maps) and throwing on anything else, since
// these tests never touch file/sync routes.

import { authFetch, authHeaders, useTestBearer } from "./helpers/auth.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { ulid } from "ulid";
import { startHttpServer, type HttpServerHandle } from "../apps/server/http/server.js";
import { createAgentRouter } from "../apps/server/api/agent-router.js";
import { createAgentSessionRuntime } from "../apps/server/boot/session-runtime.js";
import { createAgentSessionsWsDeps, createSessionsWsServer } from "../apps/server/api/sessions-ws.js";
import WebSocket from "ws";
import { createClient } from "@libsql/client";
import { createLibsqlDbClient } from "../apps/server/infra/db-libsql.js";
import { setDbForTesting } from "../apps/server/infra/db.js";
import { CentralHttpError, type CentralClient } from "../apps/server/domain/sync/central/client.js";
import type { NodeSyncInfo, RegisterFileRecordResult } from "../apps/server/domain/sync/sync-remote-api.js";
import type { RemoteSweepResult } from "../apps/server/domain/sync/remote-sweep.js";
import type { DataSourceRow, SessionRow } from "../apps/server/shared/types.js";
import type {
  CreateDraftSessionInput,
  CreateRunInput,
  CreateRunnerSessionInput,
  PatchRunInput,
  PatchSessionInput,
  SessionRunRow,
} from "../apps/server/domain/runner/store.js";
import type { SessionEventRow } from "../apps/server/shared/api-types.js";
import type { OrientationSummary } from "../apps/server/domain/write-scope.js";
import type { SessionScopeRecord } from "../apps/server/shared/api-types.js";
import { registerAdapter, clearRegistryForTests } from "../apps/server/domain/runner/registry.js";
import { FakeRunnerAdapter, type FakeScriptStep } from "../apps/server/domain/runner/adapters/fake.js";
import type { RunnerMcpLoginResult } from "../apps/server/domain/runner/types.js";
import { resetGateCachesForTesting } from "../apps/server/http/middleware.js";
import { resetLocalDbForTests } from "../apps/server/domain/sync/local-db.js";
import { getMirrorPath, registerMirror } from "../apps/server/domain/sync/mirror-registry.js";
import { SOLO_USER } from "../apps/server/infra/schema.js";
import {
  loadDeviceIdentity,
  localHostId,
  resetDeviceIdentityForTests,
  resolveHostLabel,
  setMachineNameForTests,
} from "../apps/server/domain/runner/hosts.js";
import { hostDisplayName } from "../apps/web/src/lib/session-views.js";
import { claimHostRecordsCentral } from "../apps/server/boot/host-identity.js";
import { isAllowedSessionTransition } from "../apps/server/domain/sessions.js";
import { installTestContentDb } from "./helpers/content-db.js";
import { createInstance } from "../apps/server/domain/runner/instances.js";
import { claudeProjectSlug } from "../apps/server/domain/session-handoff.js";
import { TeardownAdapter } from "./helpers/teardown-adapter.js";
import { GatedAdapter } from "./helpers/gated-adapter.js";
import { createClaudeAdapter, type CreateClaudeAdapterDeps } from "../apps/server/domain/runner/adapters/claude.js";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { queryFrom } from "./helpers/sdk-fakes.js";
import type { SessionContentStore } from "../apps/server/domain/runner/store-content.js";

const NODE_ID = "N1";
const TURN_DONE_STEP: FakeScriptStep = { kind: "turn_ended", payload: { run_id: "fake" } };
const NODE_SYNC_INFO: NodeSyncInfo = {
  node: { id: NODE_ID, name: "Proj", type: "project", sync_key: "proj", org_sync_key: "workflow" },
  remote_name: null,
  files: [],
  deleted: [],
};

class FakeCentral implements CentralClient {
  sessions = new Map<string, SessionRow>();
  runs = new Map<string, SessionRunRow>();
  nodeVisible = new Set<string>([NODE_ID]);
  orientationValue: OrientationSummary | null = {
    node: { name: "Proj", type: "project", description: null, status: "active", goal: null, lifecycle_state: null },
    responsibilities: [],
    events: [],
    handoff: null,
  };

  async getSessionRecord(id: string): Promise<SessionRow | null> {
    return this.sessions.get(id) ?? null;
  }

  async listSessionRecords(opts: { states: readonly string[]; limit?: number }): Promise<SessionRow[]> {
    return [...this.sessions.values()].filter((s) => opts.states.includes(s.state)).slice(0, opts.limit);
  }

  async createSessionRecord(input: CreateRunnerSessionInput): Promise<SessionRow> {
    if (input.node_id && !this.nodeVisible.has(input.node_id)) {
      throw new CentralHttpError("node not found", 404);
    }
    const now = new Date().toISOString();
    const row: SessionRow = {
      id: ulid(),
      node_id: input.node_id,
      user_id: input.user_id,
      session_type: "interactive_task",
      cli: null,
      instance_id: input.instance_id,
      agent_session_id: null,
      terminal_id: null,
      brief: null,
      runner: input.runner,
      host_id: input.host_id,
      waiting_since: null,
      state: "running",
      handoff_path: null,
      handoff_hash: null,
      handoff_inline: null,
      name: "Task",
      name_is_custom: 0,
      context_used_tokens: null,
      context_max_tokens: null,
      created_at: now,
      last_active_at: now,
      closed_at: null,
    };
    this.sessions.set(row.id, row);
    return row;
  }

  async createDraftSessionRecord(input: CreateDraftSessionInput): Promise<SessionRow> {
    if (!this.nodeVisible.has(input.node_id)) {
      throw new CentralHttpError("node not found", 404);
    }
    const now = new Date().toISOString();
    const row: SessionRow = {
      id: ulid(),
      node_id: input.node_id,
      user_id: input.user_id,
      session_type: "interactive_task",
      cli: null,
      instance_id: input.instance_id ?? null,
      agent_session_id: null,
      terminal_id: null,
      brief: null,
      runner: input.runner ?? null,
      host_id: null,
      waiting_since: null,
      state: "draft",
      handoff_path: null,
      handoff_hash: null,
      handoff_inline: null,
      name: "New task",
      name_is_custom: 0,
      model: input.model ?? null,
      effort: input.effort ?? null,
      context_used_tokens: null,
      context_max_tokens: null,
      created_at: now,
      last_active_at: now,
      closed_at: null,
    };
    this.sessions.set(row.id, row);
    return row;
  }

  async patchSessionRecord(id: string, patch: PatchSessionInput): Promise<SessionRow> {
    const row = this.sessions.get(id);
    if (!row) throw new CentralHttpError("session not found", 404, "SESSION_NOT_FOUND");
    // The real record route refuses what the state machine refuses
    // (transitionSessionState); a fake that took any state would prove
    // nothing about a closed or archived thread.
    if (patch.state !== undefined && !isAllowedSessionTransition(row.state, patch.state)) {
      throw new CentralHttpError(`${row.state} -> ${patch.state} is not a valid transition`, 500);
    }
    const updated: SessionRow = {
      ...row,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.waiting_since !== undefined ? { waiting_since: patch.waiting_since } : {}),
      ...(patch.handoff_path !== undefined ? { handoff_path: patch.handoff_path } : {}),
      ...(patch.handoff_hash !== undefined ? { handoff_hash: patch.handoff_hash } : {}),
      // Draft promotion (#374) sends the runner and instance; the brief
      // itself is content and stays on the device (#456).
      ...(patch.runner !== undefined ? { runner: patch.runner } : {}),
      ...(patch.instance_id !== undefined ? { instance_id: patch.instance_id } : {}),
      ...(patch.name_is_custom !== undefined ? { name_is_custom: patch.name_is_custom ? 1 : 0 } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    };
    this.sessions.set(id, updated);
    return updated;
  }

  async createSessionRun(input: CreateRunInput): Promise<SessionRunRow> {
    const run: SessionRunRow = {
      id: ulid(),
      session_id: input.session_id,
      runner: input.runner,
      instance_id: input.instance_id,
      host_id: input.host_id,
      agent_session_id: input.agent_session_id ?? null,
      resumed_from_run_id: input.resumed_from_run_id ?? null,
      started_at: new Date().toISOString(),
      ended_at: null,
      end_reason: null,
      usage: null,
    };
    this.runs.set(run.id, run);
    return run;
  }

  async patchSessionRun(_sessionId: string, runId: string, patch: PatchRunInput): Promise<SessionRunRow> {
    const run = this.runs.get(runId);
    if (!run) throw new CentralHttpError("run not found", 404);
    const updated: SessionRunRow = {
      ...run,
      ...(patch.ended_at !== undefined ? { ended_at: patch.ended_at } : {}),
      ...(patch.end_reason !== undefined ? { end_reason: patch.end_reason } : {}),
      ...(patch.agent_session_id !== undefined ? { agent_session_id: patch.agent_session_id } : {}),
      ...(patch.usage !== undefined ? { usage: JSON.stringify(patch.usage) } : {}),
    };
    this.runs.set(runId, updated);
    return updated;
  }

  async listSessionRuns(sessionId: string): Promise<SessionRunRow[]> {
    return [...this.runs.values()].filter((r) => r.session_id === sessionId);
  }

  // #456: the central server must never receive a thread's content. These
  // two are gone from CentralClient; a fake that still answers them would
  // hide a sidecar that kept sending events, so they throw instead.
  async appendSessionEvents(): Promise<number[]> {
    throw new Error("the sidecar must not send session events to central (#456)");
  }

  async listSessionEvents(): Promise<SessionEventRow[]> {
    throw new Error("the sidecar must not read session events from central (#456)");
  }

  async orientation(): Promise<OrientationSummary | null> {
    return this.orientationValue;
  }

  // #578: what POST /hosts/claim does on the central server, for the one
  // user this sidecar authenticates as.
  async claimHost(input: { host_id: string; previous_host_ids: string[] }): Promise<{ sessions: number; runs: number }> {
    const previous = new Set(input.previous_host_ids.filter((id) => id !== input.host_id));
    let sessions = 0;
    let runs = 0;
    for (const row of this.sessions.values()) {
      if (row.user_id !== SOLO_USER || !row.host_id || !previous.has(row.host_id)) continue;
      this.sessions.set(row.id, { ...row, host_id: input.host_id });
      sessions += 1;
    }
    for (const run of this.runs.values()) {
      if (!run.host_id || !previous.has(run.host_id)) continue;
      if (this.sessions.get(run.session_id)?.user_id !== SOLO_USER) continue;
      this.runs.set(run.id, { ...run, host_id: input.host_id });
      runs += 1;
    }
    return { sessions, runs };
  }

  // #427: the session scope the suspend fallback reads instead of writing
  // an empty-scope summary -- a graph-db table the sidecar does not have.
  scopeRecord: Omit<SessionScopeRecord, "session_id"> = {
    node_name: "Proj",
    write_set: [NODE_ID],
    read_set: [NODE_ID, "N2"],
  };
  scopeReads: string[] = [];
  async sessionScopeRecord(sessionId: string): Promise<SessionScopeRecord> {
    this.scopeReads.push(sessionId);
    return { session_id: sessionId, ...this.scopeRecord };
  }

  // syncInfo/dataSources are real (not stubs): provisionRunCentral's mirror
  // creation calls syncInfo to resolve the node's type/sync_key before it
  // can pick a local path, and dataSources (best-effort, already caught by
  // the caller) for the mirror's scope config.
  async syncInfo(nodeId: string): Promise<NodeSyncInfo> {
    if (!this.nodeVisible.has(nodeId)) throw new CentralHttpError("node not found", 404);
    return NODE_SYNC_INFO;
  }
  async dataSources(): Promise<DataSourceRow[]> {
    return [];
  }

  // --- unused by these tests ---
  async syncInfoBatch(): Promise<NodeSyncInfo[]> {
    throw new Error("not used in this test");
  }
  // #427: record-only registration -- the suspend fallback registers the
  // handoff it just wrote, the same way the watcher registers any new file
  // it finds in a mirror.
  registered: Array<{ nodeId: string; relPath: string }> = [];
  async registerFile(nodeId: string, relPath: string): Promise<RegisterFileRecordResult> {
    this.registered.push({ nodeId, relPath });
    return { id: ulid(), filename: relPath.split("/").pop() ?? relPath, remote_name: null, remote_path: relPath };
  }
  async registerFiles(): Promise<RegisterFileRecordResult[]> {
    throw new Error("not used in this test");
  }
  async createFile(): ReturnType<CentralClient["createFile"]> {
    throw new Error("not used in this test");
  }
  async getFileRaw(): ReturnType<CentralClient["getFileRaw"]> {
    throw new Error("not used in this test");
  }
  async downloadFile(): ReturnType<CentralClient["downloadFile"]> {
    throw new Error("not used in this test");
  }
  async putFileRaw(): ReturnType<CentralClient["putFileRaw"]> {
    throw new Error("not used in this test");
  }
  async renameFile(): Promise<Record<string, unknown>> {
    throw new Error("not used in this test");
  }
  async moveFileRecord(): Promise<Record<string, unknown>> {
    throw new Error("not used in this test");
  }
  async deleteFileRecord(): Promise<Record<string, unknown>> {
    throw new Error("not used in this test");
  }
  async remoteSweep(): Promise<RemoteSweepResult> {
    throw new Error("not used in this test");
  }
  async nodeExists(nodeId: string): Promise<boolean> {
    return this.nodeVisible.has(nodeId);
  }
  // #407: the node's organization, as central would answer it -- the
  // runtime's org-default resolution in this mode goes through here.
  nodeOrgs = new Map<string, string>();
  async nodeOrganizationId(nodeId: string): Promise<string | null> {
    return this.nodeOrgs.get(nodeId) ?? null;
  }
  invalidateSyncInfo(): void {
    // No cache in this fake.
  }
}

let handle: HttpServerHandle;
let base: string;
let fake: FakeCentral;
// #456: the transcript is this device's, in content.db -- reinstalled per
// test so one thread's events never leak into the next one's assertions.
let content: SessionContentStore;

function stubScript(script: readonly FakeScriptStep[] = []): FakeRunnerAdapter {
  clearRegistryForTests();
  const adapter = new FakeRunnerAdapter({ script });
  registerAdapter(adapter);
  return adapter;
}

let workspace: string;
let emptyDb: ReturnType<typeof createLibsqlDbClient>;

describe("agent-router: sessions/tasks", () => {
  before(async () => {
    // The token the desktop gives every sidecar: the front door requires
    // it (#521) and a run's provisioning hands it to the runner as its MCP
    // bearer (#507).
    useTestBearer();
    // provisionRunCentral creates a real mirror directory on disk (same as
    // local mode's own provisionRun) -- a task can't start without one.
    workspace = await mkdtemp(join(tmpdir(), "portuni-agent-sessions-"));
    process.env.PORTUNI_WORKSPACE_ROOT = workspace;
    resetLocalDbForTests();

    fake = new FakeCentral();
    // The agent sidecar has no graph db: make getDb() answer an EMPTY
    // in-memory client for the duration, so anything in the agent's socket
    // or routes that reaches for the local db (audit_log, say) fails here
    // the way it would in the real sidecar, instead of hitting whatever
    // portuni.db happens to sit in cwd.
    emptyDb = createLibsqlDbClient(createClient({ url: ":memory:" }));
    setDbForTesting(emptyDb);
    // Exactly desktop.ts's agent-mode wiring: one runtime shared by the
    // REST routes and the live channel.
    const sessionRuntime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });
    handle = startHttpServer({
      port: 0,
      host: "127.0.0.1",
      registerSigint: false,
      router: createAgentRouter(fake, { sessionRuntime }),
      mcpTransport: undefined,
      mountMcp: false,
      sessionsWs: createSessionsWsServer(createAgentSessionsWsDeps(fake, sessionRuntime)),
    });
    if (!handle.server.listening) {
      await new Promise<void>((r) => handle.server.once("listening", r));
    }
    const addr = handle.server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
    process.env.PORT = String(addr.port);
    resetGateCachesForTesting();
  });

  after(async () => {
    await handle.shutdown();
    resetGateCachesForTesting();
    clearRegistryForTests();
    resetLocalDbForTests();
    setDbForTesting(null);
    // Runs a test left live end after the suite, and their suspend writes
    // content: a fresh in-memory db takes it, where clearing the singleton
    // would open a content.db in the repo root.
    await installTestContentDb();
    delete process.env.PORTUNI_WORKSPACE_ROOT;
    await rm(workspace, { recursive: true, force: true });
  });

  beforeEach(async () => {
    fake.sessions.clear();
    fake.runs.clear();
    content = (await installTestContentDb()).content;
    stubScript([]);
  });

  it("POST /sessions records the session and its run on central, the events on this device", async () => {
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "Fix the bug", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { session: SessionRow; run: SessionRunRow };
    assert.equal(body.session.node_id, NODE_ID);
    // #456: the brief is content -- central's record carries none of it,
    // this device's content.db does.
    assert.equal(body.session.brief, null);
    assert.equal((await content.getContent(body.session.id))?.brief, "Fix the bug");

    assert.equal(fake.sessions.size, 1);
    assert.equal(fake.runs.size, 1);
    const run = [...fake.runs.values()][0];
    assert.equal(run.session_id, body.session.id);

    const events = await content.listEvents(body.session.id);
    assert.deepEqual(
      events.map((e) => [e.seq, e.kind]),
      [
        [1, "run_started"],
        [2, "user_message"],
        [3, "run_ended"],
        // #378: nobody closed this run explicitly, so it falls through to
        // the suspend path -- the transition the suspend made (#494), and
        // no handoff event: only Předat writes a summary (#497).
        [4, "state_changed"],
      ],
    );
  });

  // #374 shipped with central/agent-mode drafts unimplemented (a 501), but
  // the UI creates a draft for EVERY new thread -- so in central mode no
  // task could be started at all until the record half learned this shape.
  it("POST /sessions with no brief creates a draft on central, no run", async () => {
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { session: SessionRow; run: SessionRunRow | null };
    assert.equal(body.run, null);
    assert.equal(body.session.state, "draft");
    assert.equal(body.session.node_id, NODE_ID);
    assert.equal(body.session.brief, null);
    // v2 rule 5: the device resolved its default runner before the record
    // went to central.
    assert.equal(body.session.runner, "fake");
    assert.equal(body.session.instance_id, null);
    assert.equal(fake.sessions.size, 1);
    assert.equal(fake.runs.size, 0);
  });

  it("a draft's model/effort reach central, and its first message promotes it to running", async () => {
    const created = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, model: "sonnet", effort: "medium" }),
    });
    assert.equal(created.status, 201);
    const { session } = (await created.json()) as { session: SessionRow };
    assert.equal(session.model, "sonnet");
    assert.equal(session.effort, "medium");

    const sent = await authFetch(`${base}/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Udělej to" }),
    });
    assert.equal(sent.status, 202);
    // The scripted fake adapter can finish before this assertion runs, and
    // #378 suspends a session on any run end -- what matters here is that
    // the draft was promoted and got a run, not which side of the finish
    // line it is on.
    const promoted = fake.sessions.get(session.id);
    assert.notEqual(promoted?.state, "draft");
    assert.equal(promoted?.runner, "fake");
    assert.equal(fake.runs.size, 1);
  });

  // #489: the same redelivery, in the primary runtime -- a team
  // workspace's sync agent, whose record store is CentralSessionStore over
  // the fake central server. Driven through the runtime rather than over
  // HTTP: the teardown window only exists while the adapter holds it open.
  it("a message a run that is ending refuses starts the next run (#489)", async () => {
    clearRegistryForTests();
    const adapter = new TeardownAdapter();
    registerAdapter(adapter);
    const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

    const { session } = await runtime.startTask({
      userId: SOLO_USER,
      nodeId: NODE_ID,
      brief: "x",
      runner: "fake",
    });
    const first = adapter.last;
    first.emit({ kind: "error", payload: { class: "provider", message: "You've hit your monthly spend limit" } });
    first.beginTeardown();

    const send = runtime.sendMessage(session.id, "tak co teď?");
    await first.refused;
    first.endRun("limit");
    await send;

    // The message reached the agent as the next run's first message, and
    // the record central holds is a second run on a running thread.
    assert.equal(adapter.runs.length, 2);
    assert.equal(adapter.runs[1].start.brief, "tak co teď?");
    assert.equal(fake.runs.size, 2);
    assert.equal(fake.sessions.get(session.id)?.state, "running");
    const texts = (await content.listEvents(session.id))
      .filter((e) => e.kind === "user_message")
      .map((e) => JSON.parse(e.payload).text as string);
    assert.deepEqual(texts, ["x", "tak co teď?"]);
  });

  // #494: a run that ends on its own is suspended by the runtime, and the
  // live channel (api/sessions-ws.ts) learns it from a published
  // state_changed -- in the primary runtime, a team workspace's sync agent
  // whose record store is CentralSessionStore over the fake central server.
  it("a run that ends on its own publishes running -> suspended after the record is suspended (#494)", async () => {
    clearRegistryForTests();
    const adapter = new TeardownAdapter();
    registerAdapter(adapter);
    const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

    const { session } = await runtime.startTask({
      userId: SOLO_USER,
      nodeId: NODE_ID,
      brief: "první",
      runner: "fake",
    });
    const suspendedSeen = new Promise<string | undefined>((resolve) => {
      runtime.subscribe(session.id, (_id, event) => {
        if ("kind" in event && event.kind === "state_changed" && event.payload.to === "suspended") {
          // What sessions-ws.ts reads the moment it sees the event.
          resolve(fake.sessions.get(session.id)?.state);
        }
      });
    });
    adapter.last.endRun("completed");
    assert.equal(await suspendedSeen, "suspended");
    clearRegistryForTests();
  });

  // #490: the same count of unanswered messages, in the primary runtime --
  // a team workspace's sync agent, whose record store is CentralSessionStore
  // over the fake central server. The runtime is shared domain code, so
  // what the count protects (the idle sweep) must hold here too.
  it("the idle sweep leaves a run whose second message is still unanswered (#490)", async () => {
    clearRegistryForTests();
    const adapter = new TeardownAdapter();
    registerAdapter(adapter);
    const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

    const { session } = await runtime.startTask({
      userId: SOLO_USER,
      nodeId: NODE_ID,
      brief: "první",
      runner: "fake",
    });
    const run = adapter.last;
    await runtime.sendMessage(session.id, "druhá");

    run.emit({ kind: "turn_ended", payload: { run_id: run.start.runId } });
    // interrupt() is a no-op on this adapter and drains the event queue.
    await runtime.interrupt(session.id);
    await runtime.checkIdleRunsOnce(0, Date.now() + 61_000);
    assert.equal(fake.sessions.get(session.id)?.state, "running");

    run.emit({ kind: "turn_ended", payload: { run_id: run.start.runId } });
    await runtime.interrupt(session.id);
    await runtime.checkIdleRunsOnce(0, Date.now() + 61_000);
    assert.equal(fake.sessions.get(session.id)?.state, "suspended");
    clearRegistryForTests();
  });

  // #508: the resume under a profile, in the primary runtime -- a team
  // workspace's sync agent, whose record store is CentralSessionStore over
  // the fake central server. Central never learns the CLI here (its record
  // keeps cli null), the instance and its env are this device's
  // runners.json, and the transcript is only in the instance's
  // CLAUDE_CONFIG_DIR.
  it("writing into a suspended thread resumes the conversation from the instance's CLAUDE_CONFIG_DIR (#508)", async () => {
    clearRegistryForTests();
    const dir = await mkdtemp(join(tmpdir(), "portuni-agent-profile-"));
    const previousDataDir = process.env.PORTUNI_DATA_DIR;
    process.env.PORTUNI_DATA_DIR = join(dir, "data");
    try {
      const configDir = join(dir, "claude-tempo");
      const instance = await createInstance({ name: "Tempo", runner: "claude", env: { CLAUDE_CONFIG_DIR: configDir } });
      const inner = new FakeRunnerAdapter({ script: [TURN_DONE_STEP, { wait: "message" }], agentSessionId: "conv-tempo" });
      registerAdapter({
        id: "claude",
        detect: () => inner.detect(),
        start: (run, sink) => inner.start(run, sink),
        models: () => inner.models(),
      });
      const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

      const { session } = await runtime.startTask({
        userId: SOLO_USER,
        nodeId: NODE_ID,
        brief: "zadání",
        runner: "claude",
        instanceId: instance.id,
      });
      const cwd = inner.getLastRunStart()!.cwd;
      await mkdir(join(configDir, "projects", claudeProjectSlug(cwd)), { recursive: true });
      await writeFile(join(configDir, "projects", claudeProjectSlug(cwd), "conv-tempo.jsonl"), "{}\n", "utf8");
      await runtime.checkIdleRunsOnce(0, Date.now() + 1);
      assert.equal(fake.sessions.get(session.id)?.state, "suspended");
      assert.equal(fake.sessions.get(session.id)?.cli, null);

      await runtime.sendMessage(session.id, "pokračuj");

      assert.deepEqual(inner.getLastRunStart()?.resume, { agentSessionId: "conv-tempo" });
      const runs = [...fake.runs.values()].filter((r) => r.session_id === session.id);
      assert.equal(runs.length, 2);
      assert.equal(fake.sessions.get(session.id)?.state, "running");
      await runtime.closeSession(session.id);
    } finally {
      clearRegistryForTests();
      if (previousDataDir === undefined) delete process.env.PORTUNI_DATA_DIR;
      else process.env.PORTUNI_DATA_DIR = previousDataDir;
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #498, the primary runtime: a team workspace's sync agent reopens a
  // closed thread by writing into it -- the record on central goes back to
  // running (and so into the running list), the conversation continues.
  it("writing into a closed thread reopens it on central and resumes the conversation (#498)", async () => {
    clearRegistryForTests();
    const dir = await mkdtemp(join(tmpdir(), "portuni-agent-closed-"));
    const previousDataDir = process.env.PORTUNI_DATA_DIR;
    process.env.PORTUNI_DATA_DIR = join(dir, "data");
    try {
      const configDir = join(dir, "claude-tempo");
      const instance = await createInstance({ name: "Tempo", runner: "claude", env: { CLAUDE_CONFIG_DIR: configDir } });
      const inner = new FakeRunnerAdapter({ script: [TURN_DONE_STEP, { wait: "message" }], agentSessionId: "conv-closed" });
      registerAdapter({
        id: "claude",
        detect: () => inner.detect(),
        start: (run, sink) => inner.start(run, sink),
        models: () => inner.models(),
      });
      const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

      const { session } = await runtime.startTask({
        userId: SOLO_USER,
        nodeId: NODE_ID,
        brief: "zadání",
        runner: "claude",
        instanceId: instance.id,
      });
      const cwd = inner.getLastRunStart()!.cwd;
      await mkdir(join(configDir, "projects", claudeProjectSlug(cwd)), { recursive: true });
      await writeFile(join(configDir, "projects", claudeProjectSlug(cwd), "conv-closed.jsonl"), "{}\n", "utf8");
      await runtime.closeSession(session.id);
      assert.equal(fake.sessions.get(session.id)?.state, "closed");

      await runtime.sendMessage(session.id, "ještě tohle");

      assert.deepEqual(inner.getLastRunStart()?.resume, { agentSessionId: "conv-closed" });
      assert.equal([...fake.runs.values()].filter((r) => r.session_id === session.id).length, 2);
      assert.equal(fake.sessions.get(session.id)?.state, "running");
      const listed = await fake.listSessionRecords({ states: ["running"] });
      assert.ok(listed.some((s) => s.id === session.id));
      await runtime.closeSession(session.id);
    } finally {
      clearRegistryForTests();
      if (previousDataDir === undefined) delete process.env.PORTUNI_DATA_DIR;
      else process.env.PORTUNI_DATA_DIR = previousDataDir;
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #488: the same lifecycle lock, in the primary runtime -- a team
  // workspace's sync agent, whose record store is CentralSessionStore over
  // the fake central server. Driven through the runtime rather than over
  // HTTP, so the second message is provably in flight while the start is:
  // two fetches give no signal for when the second one reached sendMessage.
  it("a second message sent while a draft's first run is starting reaches that run (#488)", async () => {
    clearRegistryForTests();
    const gated = new GatedAdapter(new FakeRunnerAdapter({ script: [{ wait: "message" }] }));
    registerAdapter(gated);
    const runtime = createAgentSessionRuntime(fake, { suspendPollIntervalMs: 10, suspendTimeoutMs: 100 });

    const draft = await runtime.createDraft({ userId: SOLO_USER, nodeId: NODE_ID });
    const first = runtime.sendMessage(draft.id, "one");
    const second = runtime.sendMessage(draft.id, "two");
    await gated.entered;
    gated.open();
    await first;
    // Not "has no live run": the second message waited for the start.
    await second;

    // One process, one run on the record central holds.
    assert.equal(gated.startCount, 1);
    assert.equal(fake.runs.size, 1);
    assert.equal(fake.sessions.get(draft.id)?.state, "running");
    const events = await content.listEvents(draft.id);
    assert.deepEqual(
      events.filter((e) => e.kind === "user_message").map((e) => JSON.parse(e.payload).text),
      ["one", "two"],
    );
    await runtime.closeSession(draft.id);
    clearRegistryForTests();
  });

  it("a run ending on a provider limit suspends the thread on central too (#411)", async () => {
    // What the Claude adapter reports when the CLI answers with a spend
    // limit: one provider error, then the run ends with reason "limit".
    stubScript([
      { kind: "error", payload: { class: "provider", message: "You've hit your monthly spend limit" } },
      { end: "limit" },
    ]);
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const { session } = (await res.json()) as { session: SessionRow };

    // #458: the one server-side suspend, agent-mode seams -- the state
    // patch goes to central over REST; #497: no summary with it.
    const stored = fake.sessions.get(session.id);
    assert.equal(stored?.state, "suspended");
    assert.equal(stored?.handoff_path ?? null, null, "a suspend records no handoff on central");

    const run = [...fake.runs.values()][0];
    assert.equal(run.end_reason, "limit");

    const events = await content.listEvents(session.id);
    const error = events.find((e) => e.kind === "error");
    assert.ok(error, "the provider message must be in the transcript");
    const payload = JSON.parse(error.payload) as { class: string; message: string };
    assert.equal(payload.class, "provider");
    assert.match(payload.message, /spend limit/);
    assert.equal(events.some((e) => e.kind === "handoff"), false, "no handoff event (#497)");
  });

  // #497: a suspend the runtime does on its own (here the run ending by
  // itself) writes no file, so nothing is registered on central and no
  // scope is read for a summary.
  it("a suspend registers no handoff on central and reads no scope for a summary (#497)", async () => {
    stubScript([{ end: "completed" }]);
    fake.registered = [];
    fake.scopeReads = [];
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const { session } = (await res.json()) as { session: SessionRow };

    const stored = fake.sessions.get(session.id);
    assert.equal(stored?.state, "suspended");
    assert.equal(stored?.handoff_path ?? null, null);
    assert.equal(stored?.handoff_hash ?? null, null);
    assert.deepEqual(fake.registered, [], "nothing registered on central");
    assert.deepEqual(fake.scopeReads, [], "no summary, so no scope read");
    const mirrorRoot = await getMirrorPath(stored.user_id, NODE_ID);
    assert.ok(mirrorRoot, "the task's mirror exists on this device");
    await assert.rejects(() => readFile(join(mirrorRoot, `wip/sessions/${session.id}-handoff.md`), "utf8"));
  });

  // #427: Předat in a sync agent writes the SAME summary the
  // personal-workspace path writes -- scope sections filled from central --
  // and registers the file record-only so it shows under Files at once
  // instead of waiting for the next sync run's untracked discovery.
  it("Předat fills the write/read set from central and registers the handoff (#497)", async () => {
    stubScript([{ wait: "message" }]);
    fake.registered = [];
    fake.scopeReads = [];
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const { session } = (await res.json()) as { session: SessionRow };
    const handedOver = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
    assert.equal(handedOver.status, 200);

    const stored = fake.sessions.get(session.id);
    assert.equal(stored?.state, "suspended");
    assert.ok(stored?.handoff_path, "Předat records the handoff on central");
    assert.deepEqual(fake.scopeReads, [session.id], "the summary reads the session's scope from central");

    const mirrorRoot = await getMirrorPath(stored.user_id, NODE_ID);
    assert.ok(mirrorRoot, "the task's mirror must exist on this device");
    const content = await readFile(join(mirrorRoot, stored.handoff_path), "utf8");
    assert.match(content, /## Write scope\n- N1/);
    assert.match(content, /## Read scope\n- N1\n- N2/);
    assert.doesNotMatch(content, /## Write scope\n\(none\)/);
    assert.match(content, /Node: Proj/);

    assert.deepEqual(
      fake.registered,
      [{ nodeId: NODE_ID, relPath: `wip/sessions/${session.id}-handoff.md` }],
      "the handoff must be registered as a tracked file of the node right away",
    );
  });

  // A central that refuses the scope read must not cost Předat its file:
  // the summary is still written, only without its scope sections.
  it("a failing scope read still hands the thread over with a file", async () => {
    stubScript([{ wait: "message" }]);
    const realScope = fake.sessionScopeRecord.bind(fake);
    fake.sessionScopeRecord = async () => {
      throw new CentralHttpError("scope unavailable", 500);
    };
    try {
      const res = await authFetch(`${base}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
      });
      const { session } = (await res.json()) as { session: SessionRow };
      const handedOver = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
      assert.equal(handedOver.status, 200);
      const stored = fake.sessions.get(session.id);
      assert.equal(stored?.state, "suspended");
      assert.ok(stored?.handoff_path);
    } finally {
      fake.sessionScopeRecord = realScope;
    }
  });

  it("POST /sessions 404s for a draft on a node central does not know about", async () => {
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: "unknown-node" }),
    });
    assert.equal(res.status, 404);
    assert.equal(fake.sessions.size, 0);
  });

  it("POST /sessions 400s for an unknown runner without ever touching central", async () => {
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "nonexistent" }),
    });
    assert.equal(res.status, 400);
    assert.equal(fake.sessions.size, 0);
  });

  it("POST /sessions 404s for a node central does not know about", async () => {
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: "unknown-node", brief: "x", runner: "fake" }),
    });
    assert.equal(res.status, 404);
  });

  it("continue closes the old session and starts a new, running one on central (#378)", async () => {
    stubScript([{ wait: "message" }]);
    fake.registered = [];
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const continueRes = await authFetch(`${base}/sessions/${session.id}/continue`, { method: "POST" });
    assert.equal(continueRes.status, 200);
    const { session: continued } = (await continueRes.json()) as { session: SessionRow };
    assert.notEqual(continued.id, session.id);

    assert.equal(fake.sessions.get(session.id)?.state, "closed");
    assert.equal(fake.sessions.get(continued.id)?.state, "running");
    assert.equal(fake.runs.size, 2, "continue must create a second run record on central");

    // #497: Pokračovat v nové session writes the old thread's handoff file
    // here, records it on central and registers it there.
    const relPath = `wip/sessions/${session.id}-handoff.md`;
    assert.equal(fake.sessions.get(session.id)?.handoff_path, relPath);
    assert.deepEqual(fake.registered, [{ nodeId: NODE_ID, relPath }]);
    const mirrorRoot = await getMirrorPath(fake.sessions.get(session.id)!.user_id, NODE_ID);
    assert.match(await readFile(join(mirrorRoot!, relPath), "utf8"), /server-handoff reason=continue/);
    await authFetch(`${base}/sessions/${continued.id}/close`, { method: "POST" });
  });

  // Pokračovat v nové session on a closed thread: the central record keeps
  // its state, only its handoff_path changes, and the new thread and its
  // run land on central. The personal-workspace half is in
  // test/runner-runtime-handoff.test.ts.
  it("continue on a closed thread leaves the central record closed and starts a new, running one", async () => {
    stubScript([{ wait: "message" }]);
    fake.registered = [];
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    const closed = fake.sessions.get(session.id)!;
    assert.equal(closed.state, "closed");
    const runsBefore = fake.runs.size;

    const continueRes = await authFetch(`${base}/sessions/${session.id}/continue`, { method: "POST" });
    assert.equal(continueRes.status, 200);
    const { session: continued } = (await continueRes.json()) as { session: SessionRow };
    assert.notEqual(continued.id, session.id);

    const relPath = `wip/sessions/${session.id}-handoff.md`;
    const old = fake.sessions.get(session.id)!;
    assert.equal(old.state, "closed");
    assert.equal(old.closed_at, closed.closed_at);
    assert.equal(old.handoff_path, relPath);
    assert.deepEqual(fake.registered, [{ nodeId: NODE_ID, relPath }]);
    assert.equal(fake.sessions.get(continued.id)?.state, "running");
    assert.equal(fake.runs.size, runsBefore + 1);
    await authFetch(`${base}/sessions/${continued.id}/close`, { method: "POST" });
  });

  // An archived record has no transition to closed; the fake central
  // refuses what the state machine refuses (isAllowedSessionTransition),
  // so this proves the runtime never asks central for one.
  it("continue on an archived thread leaves the central record archived and starts a new, running one", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    fake.sessions.set(session.id, { ...fake.sessions.get(session.id)!, state: "archived" });

    const continueRes = await authFetch(`${base}/sessions/${session.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expect_state: "archived" }),
    });
    assert.equal(continueRes.status, 200);
    const { session: continued } = (await continueRes.json()) as { session: SessionRow };
    assert.equal(fake.sessions.get(session.id)?.state, "archived");
    assert.equal(fake.sessions.get(session.id)?.handoff_path, `wip/sessions/${session.id}-handoff.md`);
    assert.equal(fake.sessions.get(continued.id)?.state, "running");
    await authFetch(`${base}/sessions/${continued.id}/close`, { method: "POST" });
  });

  // The transcript is on the device that ran the thread: a closed thread
  // whose latest run is another device's is refused with 409 before any
  // record is created, even when this device still holds older events.
  it("continue on a closed thread whose last run was elsewhere is refused with SESSION_TRANSCRIPT_ELSEWHERE", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    for (const run of fake.runs.values()) {
      if (run.session_id === session.id) fake.runs.set(run.id, { ...run, host_id: "druhy-mac" });
    }
    const sessionsBefore = fake.sessions.size;
    const runsBefore = fake.runs.size;

    const res = await authFetch(`${base}/sessions/${session.id}/continue`, { method: "POST" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; code: string; params?: { host?: string } };
    assert.equal(body.code, "SESSION_TRANSCRIPT_ELSEWHERE");
    assert.equal(body.params?.host, "druhy-mac");
    assert.equal(fake.sessions.size, sessionsBefore);
    assert.equal(fake.runs.size, runsBefore);
    assert.equal(fake.sessions.get(session.id)?.state, "closed");
    assert.equal(fake.sessions.get(session.id)?.handoff_path, null);
  });

  // The four device-local session/runner routes is_device_local_path sends
  // here that had no behaviour test of their own (the route parity test
  // only proves they are handled at all).
  it("POST /sessions/:id/interrupt cancels the current turn and leaves the session running", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.equal(fake.sessions.get(session.id)?.state, "running");

    const res = await authFetch(`${base}/sessions/${session.id}/interrupt`, { method: "POST" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { session: SessionRow };
    assert.equal(body.session.id, session.id);
    assert.equal(fake.sessions.get(session.id)?.state, "running");

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  // #459 "Předat": the device ends the run, writes the summary into its own
  // mirror and registers it; the central server only learns the record
  // patch (suspended + handoff_path). The team-workspace half of the same
  // operation test/runner-runtime-handoff.test.ts covers for a personal workspace.
  it("POST /sessions/:id/handoff drains the run, writes the handoff file here and suspends the record on central", async () => {
    stubScript([{ wait: "message" }]);
    fake.registered = [];
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.equal(fake.sessions.get(session.id)?.state, "running");

    const res = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { session: SessionRow; handoff_path: string };
    assert.equal(body.handoff_path, `wip/sessions/${session.id}-handoff.md`);

    const stored = fake.sessions.get(session.id);
    assert.equal(stored?.state, "suspended");
    assert.equal(stored?.handoff_path, body.handoff_path);
    // Content stays here: the summary is a file in this device's mirror and
    // the transcript is in this device's content.db, never on central.
    assert.equal(stored?.handoff_inline ?? null, null);

    const mirrorRoot = await getMirrorPath(stored.user_id, NODE_ID);
    const onDisk = await readFile(join(mirrorRoot!, body.handoff_path), "utf8");
    assert.match(onDisk, /portuni:server-handoff reason=handoff/);
    assert.deepEqual(fake.registered, [{ nodeId: NODE_ID, relPath: body.handoff_path }]);

    // A second Předat is a no-op that answers the same path.
    const again = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { handoff_path: string }).handoff_path, body.handoff_path);
  });

  // #578: a thread this device ran before the machine was renamed carries
  // the old hostname slug; the boot claim on central makes it this device's
  // again, and Předat and Pokračovat v nové session go through.
  it("after the boot claim, Předat and continue work on a thread recorded under the old host id", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    // The machine is renamed: every record of this thread names the old id.
    fake.sessions.set(session.id, { ...fake.sessions.get(session.id)!, host_id: "stary-mac" });
    for (const run of fake.runs.values()) {
      if (run.session_id === session.id) fake.runs.set(run.id, { ...run, host_id: "stary-mac" });
    }
    const refused = await authFetch(`${base}/sessions/${session.id}/continue`, { method: "POST" });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, "SESSION_TRANSCRIPT_ELSEWHERE");

    await claimHostRecordsCentral(fake, { host_id: localHostId(), previous_host_ids: ["stary-mac"] });
    assert.equal(fake.sessions.get(session.id)?.host_id, localHostId());
    assert.ok([...fake.runs.values()].filter((r) => r.session_id === session.id).every((r) => r.host_id === localHostId()));

    fake.sessions.set(session.id, { ...fake.sessions.get(session.id)!, state: "suspended" });
    const handedOver = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
    assert.equal(handedOver.status, 200);
    fake.sessions.set(session.id, { ...fake.sessions.get(session.id)!, state: "closed" });
    const continued = await authFetch(`${base}/sessions/${session.id}/continue`, { method: "POST" });
    assert.equal(continued.status, 200);
    const { session: next } = (await continued.json()) as { session: SessionRow };
    assert.equal(fake.sessions.get(next.id)?.state, "running");
    await authFetch(`${base}/sessions/${next.id}/close`, { method: "POST" });
  });

  // #578: the central server never loads this device's identity, so the
  // summary it builds for a thread run here carries the device's ULID and no
  // label. The sync agent answers GET /hosts/local with its id and the
  // hostname, and the web names its own threads from that.
  it("GET /hosts/local names this device, so a thread it ran shows the hostname in a team workspace", async () => {
    const savedHostId = process.env.PORTUNI_HOST_ID;
    const savedLabel = process.env.PORTUNI_HOST_LABEL;
    delete process.env.PORTUNI_HOST_ID;
    delete process.env.PORTUNI_HOST_LABEL;
    const dataDir = await mkdtemp(join(tmpdir(), "portuni-agent-host-"));
    try {
      setMachineNameForTests(() => "Case-Mac.local");
      const identity = loadDeviceIdentity(dataDir);
      assert.ok(identity);

      stubScript([{ wait: "message" }]);
      const start = await authFetch(`${base}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
      });
      const { session } = (await start.json()) as { session: SessionRow };
      assert.equal(fake.sessions.get(session.id)?.host_id, identity.host_id);

      const local = await authFetch(`${base}/hosts/local`);
      assert.equal(local.status, 200);
      const host = (await local.json()) as { host_id: string; host_label: string | null };
      assert.deepEqual(host, { host_id: identity.host_id, host_label: "Case-Mac" });

      // What the central server answers for this thread: it loaded no
      // identity, so it cannot name the device.
      resetDeviceIdentityForTests();
      const centralSummary = { host_id: identity.host_id, host_label: resolveHostLabel(identity.host_id) };
      assert.equal(centralSummary.host_label, null);
      assert.equal(hostDisplayName(centralSummary, host), "Case-Mac");
      // A teammate's device still shows as its id.
      assert.equal(hostDisplayName({ host_id: "01TEAMMATE", host_label: null }, host), "01TEAMMATE");

      await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    } finally {
      setMachineNameForTests(null);
      resetDeviceIdentityForTests();
      if (savedHostId === undefined) delete process.env.PORTUNI_HOST_ID;
      else process.env.PORTUNI_HOST_ID = savedHostId;
      if (savedLabel === undefined) delete process.env.PORTUNI_HOST_LABEL;
      else process.env.PORTUNI_HOST_LABEL = savedLabel;
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("POST /sessions/:id/handoff 409s on a draft", async () => {
    const created = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID }),
    });
    const { session } = (await created.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, "HANDOFF_NOT_ALLOWED");
    assert.match(body.error, /only a running or suspended thread/);
    assert.deepEqual((body as { params?: unknown }).params, { state: "draft" });
    assert.equal(fake.sessions.get(session.id)?.state, "draft");
  });

  // #459: a run live on another device can only be handed over there. The
  // sync agent refuses before touching anything, and the record on central
  // stays exactly as it was.
  it("POST /sessions/:id/handoff 409s when the run is live on another device, and changes nothing", async () => {
    if (!(await getMirrorPath(SOLO_USER, NODE_ID))) {
      const mirror = join(workspace, "mirror-elsewhere");
      await mkdir(mirror, { recursive: true });
      await registerMirror(SOLO_USER, NODE_ID, mirror);
    }
    const created = await fake.createSessionRecord({
      node_id: NODE_ID,
      user_id: SOLO_USER,
      runner: "fake",
      instance_id: null,
      host_id: "druhy-mac",
    });
    const run = await fake.createSessionRun({
      session_id: created.id,
      runner: "fake",
      instance_id: null,
      host_id: "druhy-mac",
    });

    const res = await authFetch(`${base}/sessions/${created.id}/handoff`, { method: "POST" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, "HANDOFF_RUN_ELSEWHERE");
    assert.match(body.error, /druhy-mac/);
    assert.deepEqual((body as { params?: unknown }).params, { host: "druhy-mac" });
    assert.equal(fake.sessions.get(created.id)?.state, "running");
    assert.equal(fake.sessions.get(created.id)?.handoff_path, null);
    assert.equal(fake.runs.get(run.id)?.ended_at, null);
  });

  // #497: writing into a suspended thread whose transcript is on another
  // device, with no conversation or Předat file to continue from here, is
  // refused the way Předat is -- and nothing is started or changed.
  it("POST /sessions/:id/messages 409s for a suspended thread whose transcript is elsewhere", async () => {
    const created = await fake.createSessionRecord({
      node_id: NODE_ID,
      user_id: SOLO_USER,
      runner: "fake",
      instance_id: null,
      host_id: "druhy-mac",
    });
    await fake.patchSessionRecord(created.id, { state: "suspended" });

    const res = await authFetch(`${base}/sessions/${created.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "pokračuj" }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, "SESSION_TRANSCRIPT_ELSEWHERE");
    assert.match(body.error, /druhy-mac/);
    assert.deepEqual((body as { params?: unknown }).params, { host: "druhy-mac" });
    assert.equal(fake.sessions.get(created.id)?.state, "suspended");
    assert.equal([...fake.runs.values()].filter((r) => r.session_id === created.id).length, 0);
  });

  // #460 "Navázat na handoff": the file and the run are this device's, the
  // new record is central's. test/runner-runtime-handoff.test.ts covers the same
  // body for a personal workspace.
  it("POST /sessions with handoff_path starts a new thread here from another thread's handoff file", async () => {
    const adapter = stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session: source } = (await start.json()) as { session: SessionRow };
    const handedOver = await authFetch(`${base}/sessions/${source.id}/handoff`, { method: "POST" });
    const { handoff_path } = (await handedOver.json()) as { handoff_path: string };
    const sourceAfterHandoff = fake.sessions.get(source.id);
    const sourceEvents = await content.listEvents(source.id);
    const mirrorRoot = await getMirrorPath(source.user_id, NODE_ID);
    const fileContent = await readFile(join(mirrorRoot!, handoff_path), "utf8");

    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, handoff_path }),
    });
    assert.equal(res.status, 201);
    const { session, run } = (await res.json()) as { session: SessionRow; run: SessionRunRow };

    assert.notEqual(session.id, source.id);
    assert.equal(fake.sessions.get(session.id)?.state, "running", "the record is central's");
    assert.equal(fake.sessions.get(session.id)?.host_id, session.host_id);
    // Orientation, not an imported transcript: central never saw a byte of
    // either thread's content.
    const runStart = adapter.getLastRunStart();
    assert.equal(runStart?.runId, run.id);
    assert.ok(runStart.orientation.includes(fileContent));
    assert.equal(fake.sessions.get(session.id)?.handoff_inline ?? null, null);
    const newEvents = await content.listEvents(session.id);
    assert.ok(newEvents.some((e) => e.kind === "run_started"));
    assert.ok(!newEvents.some((e) => e.kind === "user_message"));

    // The source thread is untouched by the continuation.
    assert.deepEqual(fake.sessions.get(source.id), sourceAfterHandoff);
    assert.deepEqual(await content.listEvents(source.id), sourceEvents);

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  it("POST /sessions with a handoff_path that has not synced here yet 409s and creates no record", async () => {
    stubScript([{ wait: "message" }]);
    const before = fake.sessions.size;

    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, handoff_path: "wip/sessions/01JNOTHERE-handoff.md" }),
    });

    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, "HANDOFF_FILE_NOT_HERE");
    assert.match(body.error, /not on this device yet/);
    assert.equal(fake.sessions.size, before);
  });

  // #426: the composer's model picker. The live half can only happen on
  // the device driving the run, so the route is device-local and the
  // record half rides along through CentralSessionStore.
  it("POST /sessions/:id/model reaches the live run and the record on central", async () => {
    const adapter = stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.equal(adapter.getLastSetModel(), null);

    const res = await authFetch(`${base}/sessions/${session.id}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5", effort: "high" }),
    });
    assert.equal(res.status, 200);
    const patched = (await res.json()) as SessionRow;
    assert.equal(patched.model, "claude-sonnet-5");
    assert.equal(
      adapter.getLastSetModel(),
      "claude-sonnet-5",
      "the live run's Query must have been told on THIS device",
    );
    assert.equal(fake.sessions.get(session.id)?.model, "claude-sonnet-5", "central holds the record half");
    assert.equal(fake.sessions.get(session.id)?.effort, "high");

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  it("POST /sessions/:id/rename writes the record on central through this device's runtime", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Nový název" }),
    });
    assert.equal(res.status, 200);
    const patched = (await res.json()) as SessionRow;
    assert.equal(patched.name, "Nový název");
    assert.equal(fake.sessions.get(session.id)?.name, "Nový název", "central holds the record half");
    assert.equal(fake.sessions.get(session.id)?.name_is_custom, 1);

    const empty = await authFetch(`${base}/sessions/${session.id}/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "  " }),
    });
    assert.equal(empty.status, 400);

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  // Effort has no live setter in the SDK, in either kind of workspace --
  // the route is still the one that writes it on central.
  it("POST /sessions/:id/model with effort alone writes central and leaves the live run alone", async () => {
    const adapter = stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ effort: "xhigh" }),
    });
    assert.equal(res.status, 200);
    assert.equal(adapter.getLastSetModel(), null, "effort has no live setter, unlike model");
    assert.equal(fake.sessions.get(session.id)?.effort, "xhigh");

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  // The access rule (auth/session-access.ts): a thread central does not
  // return -- an unknown id or another user's thread, both a 404 there,
  // a null from getSessionRecord -- is SESSION_NOT_FOUND on every verb,
  // never a 500. Expected answers come from that rule and the local
  // router's guardSessionAccess, which answers 404 SESSION_NOT_FOUND for
  // every one of these before the runtime is reached.
  const UNKNOWN_SESSION_VERBS: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
    ["POST", "/sessions/nope/runner-defaults"],
    ["POST", "/sessions/nope/messages", { text: "hi" }],
    ["POST", "/sessions/nope/model", { model: "m" }],
    ["POST", "/sessions/nope/rename", { name: "n" }],
    ["POST", "/sessions/nope/close"],
    ["POST", "/sessions/nope/continue", {}],
    ["POST", "/sessions/nope/handoff", {}],
    ["POST", "/sessions/nope/interrupt"],
    ["GET", "/sessions/nope/resume-info"],
    ["GET", "/sessions/nope/events"],
    ["GET", "/sessions/nope/events?after=abc"],
    ["GET", "/sessions/nope/signals"],
    ["GET", "/sessions/nope/context"],
    ["GET", "/sessions/nope/mcp"],
    ["POST", "/sessions/nope/mcp", { action: "reconnect", server: "x" }],
    ["POST", "/sessions/nope/questions/q1", { decision: { value: "allow" } }],
  ];
  for (const [method, path, body] of UNKNOWN_SESSION_VERBS) {
    it(`${method} ${path} for a session central does not return answers 404 SESSION_NOT_FOUND`, async () => {
      const res = await authFetch(`${base}${path}`, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      const text = await res.text();
      assert.equal(res.status, 404, `${method} ${path} -> ${res.status} ${text}`);
      assert.equal((JSON.parse(text) as { code: string }).code, "SESSION_NOT_FOUND");
    });
  }

  it("POST /sessions/:id/runner-defaults writes a runner-less draft's runner on central (#645)", async () => {
    const create = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID }),
    });
    const { session } = (await create.json()) as { session: SessionRow };
    // As if the draft was created while no runner was usable on this device.
    fake.sessions.set(session.id, { ...fake.sessions.get(session.id)!, runner: null, instance_id: null });

    const res = await authFetch(`${base}/sessions/${session.id}/runner-defaults`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as SessionRow).runner, "fake");
    assert.equal(fake.sessions.get(session.id)?.runner, "fake");
    assert.equal(fake.sessions.get(session.id)?.state, "draft");
  });

  it("POST /sessions/:id/close closes the session on central", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { session: SessionRow };
    assert.equal(body.session.state, "closed");
    assert.equal(fake.sessions.get(session.id)?.state, "closed");
    const kinds = (await content.listEvents(session.id)).map((e) => e.kind);
    assert.ok(kinds.includes("run_ended"), `run must end on close, got ${kinds.join(",")}`);
    assert.ok(!kinds.includes("handoff"), "an explicit close writes no server summary");
  });

  it("GET /sessions/:id/signals reads the live run's own in-memory state on this device", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/signals`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      runAgeMs: number | null;
      writeSetSize: number;
      readSetSize: number;
      expansionsSinceRunStart: number;
    };
    assert.equal(typeof body.runAgeMs, "number", "a live run reports its age");
    assert.equal(typeof body.writeSetSize, "number");
    assert.equal(typeof body.readSetSize, "number");
    assert.equal(body.expansionsSinceRunStart, 0);

    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
    const after = await authFetch(`${base}/sessions/${session.id}/signals`);
    assert.equal(after.status, 200);
    assert.equal(((await after.json()) as { runAgeMs: number | null }).runAgeMs, null);
  });

  it("GET /runners/:runner/models answers from the adapter registered on this device", async () => {
    clearRegistryForTests();
    registerAdapter(
      new FakeRunnerAdapter({
        script: [],
        models: [
          { id: "m-fast", displayName: "Fast", description: "d", supportsEffort: false, effortLevels: [] },
          { id: "m-deep", displayName: "Deep", description: "d", supportsEffort: true, effortLevels: ["low", "high"] },
        ],
      }),
    );
    const res = await authFetch(`${base}/runners/fake/models`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { models: Array<{ id: string; supportsEffort: boolean }> };
    assert.deepEqual(
      body.models.map((m) => [m.id, m.supportsEffort]),
      [
        ["m-fast", false],
        ["m-deep", true],
      ],
    );

    const unknown = await authFetch(`${base}/runners/nope/models`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { code: string }).code, "UNKNOWN_RUNNER");
  });

  it("GET /runners/:runner/capabilities answers from this device's runner and never asks central", async () => {
    clearRegistryForTests();
    registerAdapter(
      Object.assign(new FakeRunnerAdapter({ script: [] }), {
        async capabilities() {
          return {
            commands: [{ name: "usage", description: "", argument_hint: "", kind: "command" as const }],
            account: null,
            limits: null,
            probed_at: "2026-12-18T00:00:00.000Z",
          };
        },
      }),
    );
    const called: string[] = [];
    const patched: string[] = [];
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(fake))) {
      const original: unknown = Reflect.get(fake, name);
      if (name === "constructor" || typeof original !== "function") continue;
      Reflect.set(fake, name, (...args: unknown[]) => {
        called.push(name);
        return Reflect.apply(original, fake, args);
      });
      patched.push(name);
    }
    try {
      const res = await authFetch(`${base}/runners/fake/capabilities`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { capabilities: { commands: Array<{ name: string }> } };
      assert.deepEqual(body.capabilities.commands.map((c) => c.name), ["usage"]);
    } finally {
      for (const name of patched) Reflect.deleteProperty(fake, name);
    }
    assert.deepEqual(called, [], "the route is device-local");
  });

  it("GET /sessions/:id/events replays exactly what central holds", async () => {
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const res = await authFetch(`${base}/sessions/${session.id}/events`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { events: Array<{ kind: string }> };
    assert.deepEqual(
      body.events.map((e) => e.kind),
      // #378: nobody closed this run explicitly, so it falls through to the
      // suspend path; #494: the suspend itself is in the log, so the chat
      // learns of it; #497: and no handoff event, only Předat writes one.
      ["run_started", "user_message", "run_ended", "state_changed"],
    );
  });

  // #458: a thread the record says ran on another device has no rows in
  // THIS device's content.db -- the sidecar answers empty and names the
  // host the transcript is on, so the chat can say so.
  it("GET /sessions/:id/events names the host when the transcript is on another device", async () => {
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    // Same record, but the run happened elsewhere: this device never wrote
    // a transcript for it.
    const elsewhere: SessionRow = { ...fake.sessions.get(session.id)!, id: ulid(), host_id: "jina-masina" };
    fake.sessions.set(elsewhere.id, elsewhere);

    const res = await authFetch(`${base}/sessions/${elsewhere.id}/events`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { events: unknown[]; transcript_host?: string };
    assert.deepEqual(body.events, []);
    assert.equal(body.transcript_host, "jina-masina");

    // The thread this device ran says nothing of the sort.
    const own = (await (await authFetch(`${base}/sessions/${session.id}/events`)).json()) as {
      transcript_host?: string;
    };
    assert.equal(own.transcript_host, undefined);
  });

  // The context ring's panel in a team workspace: the sync agent asks its
  // own live run, reads the record's counters from central and the plan
  // limits from this device's runner; a thread another device drives is a
  // clear answer naming that device, never an error.
  it("GET /sessions/:id/context reads the live run here and names the device of a thread elsewhere", async () => {
    clearRegistryForTests();
    const adapter = new FakeRunnerAdapter({
      script: [{ wait: "message" }],
      contextUsage: {
        categories: [
          { name: "Messages", tokens: 9_000, kind: "used" },
          { name: "Free space", tokens: 150_000, kind: "free" },
        ],
        total_tokens: 9_000,
        max_tokens: 200_000,
        model: "m",
      },
      capabilities: {
        commands: [],
        account: null,
        limits: { available: true, windows: [{ id: "five_hour", utilization: 12, resets_at: null }] },
        probed_at: null,
      },
    });
    registerAdapter(adapter);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    const eventsBefore = (await content.listEvents(session.id)).length;
    const recordBefore = { ...fake.sessions.get(session.id)! };

    const res = await authFetch(`${base}/sessions/${session.id}/context`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      breakdown_status: string;
      breakdown: { categories: Array<{ name: string; kind: string }> } | null;
      limits_status: string;
      limits: Array<{ id: string; utilization: number }>;
      host: string | null;
    };
    assert.equal(body.breakdown_status, "live");
    assert.deepEqual(
      body.breakdown?.categories.map((c) => [c.name, c.kind]),
      [
        ["Messages", "used"],
        ["Free space", "free"],
      ],
    );
    assert.equal(body.limits_status, "ok");
    assert.deepEqual(body.limits.map((w) => [w.id, w.utilization]), [["five_hour", 12]]);
    assert.equal(body.host, null);
    assert.equal((await content.listEvents(session.id)).length, eventsBefore, "no turn, no event");
    assert.deepEqual(fake.sessions.get(session.id), recordBefore, "central's record is untouched");

    const elsewhere: SessionRow = {
      ...fake.sessions.get(session.id)!,
      id: ulid(),
      host_id: "jina-masina",
      context_used_tokens: 70_000,
      context_max_tokens: 200_000,
    };
    fake.sessions.set(elsewhere.id, elsewhere);
    const other = await authFetch(`${base}/sessions/${elsewhere.id}/context`);
    assert.equal(other.status, 200);
    const otherBody = (await other.json()) as {
      breakdown_status: string;
      limits_status: string;
      used_tokens: number | null;
      max_tokens: number | null;
      host: string | null;
    };
    assert.equal(otherBody.breakdown_status, "elsewhere");
    assert.equal(otherBody.limits_status, "elsewhere");
    assert.equal(otherBody.used_tokens, 70_000);
    assert.equal(otherBody.max_tokens, 200_000);
    assert.equal(otherBody.host, "jina-masina");
    assert.equal(adapter.contextUsageCalls, 1);
  });

  // The MCP server panel in a team workspace: the runner, its profile and
  // its sign-ins are this device's, so the sync agent asks its own live
  // run; central only answers the record (and its runs, for where the
  // thread runs). A thread another device drives names that device and
  // refuses every act.
  it("GET/POST /sessions/:id/mcp act on the live run here and refuse a thread elsewhere", async () => {
    clearRegistryForTests();
    const adapter = new FakeRunnerAdapter({
      script: [{ wait: "message" }],
      mcpServers: [
        { name: "portuni", origin: "portuni", status: "connected", error: null, managed: true, remote: true },
        { name: "good-one", origin: "profile", status: "connected", error: null, managed: false, remote: false },
      ],
      profileMcpServers: [],
    });
    registerAdapter(adapter);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    const eventsBefore = (await content.listEvents(session.id)).length;
    const recordBefore = { ...fake.sessions.get(session.id)! };
    const runsBefore = JSON.stringify([...fake.runs.values()]);

    // Every call this device makes to central while the panel is used.
    const centralCalls: string[] = [];
    const proto: Record<string, unknown> = Object.getPrototypeOf(fake);
    const own: Record<string, unknown> = fake as never;
    const spied = Object.getOwnPropertyNames(proto).filter((k) => k !== "constructor" && typeof proto[k] === "function");
    for (const k of spied) {
      const original = proto[k];
      if (typeof original !== "function") continue;
      own[k] = (...a: unknown[]) => {
        centralCalls.push(k);
        return original.apply(fake, a);
      };
    }
    try {
      const res = await authFetch(`${base}/sessions/${session.id}/mcp`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        source: string;
        host: string | null;
        servers: Array<{ name: string; status: string; managed: boolean; can_login: boolean }>;
      };
      assert.equal(body.source, "live");
      assert.equal(body.host, null);
      assert.deepEqual(
        body.servers.map((s) => [s.name, s.status, s.managed, s.can_login]),
        [
          ["portuni", "connected", true, false],
          ["good-one", "connected", false, false],
        ],
      );

      const off = await authFetch(`${base}/sessions/${session.id}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disable", server: "good-one" }),
      });
      assert.equal(off.status, 200);
      const offBody = (await off.json()) as { servers: Array<{ name: string; status: string }> };
      assert.equal(offBody.servers.find((s) => s.name === "good-one")?.status, "disabled");
      assert.deepEqual(adapter.mcpActions, [{ name: "good-one", action: "disable" }]);

      const managed = await authFetch(`${base}/sessions/${session.id}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disable", server: "portuni" }),
      });
      assert.equal(managed.status, 409);
      assert.equal(((await managed.json()) as { code: string }).code, "MCP_SERVER_MANAGED");

      const elsewhere: SessionRow = { ...fake.sessions.get(session.id)!, id: ulid(), host_id: "jina-masina" };
      fake.sessions.set(elsewhere.id, elsewhere);
      const other = await authFetch(`${base}/sessions/${elsewhere.id}/mcp`);
      assert.equal(other.status, 200);
      const otherBody = (await other.json()) as { source: string; host: string | null; servers: unknown[] };
      assert.equal(otherBody.source, "elsewhere");
      assert.equal(otherBody.host, "jina-masina");
      assert.deepEqual(otherBody.servers, []);
      const refused = await authFetch(`${base}/sessions/${elsewhere.id}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disable", server: "good-one" }),
      });
      assert.equal(refused.status, 409);
      assert.equal(((await refused.json()) as { code: string }).code, "MCP_RUN_ELSEWHERE");
    } finally {
      for (const k of spied) delete own[k];
    }

    assert.deepEqual(adapter.mcpActions, [{ name: "good-one", action: "disable" }], "nothing acted elsewhere");
    assert.equal(adapter.listMcpServersCalls, 0, "a live run is asked, not the CLI");
    assert.equal((await content.listEvents(session.id)).length, eventsBefore, "no turn, no event");
    assert.deepEqual(fake.sessions.get(session.id), recordBefore, "central's record is untouched");
    assert.equal(JSON.stringify([...fake.runs.values()]), runsBefore, "central's runs are untouched");
    assert.deepEqual(
      centralCalls.filter((k) => k !== "getSessionRecord" && k !== "listSessionRuns"),
      [],
      `only reads of the record and its runs reach central: ${centralCalls.join(", ")}`,
    );
    assert.ok(centralCalls.includes("getSessionRecord"));
  });

  // A sign-in on the sync agent: the panel follows it with ?part=login
  // while it runs, and that follow is answered from the device's memory
  // without a single call to central.
  it("a sign-in is started here and followed without asking central", async () => {
    clearRegistryForTests();
    const finishers: Array<(r: RunnerMcpLoginResult) => void> = [];
    const adapter = new FakeRunnerAdapter({
      script: [{ wait: "message" }],
      mcpServers: [
        { name: "authy", origin: "profile", status: "needs_auth", error: null, managed: false, remote: true },
      ],
      profileMcpServers: [],
      login: () => new Promise<RunnerMcpLoginResult>((resolve) => void finishers.push(resolve)),
    });
    registerAdapter(adapter);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    const signIn = await authFetch(`${base}/sessions/${session.id}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "login", server: "authy" }),
    });
    assert.equal(signIn.status, 200);
    assert.equal(((await signIn.json()) as { login: { state: string } }).login.state, "running");
    assert.equal(finishers.length, 1);

    const centralCalls: string[] = [];
    const proto: Record<string, unknown> = Object.getPrototypeOf(fake);
    const own: Record<string, unknown> = fake as never;
    const spied = Object.getOwnPropertyNames(proto).filter((k) => k !== "constructor" && typeof proto[k] === "function");
    for (const k of spied) {
      const original = proto[k];
      if (typeof original !== "function") continue;
      own[k] = (...a: unknown[]) => {
        centralCalls.push(k);
        return original.apply(fake, a);
      };
    }
    const follow = async () => {
      const res = await authFetch(`${base}/sessions/${session.id}/mcp?part=login`);
      assert.equal(res.status, 200);
      return (await res.json()) as { source: string; servers: unknown[]; login: { state: string; reconnect: string | null } };
    };
    try {
      for (let i = 0; i < 3; i++) {
        const body = await follow();
        assert.equal(body.source, "skipped");
        assert.deepEqual(body.servers, []);
        assert.equal(body.login.state, "running");
      }
      finishers[0]({ ok: true, next_start: false });
      let ended = await follow();
      for (let i = 0; i < 500 && ended.login.state === "running"; i++) {
        await new Promise((r) => setImmediate(r));
        ended = await follow();
      }
      assert.equal(ended.login.state, "succeeded");
      assert.equal(ended.login.reconnect, "reconnected");
    } finally {
      for (const k of spied) delete own[k];
    }
    assert.deepEqual(centralCalls, [], `following a sign-in reaches central: ${centralCalls.join(", ")}`);
    assert.equal(adapter.listMcpServersCalls, 0, "following a sign-in never asks the CLI");
  });

  // #456: resume-info moved to the device-local list -- the summary it
  // reports on is content (content.db) and the handoff file it hashes is in
  // this device's mirror, neither of which central has.
  it("POST /sessions/resume-info answers every id in one request through the sidecar", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.equal((await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" })).status, 200);

    const res = await authFetch(`${base}/sessions/resume-info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [session.id, "nope"] }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { infos: { session_id: string; handoff_path: string | null }[] };
    assert.equal(body.infos.length, 1, "an unknown id is left out, not a 404 for the batch");
    assert.equal(body.infos[0].session_id, session.id);
    assert.equal(body.infos[0].handoff_path, `wip/sessions/${session.id}-handoff.md`);
  });

  it("GET /sessions/:id/resume-info is served by the sidecar, off this device's mirror and content store", async () => {
    stubScript([{ wait: "message" }]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.equal((await authFetch(`${base}/sessions/${session.id}/handoff`, { method: "POST" })).status, 200);

    const res = await authFetch(`${base}/sessions/${session.id}/resume-info`);
    assert.equal(res.status, 200);
    const info = (await res.json()) as {
      session_id: string;
      handoff_path: string | null;
      handoff_checkable: boolean;
      generated_by: string | null;
    };
    assert.equal(info.session_id, session.id);
    // Předat wrote the summary as a real file in this device's mirror.
    assert.equal(info.handoff_path, `wip/sessions/${session.id}-handoff.md`);
    assert.equal(info.handoff_checkable, true, "the mirror is on this device, so the handoff is checkable here");
    assert.equal(info.generated_by, "server");

    const unknown = await authFetch(`${base}/sessions/nope/resume-info`);
    assert.equal(unknown.status, 404);
  });

  // The one-line proof of the spec's principle: after a whole run, central
  // holds a record with no content on it, and the transcript is here.
  it("a full run leaves no content on central: no events, no brief, no inline summary", async () => {
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "Fix the bug", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };

    // FakeCentral throws from both event methods, so reaching this line at
    // all proves the sidecar never called them.
    const stored = fake.sessions.get(session.id);
    assert.equal(stored?.brief, null);
    assert.equal(stored?.handoff_inline, null);
    assert.equal(stored?.handoff_hash ?? null, null, "an ordinary suspend records no handoff (#497)");

    const events = await content.listEvents(session.id);
    assert.ok(events.length > 0, "the transcript is on this device");
    assert.equal((await content.getContent(session.id))?.brief, "Fix the bug");
  });

  it("a scripted question answered through POST /sessions/:id/questions/:request_id clears waiting", async () => {
    stubScript([
      {
        kind: "question",
        payload: {
          request_id: "req-1",
          type: "approval",
          tool: "x",
          title: "t",
          detail: "d",
          options: null,
          decision: null,
        },
      },
      { wait: "answer" },
    ]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    assert.ok(fake.sessions.get(session.id)?.waiting_since);

    const answerRes = await authFetch(`${base}/sessions/${session.id}/questions/req-1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: { value: true } }),
    });
    assert.equal(answerRes.status, 202);
    assert.equal(fake.sessions.get(session.id)?.waiting_since, null);
  });
  // #493, team workspace: the real Claude adapter over a fake SDK query that
  // does what the CLI does on a Stop -- it cancels the pending permission
  // request, aborting canUseTool's signal. The record on central stops
  // waiting, and the next turn's question sets it waiting again at once.
  it("Stop while a permission question is open clears waiting on central and frees the next question (#493)", async () => {
    let captured: Options | undefined;
    const aborts: AbortController[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = ((params: { prompt: unknown; options?: Options }) => {
      captured = params.options;
      // Holds the run live (a turn in flight) until release(); yields
      // nothing -- the test drives canUseTool itself.
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await held;
        yield* [];
      }
      return queryFrom(gen(), {
        interrupt: async () => {
          for (const controller of aborts.splice(0)) controller.abort();
          return undefined;
        },
      });
    }) as CreateClaudeAdapterDeps["query"];
    clearRegistryForTests();
    const claude = createClaudeAdapter({ query, resolveExecutable: async () => null, portuniOrigins: () => [] });
    registerAdapter({ ...claude, id: "fake" });

    const ask = (requestId: string) => {
      const controller = new AbortController();
      aborts.push(controller);
      return captured!.canUseTool!("ExitPlanMode", { plan: "p" }, { requestId, signal: controller.signal } as never);
    };
    // The runtime records a question on its own serial dispatch; this
    // resolves on the central patch that sets waiting_since (a signal, not
    // a poll or a sleep).
    const waitingOnCentral = (sessionId: string): Promise<void> => {
      if (fake.sessions.get(sessionId)?.waiting_since) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const original = fake.patchSessionRecord.bind(fake);
        fake.patchSessionRecord = async (id: string, patch: PatchSessionInput) => {
          const row = await original(id, patch);
          if (id === sessionId && row.waiting_since) {
            fake.patchSessionRecord = original;
            resolve();
          }
          return row;
        };
      });
    };

    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    // The adapter hands the SDK its options when the run starts, which is
    // before POST /sessions answers.
    assert.ok(captured, "the run started with the SDK's options");

    const first = ask("perm-1");
    await waitingOnCentral(session.id);

    const res = await authFetch(`${base}/sessions/${session.id}/interrupt`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.equal((await first).behavior, "deny");
    assert.equal(fake.sessions.get(session.id)?.waiting_since, null, "Stop closed the question on central");
    assert.equal(fake.sessions.get(session.id)?.state, "running");

    const second = ask("perm-2");
    await waitingOnCentral(session.id);
    const answerRes = await authFetch(`${base}/sessions/${session.id}/questions/perm-2`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: { value: true } }),
    });
    assert.equal(answerRes.status, 202);
    assert.equal((await second).behavior, "allow");

    release();
    await authFetch(`${base}/sessions/${session.id}/close`, { method: "POST" });
  });

  // #492: a multi-question AskUserQuestion is answered question by question;
  // the sync agent's route takes the map and the answered row keeps it.
  it("an AskUserQuestion with several questions is answered with a map over POST /sessions/:id/questions/:request_id", async () => {
    const questions = [
      { question: "Which environment?", options: ["staging", "production"], multi_select: false },
      { question: "Dry run first?", options: ["yes", "no"], multi_select: false },
    ];
    stubScript([
      {
        kind: "question",
        payload: {
          request_id: "req-q",
          type: "input",
          tool: "AskUserQuestion",
          title: "Question from the agent",
          detail: "Which environment?\n\nDry run first?",
          options: null,
          questions,
          decision: null,
        },
      },
      { wait: "answer" },
    ]);
    const start = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "x", runner: "fake" }),
    });
    const { session } = (await start.json()) as { session: SessionRow };
    const value = { "Which environment?": "staging", "Dry run first?": "yes" };
    const answerRes = await authFetch(`${base}/sessions/${session.id}/questions/req-q`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: { value } }),
    });
    assert.equal(answerRes.status, 202);
    assert.equal(fake.sessions.get(session.id)?.waiting_since, null);
    const answered = (await content.listEvents(session.id))
      .filter((e) => e.kind === "question")
      .map((e) => JSON.parse(e.payload))
      .find((p) => p.decision !== null);
    assert.deepEqual(answered?.decision.value, value);
    assert.deepEqual(answered?.questions, questions);
  });
  // #532, team workspace: the runner's question card and its own error are
  // stored in this device's content.db as code + params and reach the web
  // over the live channel with them, so the web renders them in its language.
  it("a coded question and a coded runner error reach the web over the live channel with code and params (#532)", async () => {
    stubScript([
      {
        kind: "error",
        payload: {
          class: "permission",
          message: "Server Drive asked for a sign-in in a browser; the chat cannot open one, so the request was declined.",
          code: "browser_sign_in_declined",
          params: { server: "Drive" },
        },
      },
      {
        kind: "question",
        payload: {
          request_id: "req-coded",
          type: "approval",
          tool: "mcp__portuni__portuni_expand_scope",
          title: "Expand the thread's scope?",
          code: "scope_expand",
          params: {},
          detail: "The agent wants to read a node outside this thread's current scope.",
          options: null,
          decision: null,
        },
      },
      { wait: "answer" },
    ]);
    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "coded", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const { session } = (await res.json()) as { session: SessionRow };
    assert.ok(fake.sessions.get(session.id)?.waiting_since, "the question is open on central");

    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/sessions/ws`, { headers: authHeaders() });
    const frames: Array<{ id?: string; type: string; payload: unknown }> = [];
    const waiters: Array<{ pred: (f: (typeof frames)[number]) => boolean; resolve: () => void }> = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as (typeof frames)[number];
      frames.push(frame);
      for (const w of waiters.splice(0)) {
        if (w.pred(frame)) w.resolve();
        else waiters.push(w);
      }
    });
    const waitFor = (pred: (f: (typeof frames)[number]) => boolean): Promise<void> =>
      frames.some(pred) ? Promise.resolve() : new Promise((resolve) => waiters.push({ pred, resolve }));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ id: "sub", type: "subscribe", payload: { session_id: session.id, after: 0 } }));
    await waitFor((f) => f.id === "sub");
    const replayed = frames
      .filter((f) => f.type === "events")
      .flatMap((f) => (f.payload as { events: { kind: string; payload: Record<string, unknown> }[] }).events);
    const question = replayed.find((e) => e.kind === "question");
    assert.equal(question?.payload.code, "scope_expand");
    assert.deepEqual(question?.payload.params, {});
    const error = replayed.find((e) => e.kind === "error");
    assert.equal(error?.payload.code, "browser_sign_in_declined");
    assert.deepEqual(error?.payload.params, { server: "Drive" });
    ws.close();
    await new Promise<void>((resolve) => ws.once("close", () => resolve()));
  });
  it("GET /sessions/ws is mounted in agent mode: a task started over REST streams on the socket", async () => {
    stubScript([{ wait: "message" }, { kind: "assistant_message", payload: { text: "done" } }]);
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/sessions/ws`, { headers: authHeaders() });
    const frames: Array<{ id?: string; type: string; payload: unknown }> = [];
    const waiters: Array<{ pred: (f: (typeof frames)[number]) => boolean; resolve: () => void }> = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as (typeof frames)[number];
      frames.push(frame);
      for (const w of waiters.splice(0)) {
        if (w.pred(frame)) w.resolve();
        else waiters.push(w);
      }
    });
    const waitFor = (pred: (f: (typeof frames)[number]) => boolean): Promise<void> =>
      frames.some(pred) ? Promise.resolve() : new Promise((resolve) => waiters.push({ pred, resolve }));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const res = await authFetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: NODE_ID, brief: "stream me", runner: "fake" }),
    });
    assert.equal(res.status, 201);
    const { session } = (await res.json()) as { session: SessionRow };

    // A reply OR an error settles the wait; the assertion then says which.
    const replyTo = async (id: string) => {
      await waitFor((f) => f.id === id);
      const frame = frames.find((f) => f.id === id)!;
      assert.equal(frame.type, "reply", `${id}: ${JSON.stringify(frame.payload)}`);
    };
    ws.send(JSON.stringify({ id: "sub", type: "subscribe", payload: { session_id: session.id, after: 0 } }));
    await replyTo("sub");
    // run_started + the brief replayed from the fake central's own log.
    assert.ok(
      frames.some(
        (f) =>
          f.type === "events" && (f.payload as { events: { kind: string }[] }).events.some((e) => e.kind === "user_message"),
      ),
    );

    ws.send(JSON.stringify({ id: "msg", type: "message", payload: { session_id: session.id, text: "go on" } }));
    await replyTo("msg");
    await waitFor(
      (f) => f.type === "event" && (f.payload as { event: { kind: string } }).event.kind === "assistant_message",
    );
    ws.close();
    await new Promise<void>((resolve) => ws.once("close", () => resolve()));
  });
});
