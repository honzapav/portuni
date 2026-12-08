// Session live channel TS client (#341,
// docs/superpowers/specs/2026-09-12-runner-and-session-design.md). Exercises
// the direct-WS transport (the dev-mode path -- there is no Tauri runtime
// in this test environment) against a small fake `ws` server standing in
// for apps/server/api/sessions-ws.ts.
import { describe, it, after, mock } from "node:test";
import assert from "node:assert/strict";
import { WebSocket as WsClient, WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { AddressInfo } from "node:net";
import {
  createSessionsClient,
  createDirectWsTransport,
  createTauriTransport,
  type ConnectionStatus,
  type Transport,
  type WebSocketInstance,
} from "../apps/web/src/lib/sessions-client.js";
import { ApiError, errorCode } from "../apps/web/src/lib/api-error.js";
import { DesktopError } from "../apps/web/src/lib/tauri-invoke.js";
import { liveChannelDown, msUntilLiveChannelDown } from "../apps/web/src/lib/live-channel.js";
import { createSessionStore } from "../apps/web/src/lib/session-store.js";
import { onNodeChanges, type NodeChangeBatch } from "../apps/web/src/lib/node-changes.js";
import { selectMountedThreads, selectNodeRecordIds } from "../apps/web/src/lib/session-selectors.js";
import type { SessionState, SessionSummary } from "../apps/web/src/types.js";

interface SubscribeCall {
  session_id: string;
  after?: number;
}

class FakeSessionsServer {
  readonly wss: WebSocketServer;
  private readonly sockets = new Set<WsSocket>();
  readonly subscribeCalls: SubscribeCall[] = [];
  readonly unsubscribeCalls: string[] = [];
  // When set, requests are recorded but never answered -- the way a server
  // that dies mid-request behaves. Lets a test strand a request on purpose.
  silent = false;

  constructor() {
    this.wss = new WebSocketServer({ port: 0 });
    this.wss.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("message", (raw) => {
        const frame = JSON.parse(String(raw)) as { id?: string; type: string; payload: unknown };
        if (frame.type === "subscribe") {
          this.subscribeCalls.push(frame.payload as SubscribeCall);
        }
        if (frame.type === "unsubscribe") {
          this.unsubscribeCalls.push((frame.payload as { session_id: string }).session_id);
        }
        if (frame.id && !this.silent) {
          socket.send(JSON.stringify({ id: frame.id, type: "reply", payload: { ok: true } }));
        }
      });
    });
  }

  async ready(): Promise<void> {
    if (this.wss.address()) return;
    await new Promise<void>((resolve) => this.wss.once("listening", resolve));
  }

  get url(): string {
    const addr = this.wss.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}`;
  }

  broadcast(frame: unknown): void {
    const text = JSON.stringify(frame);
    for (const s of this.sockets) s.send(text);
  }

  // Simulates a dropped connection (network blip, server restart) rather
  // than a graceful close -- the client's onclose handler fires the same
  // way either way, so this is enough to exercise the reconnect path.
  dropAllConnections(): void {
    for (const s of this.sockets) s.terminate();
    this.sockets.clear();
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((resolve, reject) => this.wss.close((err) => (err ? reject(err) : resolve())));
  }
}

// Generous deadline: the whole suite runs many files in parallel, and a
// loaded CI runner can delay a 10 ms reconnect timer well past 2 s.
async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil: condition never became true within " + timeoutMs + "ms");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const servers: FakeSessionsServer[] = [];
// Every client is disconnected here as well as at the end of its own test:
// a client left connected after a failed assertion would otherwise keep
// reconnecting to the closed fake server forever (10 ms backoff, a live
// socket handle each time) and the test process would never exit --
// which node:test reports as nothing at all, not as a failure.
const clients: Array<{ disconnect(): void }> = [];
after(async () => {
  for (const c of clients) c.disconnect();
  await Promise.all(servers.map((s) => s.close()));
});

function testTransport(server: FakeSessionsServer) {
  return createDirectWsTransport(server.url, {
    minBackoffMs: 10,
    maxBackoffMs: 50,
    connectTimeoutMs: 500,
    WebSocket: WsClient,
  });
}

async function fakeServer(): Promise<FakeSessionsServer> {
  const server = new FakeSessionsServer();
  await server.ready();
  servers.push(server);
  return server;
}

describe("sessions-client: direct-WS transport", () => {
  it("subscribes with no `after` on a fresh subscribe, then delivers events in order", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const received: number[] = [];
    client.onEvents("S1", (batch) => received.push(...batch.map((e) => e.seq)));

    await client.subscribe("S1");
    await waitUntil(() => server.subscribeCalls.length === 1);
    // JSON.stringify drops an undefined `after` entirely rather than
    // sending it as null -- matches the server's own optional `after` Zod
    // field, where "omitted" is exactly "no afterSeq" (a full replay).
    assert.deepEqual(server.subscribeCalls[0], { session_id: "S1" });

    server.broadcast({ type: "event", payload: { session_id: "S1", event: { kind: "assistant_message", payload: { text: "a" }, seq: 1 } } });
    server.broadcast({ type: "event", payload: { session_id: "S1", event: { kind: "assistant_message", payload: { text: "b" }, seq: 2 } } });
    server.broadcast({ type: "event", payload: { session_id: "S1", event: { kind: "assistant_message", payload: { text: "c" }, seq: 3 } } });
    await waitUntil(() => received.length === 3);
    assert.deepEqual(received, [1, 2, 3]);

    client.disconnect();
  });

  it("re-subscribes with the last seq it saw per session after a dropped connection", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const statuses: string[] = [];
    client.onConnectionStatus((s) => statuses.push(s));

    await client.subscribe("S1");
    await waitUntil(() => server.subscribeCalls.length === 1);
    server.broadcast({ type: "event", payload: { session_id: "S1", event: { kind: "run_started", payload: {}, seq: 5 } } });
    await waitUntil(() => statuses.includes("open"));

    server.dropAllConnections();
    await waitUntil(() => statuses.includes("reconnecting"));
    await waitUntil(() => server.subscribeCalls.length === 2, 5000);

    assert.deepEqual(server.subscribeCalls[1], { session_id: "S1", after: 5 });

    client.disconnect();
  });

  // The reconnect's own resubscribe is fire-and-forget: no caller awaits it,
  // so if the connection goes away again before its reply lands, rejecting it
  // produces an unhandled rejection -- which in the webview reaches the
  // window's error reporting, and in the suite fails whichever test happened
  // to be running when it fired (#381).
  it("a resubscribe stranded by a second disconnect does not reject into nowhere", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await client.subscribe("S1");
      await waitUntil(() => server.subscribeCalls.length === 1);

      // The reconnect's resubscribe is recorded but never answered, so it is
      // still outstanding when the client disconnects underneath it.
      server.silent = true;
      server.dropAllConnections();
      await waitUntil(() => server.subscribeCalls.length === 2, 5000);

      client.disconnect();
      // Two macrotask turns: the rejection has to be delivered and then
      // reported as unhandled, both of which happen after the current one.
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("delta frames never touch the tracked seq, so a resubscribe after a drop still uses the last real event's seq", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const deltas: string[] = [];
    client.onDelta("S1", (d) => deltas.push(d.text));

    await client.subscribe("S1");
    await waitUntil(() => server.subscribeCalls.length === 1);
    server.broadcast({ type: "event", payload: { session_id: "S1", event: { kind: "run_started", payload: {}, seq: 10 } } });
    server.broadcast({
      type: "delta",
      payload: { session_id: "S1", run_id: "R1", channel: "text", text: "streaming..." },
    });
    await waitUntil(() => deltas.length === 1);
    assert.deepEqual(deltas, ["streaming..."]);

    server.dropAllConnections();
    await waitUntil(() => server.subscribeCalls.length === 2, 5000);
    assert.deepEqual(server.subscribeCalls[1], { session_id: "S1", after: 10 });

    client.disconnect();
  });

  it("hands a replay page to event listeners as one batch and resubscribes after its last seq", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const batches: number[][] = [];
    client.onEvents("S1", (batch) => batches.push(batch.map((e) => e.seq)));

    await client.subscribe("S1");
    await waitUntil(() => server.subscribeCalls.length === 1);
    server.broadcast({
      type: "events",
      payload: {
        session_id: "S1",
        events: Array.from({ length: 150 }, (_, i) => ({ kind: "assistant_message", payload: { text: `m${i}` }, seq: i + 1 })),
      },
    });
    await waitUntil(() => batches.length === 1);
    assert.equal(batches[0].length, 150);

    server.dropAllConnections();
    await waitUntil(() => server.subscribeCalls.length === 2, 5000);
    assert.deepEqual(server.subscribeCalls[1], { session_id: "S1", after: 150 });

    client.disconnect();
  });

  it("dispatches session_state frames globally, not scoped to a subscribed session", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const states: string[] = [];
    client.onSessionStates((batch) => states.push(...batch.map((s) => s.state)));
    const statuses: string[] = [];
    client.onConnectionStatus((s) => statuses.push(s));

    await waitUntil(() => statuses.includes("open"));
    server.broadcast({
      type: "session_state",
      payload: { session_id: "S2", state: "running", waiting_since: null, node_id: "N1" },
    });
    await waitUntil(() => states.length === 1);
    assert.deepEqual(states, ["running"]);

    client.disconnect();
  });

  it("hands the connect snapshot to listeners as one batch", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const batches: string[][] = [];
    client.onSessionStates((batch) => batches.push(batch.map((s) => s.session_id)));
    const statuses: string[] = [];
    client.onConnectionStatus((s) => statuses.push(s));

    await waitUntil(() => statuses.includes("open"));
    server.broadcast({
      type: "session_states",
      payload: {
        sessions: Array.from({ length: 120 }, (_, i) => ({
          session_id: `S${i}`,
          state: "suspended",
          waiting_since: null,
          node_id: "N1",
        })),
      },
    });
    await waitUntil(() => batches.length === 1);
    assert.equal(batches[0].length, 120);

    client.disconnect();
  });
});

// #429: Práce keeps one mounted SessionChat per open thread and only flips
// which one is visible, so a switch must not re-subscribe. There is no DOM
// here, so this drives the real client through the mount set the real
// selector computes off the real store, reconciled the way React reconciles
// keyed children -- a key that appears mounts (subscribe), a key that
// disappears unmounts (unsubscribe), a key that stays put does nothing.
describe("sessions-client: the mounted-thread set (#429)", () => {
  function row(id: string, node_id: string | null, state: SessionState): SessionSummary {
    return {
      id,
      node_id,
      user_id: "u1",
      session_type: "interactive_task",
      cli: null,
      instance_id: null,
      terminal_id: null,
      brief: null,
      runner: "claude",
      host_id: null,
      host_label: null,
      waiting_since: null,
      state,
      name: id,
      name_is_custom: false,
      handoff_path: null,
      write_count: 0,
      model: null,
      effort: null,
      context_used_tokens: null,
      context_max_tokens: null,
      created_at: "2026-09-22 10:00:00",
      last_active_at: "2026-09-22 10:00:00",
      closed_at: null,
    };
  }

  function keyedReconciler(client: { subscribe(id: string): Promise<void>; unsubscribe(id: string): void }) {
    let mounted: string[] = [];
    return async (next: readonly { id: string }[]) => {
      const ids = next.map((s) => s.id);
      for (const id of mounted) if (!ids.includes(id)) client.unsubscribe(id);
      for (const id of ids) if (!mounted.includes(id)) await client.subscribe(id);
      mounted = ids;
    };
  }

  it("subscribes once per thread and keeps the subscription across switches, unsubscribing only on close", async () => {
    const server = await fakeServer();
    const client = createSessionsClient({ transport: testTransport(server) });
    clients.push(client);

    const store = createSessionStore();
    store.putMany([row("A", "n1", "running"), row("B", "n1", "suspended"), row("C", "n2", "running")]);
    const render = keyedReconciler(client);

    // Two nodes open, A shown.
    await render(selectMountedThreads(store, ["n1", "n2"], "A"));
    await waitUntil(() => server.subscribeCalls.length === 3);

    // Switch to B, then to C, then back to A: the mounted set never changes.
    await render(selectMountedThreads(store, ["n1", "n2"], "B"));
    await render(selectMountedThreads(store, ["n1", "n2"], "C"));
    await render(selectMountedThreads(store, ["n1", "n2"], "A"));

    const subscribesFor = (id: string) => server.subscribeCalls.filter((call) => call.session_id === id).length;
    assert.equal(subscribesFor("A"), 1);
    assert.equal(subscribesFor("B"), 1);
    assert.equal(subscribesFor("C"), 1);
    assert.deepEqual(server.unsubscribeCalls, []);

    // Closing node n2 drops its records and unsubscribes its thread, and
    // only it.
    store.removeMany(selectNodeRecordIds(store, "n2", "A"));
    await render(selectMountedThreads(store, ["n1"], "A"));
    await waitUntil(() => server.unsubscribeCalls.length === 1);
    assert.deepEqual(server.unsubscribeCalls, ["C"]);

    // Closing thread B (the × on its sub-row) unsubscribes B alone.
    store.put(row("B", "n1", "closed"));
    await render(selectMountedThreads(store, ["n1"], "A"));
    await waitUntil(() => server.unsubscribeCalls.length === 2);
    assert.deepEqual(server.unsubscribeCalls, ["C", "B"]);
    assert.equal(subscribesFor("A"), 1);

    client.disconnect();
  });
});

// #496: a request is delivered once, or reported as failed and never sent
// afterwards. Driven over the real direct-WS transport with an in-memory
// socket class and mocked timers, so a 30 s timeout and a reconnect happen
// without waiting for either.
describe("sessions-client: a timed-out or dropped request is never delivered later (#496)", () => {
  class FakeSocket implements WebSocketInstance {
    static readonly OPEN = 1;
    static instances: FakeSocket[] = [];
    readyState = 0;
    readonly sent: Array<{ id?: string; type: string; payload: { session_id?: string; after?: number } }> = [];
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(readonly url: string) {
      FakeSocket.instances.push(this);
    }
    send(data: string): void {
      if (this.readyState !== FakeSocket.OPEN) throw new Error("send on a socket that is not open");
      this.sent.push(JSON.parse(data));
    }
    close(): void {
      this.readyState = 3;
    }
    open(): void {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.({});
    }
    drop(): void {
      this.readyState = 3;
      this.onclose?.({});
    }
    reply(id: string | undefined): void {
      this.onmessage?.({ data: JSON.stringify({ id, type: "reply", payload: { ok: true } }) });
    }
    static last(): FakeSocket {
      return FakeSocket.instances[FakeSocket.instances.length - 1];
    }
    static allSent(type: string) {
      return FakeSocket.instances.flatMap((s) => s.sent.filter((f) => f.type === type));
    }
  }

  // Settles pending promise callbacks; setImmediate is not mocked.
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  function settle<T>(p: Promise<T>) {
    const state: { done: boolean; error: Error | null } = { done: false, error: null };
    p.then(
      () => (state.done = true),
      (e: Error) => {
        state.done = true;
        state.error = e;
      },
    );
    return state;
  }

  function fakeClient() {
    FakeSocket.instances = [];
    const transport = createDirectWsTransport("ws://fake/sessions/ws", {
      WebSocket: FakeSocket,
      minBackoffMs: 10,
      maxBackoffMs: 10,
      connectTimeoutMs: 600_000,
    });
    const client = createSessionsClient({ transport });
    clients.push(client);
    return client;
  }

  it("a message that times out during an outage is not sent after the reconnect; the resend arrives once", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const client = fakeClient();
      FakeSocket.last().open();
      FakeSocket.last().drop();

      const first = settle(client.message("S1", "ahoj"));
      mock.timers.tick(10);
      const reconnecting = FakeSocket.last();
      assert.equal(FakeSocket.instances.length, 2);

      mock.timers.tick(30_000);
      await flush();
      assert.equal(first.done, true);
      assert.match(String(first.error), /request_timeout/);
      assert.equal(errorCode(first.error), "REQUEST_TIMEOUT");

      reconnecting.open();
      assert.deepEqual(FakeSocket.allSent("message"), []);

      const resend = settle(client.message("S1", "ahoj"));
      const sent = FakeSocket.allSent("message");
      assert.equal(sent.length, 1);
      reconnecting.reply(sent[0].id);
      await flush();
      assert.deepEqual(resend, { done: true, error: null });
      assert.equal(FakeSocket.allSent("message").length, 1);
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it("a message in flight when the connection drops rejects at once and is not sent again", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const client = fakeClient();
      FakeSocket.last().open();
      const inFlight = settle(client.message("S1", "ahoj"));
      assert.equal(FakeSocket.allSent("message").length, 1);

      FakeSocket.last().drop();
      await flush();
      assert.equal(inFlight.done, true);
      assert.match(String(inFlight.error), /disconnected/);
      assert.equal(errorCode(inFlight.error), "DISCONNECTED");

      mock.timers.tick(10);
      FakeSocket.last().open();
      mock.timers.tick(60_000);
      await flush();
      assert.equal(FakeSocket.allSent("message").length, 1);
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it("a subscribe that finishes after a long outage resolves without an error, subscribing once per connection", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const client = fakeClient();
      // Subscribed before the first open: nothing goes out until it opens.
      const load = settle(client.subscribe("S1", 0));
      assert.deepEqual(FakeSocket.allSent("subscribe"), []);
      FakeSocket.last().open();
      assert.equal(FakeSocket.allSent("subscribe").length, 1);

      // The connection drops before the reply and stays down past the
      // request timeout.
      FakeSocket.last().drop();
      mock.timers.tick(10);
      mock.timers.tick(120_000);
      await flush();
      assert.equal(load.done, false);

      const reopened = FakeSocket.last();
      reopened.open();
      assert.equal(reopened.sent.filter((f) => f.type === "subscribe").length, 1);
      assert.equal(FakeSocket.allSent("subscribe").length, 2);
      reopened.reply(reopened.sent[0].id);
      await flush();
      assert.deepEqual(load, { done: true, error: null });
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  // A message on the wire may take the server longer than the request
  // timeout (a start waiting for the lifecycle lock, a redelivery waiting
  // for a run to end). Reporting it failed while it is delivered is what
  // made a resend reach the agent twice.
  it("a message on the wire waits past the request timeout for its reply", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const client = fakeClient();
      FakeSocket.last().open();
      const slow = settle(client.message("S1", "ahoj"));
      const sent = FakeSocket.allSent("message");
      assert.equal(sent.length, 1);

      mock.timers.tick(45_000);
      await flush();
      assert.equal(slow.done, false, "not reported failed while the server works on it");

      FakeSocket.last().reply(sent[0].id);
      await flush();
      assert.deepEqual(slow, { done: true, error: null });
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it("a message queued during an outage and flushed by the reconnect waits for its reply", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const client = fakeClient();
      FakeSocket.last().open();
      FakeSocket.last().drop();
      const queued = settle(client.message("S1", "ahoj"));
      mock.timers.tick(10);
      const reopened = FakeSocket.last();
      reopened.open();
      const sent = reopened.sent.filter((f) => f.type === "message");
      assert.equal(sent.length, 1);

      mock.timers.tick(45_000);
      await flush();
      assert.equal(queued.done, false);
      reopened.reply(sent[0].id);
      await flush();
      assert.deepEqual(queued, { done: true, error: null });
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it("an error frame rejects its request with the server's code and params", async () => {
    const client = fakeClient();
    const socket = FakeSocket.last();
    socket.open();
    const req = settle(client.message("S1", "ahoj"));
    const id = FakeSocket.allSent("message")[0]?.id;
    socket.onmessage?.({
      data: JSON.stringify({
        id,
        type: "error",
        payload: { code: "SESSION_NOT_FOUND", message: "session not found", params: { sessionId: "S1" } },
      }),
    });
    await flush();
    assert.ok(req.error instanceof ApiError);
    assert.equal(errorCode(req.error), "SESSION_NOT_FOUND");
    assert.deepEqual((req.error).params, { sessionId: "S1" });
    assert.equal(req.error?.message, "SESSION_NOT_FOUND: session not found");
    client.disconnect();
  });

  it("a timed-out request cancels its own frame on the transport (the Tauri outbox's cancel path)", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const sent: string[] = [];
      const cancelled: string[] = [];
      let status: ((s: "open" | "reconnecting" | "closed") => void) | null = null;
      const noop = () => undefined;
      const transport: Transport = {
        send: (frame) => sent.push(frame.id),
        cancel: (id) => cancelled.push(id),
        onFrame: () => noop,
        onStatus: (cb) => {
          status = cb;
          return noop;
        },
        connect: noop,
        reconnect: noop,
        disconnect: noop,
      };
      const client = createSessionsClient({ transport });
      clients.push(client);
      const reportStatus = (s: "open" | "reconnecting" | "closed") => {
        assert.ok(status, "the client subscribed to transport status");
        status(s);
      };
      reportStatus("open");
      const req = settle(client.interrupt("S1"));
      mock.timers.tick(30_000);
      await flush();
      assert.match(String(req.error), /request_timeout/);
      assert.equal(errorCode(req.error), "REQUEST_TIMEOUT");
      assert.deepEqual(cancelled, sent);
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });
});

// #590: the Tauri transport must never swallow a failed command. A fake host
// stands in for apps/desktop/src/sessions_ws.rs: sessions_connect opens the
// channel (and emits `open`), sessions_send queues a frame and the host
// answers a subscribe, and either can be told to fail the way Rust does
// before the window or the sidecar is registered. Like connect_for_ws, every
// sessions_connect starts a fresh outbox: a frame sent while the socket is
// down waits in the outbox for the next open, and a new sessions_connect
// replaces the outbox, frames included.
describe("sessions-client: the Tauri transport retries a failed command (#590)", () => {
  type Frame = { id?: string; type: string; payload: { session_id?: string; text?: string; after?: number } };

  class FakeTauriHost {
    connected = false;
    // The socket behind the connection is open: a frame goes straight out.
    // Otherwise it waits in the outbox for open() (sessions_ws.rs's loop
    // drains the outbox right after it emits `open`).
    socketOpen = false;
    // Whether sessions_connect opens the socket by itself; off, the test
    // calls open() when the loop would have connected.
    autoOpen = true;
    outbox: Frame[] = [];
    // Errors the next sessions_connect calls reject with, in order.
    connectFailures: Error[] = [];
    // How many of the next sessions_send calls fail and drop the connection.
    sendFailures = 0;
    // While set, sessions_send takes (or refuses) the frame at once, as Rust
    // does, but its answer reaches the webview only when the test calls
    // settleDeferredSends(): the IPC reply racing a reconnect.
    deferSends: "accept" | "reject" | null = null;
    private readonly deferredSends: Array<() => void> = [];
    connectCalls = 0;
    readonly sent: Frame[] = [];
    // Several per event, each unlisten removing its own, as Tauri does.
    private readonly listeners = new Map<string, Set<(ev: { payload: unknown }) => void>>();

    invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "sessions_connect") {
        this.connectCalls += 1;
        const failure = this.connectFailures.shift();
        if (failure) throw failure;
        this.connected = true;
        this.socketOpen = false;
        // The frames waiting for the next open stay (sessions_ws.rs carries
        // the outbox over to the connection that replaces the old one).
        if (this.autoOpen) queueMicrotask(() => this.open());
        return undefined;
      }
      if (cmd === "sessions_send") {
        if (this.deferSends === "reject") {
          return new Promise((_resolve, reject) => {
            this.deferredSends.push(() => reject(new DesktopError("UNKNOWN_DETAIL", "sessions_send: not connected")));
          });
        }
        if (!this.connected || this.sendFailures > 0) {
          this.sendFailures = Math.max(0, this.sendFailures - 1);
          this.connected = false;
          throw new DesktopError("UNKNOWN_DETAIL", "sessions_send: not connected");
        }
        const frame = JSON.parse(String(args?.frame)) as Frame;
        if (this.socketOpen) this.deliver(frame);
        else this.outbox.push(frame);
        if (this.deferSends === "accept") {
          return new Promise((resolve) => {
            this.deferredSends.push(() => resolve(undefined));
          });
        }
        return undefined;
      }
      if (cmd === "sessions_cancel") {
        this.outbox = this.outbox.filter((f) => f.id !== args?.id);
        return undefined;
      }
      return undefined;
    };

    private deliver(frame: Frame): void {
      this.sent.push(frame);
      if (frame.id) {
        queueMicrotask(() => this.emit("session-event", { frame: { id: frame.id, type: "reply", payload: { ok: true } } }));
      }
    }

    // The loop connected: `open`, then the outbox goes out.
    open(): void {
      this.socketOpen = true;
      this.emit("session-connection", { status: "open" });
      for (const frame of this.outbox.splice(0)) this.deliver(frame);
    }

    // The socket died; the loop is backing off before its next attempt.
    drop(): void {
      this.socketOpen = false;
      this.emit("session-connection", { status: "reconnecting" });
    }

    // The held-back sessions_send answers reach the webview now, in order.
    settleDeferredSends(): void {
      for (const settle of this.deferredSends.splice(0)) settle();
    }

    listen = async <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
      const set = this.listeners.get(event) ?? new Set();
      this.listeners.set(event, set);
      const listener = cb as (ev: { payload: unknown }) => void;
      set.add(listener);
      return () => set.delete(listener);
    };

    emit(event: string, payload: unknown): void {
      for (const cb of this.listeners.get(event) ?? []) cb({ payload });
    }

    subscribes(sessionId: string): Frame[] {
      return this.sent.filter((f) => f.type === "subscribe" && f.payload.session_id === sessionId);
    }
  }

  function clientOn(host: FakeTauriHost, minBackoffMs = 1) {
    const transport = createTauriTransport({ invoke: host.invoke, listen: host.listen, minBackoffMs, maxBackoffMs: minBackoffMs });
    const client = createSessionsClient({ transport, autoConnect: false });
    clients.push(client);
    return client;
  }

  function nextStatus(client: ReturnType<typeof createSessionsClient>, wanted: ConnectionStatus) {
    return new Promise<unknown>((resolve) => {
      const off = client.onConnectionStatus((status, error) => {
        if (status !== wanted) return;
        off();
        resolve(error);
      });
    });
  }

  it("sessions_connect rejecting goes to reconnecting with its reason, and the retry sends the waiting subscribe", async () => {
    const host = new FakeTauriHost();
    host.connectFailures.push(new DesktopError("DESKTOP_BACKEND_NOT_READY", "backend not ready"));
    const client = clientOn(host);
    const failed = nextStatus(client, "reconnecting");
    const opened = nextStatus(client, "open");
    // Asked for before the channel exists, as SessionChat does at start-up.
    const loaded = client.subscribe("S1", 0);
    client.connect();

    // The first reconnecting is the client's own on connect(); the one
    // carrying the rejection follows.
    let reason = await failed;
    if (reason === undefined) reason = await nextStatus(client, "reconnecting");
    assert.equal(errorCode(reason), "DESKTOP_BACKEND_NOT_READY");
    assert.equal(errorCode(client.connectionState().error), "DESKTOP_BACKEND_NOT_READY");

    await opened;
    await loaded;
    assert.equal(host.connectCalls, 2);
    assert.equal(host.subscribes("S1").length, 1);
    assert.equal(client.connectionState().status, "open");
    assert.equal(client.connectionState().error, undefined);
    client.disconnect();
  });

  it("sessions_send rejecting a subscribe repeats the subscribe after the next open instead of losing it", async () => {
    const host = new FakeTauriHost();
    const client = clientOn(host);
    const opened = nextStatus(client, "open");
    client.connect();
    await opened;

    host.sendFailures = 1;
    const lost = nextStatus(client, "reconnecting");
    const reopened = nextStatus(client, "open");
    const loaded = client.subscribe("S1", 0);
    const reason = await lost;
    assert.ok(reason instanceof DesktopError);

    await reopened;
    await loaded;
    assert.equal(host.connectCalls, 2, "sessions_connect retried after the failed send");
    // The failed frame was cancelled, not flushed alongside the resubscribe.
    assert.equal(host.subscribes("S1").length, 1);
    client.disconnect();
  });

  it("a send rejected after the client already reported its request lost is not held for the next open", async () => {
    const host = new FakeTauriHost();
    const client = clientOn(host);
    client.connect();
    await nextStatus(client, "open");

    // Two messages in flight; both sessions_send reject. The first rejection
    // takes the channel down, which reports both requests as lost and
    // cancels both frames; the second rejection arrives for a frame that is
    // already cancelled.
    host.sendFailures = 2;
    const reopened = nextStatus(client, "open");
    const results = await Promise.allSettled([client.message("S1", "first"), client.message("S2", "second")]);
    assert.deepEqual(
      results.map((r) => (r.status === "rejected" ? errorCode(r.reason) : "fulfilled")),
      ["DISCONNECTED", "DISCONNECTED"],
    );

    await reopened;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.connectCalls, 2, "sessions_connect retried after the failed sends");
    // Neither message reaches the server after the caller was told it failed:
    // a resend by the user must not execute the action twice.
    assert.deepEqual(
      host.sent.filter((f) => f.type === "message").map((f) => f.payload.session_id),
      [],
    );
    client.disconnect();
  });

  it("reconnect() retries at once instead of waiting out the backoff", async () => {
    const host = new FakeTauriHost();
    host.connectFailures.push(new DesktopError("DESKTOP_NOT_WORKSPACE_WINDOW", "not a workspace window"));
    // A backoff no test would wait out: only reconnect() can open it.
    const client = clientOn(host, 3_600_000);
    const opened = nextStatus(client, "open");
    const failed = new Promise<void>((resolve) => {
      const off = client.onConnectionStatus((_status, error) => {
        if (error === undefined) return;
        off();
        resolve();
      });
    });
    client.connect();
    await failed;
    client.reconnect();
    await opened;
    assert.equal(host.connectCalls, 2);
    client.disconnect();
    assert.equal(client.connectionState().status, "closed");
  });

  // Review of #580: a message sent while Rust is reconnecting waits in its
  // outbox; the Reconnect button's sessions_connect replaced that outbox and
  // the message with it, and the open that followed took the message's
  // timeout away, so its promise never settled and the composer stayed
  // disabled.
  it("a message sent during the outage goes out on the connection reconnect() opens", async () => {
    const host = new FakeTauriHost();
    const client = clientOn(host, 3_600_000);
    client.connect();
    await nextStatus(client, "open");

    host.drop();
    host.autoOpen = false;
    const sent = client.message("S1", "hello");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(host.outbox.map((f) => f.type), ["message"], "the frame waits in Rust's outbox for the next open");

    client.reconnect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.connectCalls, 2);
    host.open();
    await sent;
    assert.deepEqual(
      host.sent.filter((f) => f.type === "message").map((f) => f.payload.text),
      ["hello"],
    );
    client.disconnect();
  });

  it("a message that timed out during the outage is not sent by the connection reconnect() opens", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const host = new FakeTauriHost();
      const client = clientOn(host, 3_600_000);
      client.connect();
      await nextStatus(client, "open");

      host.drop();
      host.autoOpen = false;
      const sent = client.message("S1", "hello");
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(30_000);
      await assert.rejects(sent, (e: Error) => errorCode(e) === "REQUEST_TIMEOUT");
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(host.outbox, [], "the timed-out frame was cancelled out of the outbox");

      client.reconnect();
      await new Promise((resolve) => setImmediate(resolve));
      host.open();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(host.connectCalls, 2);
      assert.deepEqual(host.sent.filter((f) => f.type === "message"), []);
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  // Review of #580 (round 3): Rust had taken the message into its outbox,
  // but the sessions_send answer saying so was still on its way when the
  // Reconnect button's sessions_connect ran. The outbox is Rust's to carry
  // over; the webview's late answer must change nothing.
  it("a message Rust took during the outage goes out on reconnect()'s connection even when its sessions_send answers after the connect", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const host = new FakeTauriHost();
      const client = clientOn(host, 3_600_000);
      client.connect();
      await nextStatus(client, "open");

      host.drop();
      host.autoOpen = false;
      host.deferSends = "accept";
      const sent = client.message("S1", "hello");
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(host.outbox.map((f) => f.type), ["message"], "Rust took the frame into its outbox");

      client.reconnect();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(host.connectCalls, 2);
      host.deferSends = null;
      // The old send's answer arrives after the new connection exists.
      host.settleDeferredSends();
      await new Promise((resolve) => setImmediate(resolve));
      host.open();
      await new Promise((resolve) => setImmediate(resolve));
      // Nothing is left waiting for a timeout: the message is on the wire
      // and its reply settles it.
      mock.timers.tick(60_000);
      await sent;
      assert.deepEqual(
        host.sent.filter((f) => f.type === "message").map((f) => f.payload.text),
        ["hello"],
      );
      assert.equal(client.connectionState().status, "open");
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  // Review of #580 (round 3): the socket dropped while a sessions_send was
  // unanswered, so the client reported that message lost and cancelled it;
  // then Reconnect opened a healthy connection. The late rejection of the
  // cancelled send is nobody's business: it must not take the new connection
  // down, reject the requests on it, or open yet another one.
  it("a late rejection of a sessions_send the client already cancelled leaves the new connection alone", async () => {
    const host = new FakeTauriHost();
    // A 1 ms backoff: a retry the late rejection wrongly scheduled shows up
    // as a third sessions_connect right away.
    const client = clientOn(host);
    client.connect();
    await nextStatus(client, "open");

    host.deferSends = "reject";
    const old = client.message("S1", "old");
    await new Promise((resolve) => setImmediate(resolve));
    host.deferSends = null;
    host.drop();
    await assert.rejects(old, (e: Error) => errorCode(e) === "DISCONNECTED");

    client.reconnect();
    await nextStatus(client, "open");
    assert.equal(host.connectCalls, 2);
    const fresh = client.message("S1", "new");
    await fresh;

    const statuses: ConnectionStatus[] = [];
    client.onConnectionStatus((status) => statuses.push(status));
    host.settleDeferredSends();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(statuses, [], "the late rejection changed no status");
    assert.equal(client.connectionState().status, "open");
    assert.equal(host.connectCalls, 2, "no third sessions_connect");
    await client.message("S1", "after");
    assert.deepEqual(
      host.sent.filter((f) => f.type === "message").map((f) => f.payload.text),
      ["new", "after"],
    );
    client.disconnect();
  });

  it("a superseded connect (StrictMode's mount, unmount, mount) leaves one pair of listeners and one subscribe", async () => {
    const host = new FakeTauriHost();
    const transport = createTauriTransport({ invoke: host.invoke, listen: host.listen, minBackoffMs: 1, maxBackoffMs: 1 });
    const client = createSessionsClient({ transport, autoConnect: false });
    clients.push(client);
    const events: number[] = [];
    client.onEvents("S1", (batch) => events.push(...batch.map((e) => e.seq)));
    client.connect();
    client.disconnect();
    const opened = nextStatus(client, "open");
    client.connect();
    await opened;
    await client.subscribe("S1", 0);
    host.emit("session-event", { frame: { type: "events", payload: { session_id: "S1", events: [{ kind: "x", payload: {}, seq: 1 }] } } });
    assert.deepEqual(events, [1]);
    assert.equal(host.subscribes("S1").length, 1);
    client.disconnect();
  });
});

// #590 review: Rust replaces its socket on every sessions_connect, and the
// replaced socket takes its subscriptions with it. This host keeps one
// socket per sessions_connect, as sessions_ws.rs does; the replaced loop
// says nothing (the worst case), so only the client can notice.
describe("sessions-client: the Tauri transport never replaces a live socket by accident (#590)", () => {
  type Frame = { id?: string; type: string; payload: { session_id?: string } };
  const flushAll = () => new Promise((resolve) => setImmediate(resolve));

  class ReplacingTauriHost {
    connectCalls = 0;
    // Subscriptions per socket; the last one is the live socket.
    readonly sockets: string[][] = [];
    private readonly listeners = new Map<string, Set<(ev: { payload: unknown }) => void>>();

    invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "sessions_connect") {
        this.connectCalls += 1;
        this.sockets.push([]);
        queueMicrotask(() => this.emit("session-connection", { status: "open" }));
        return undefined;
      }
      if (cmd === "sessions_send") {
        const live = this.sockets[this.sockets.length - 1];
        if (!live) throw new DesktopError("UNKNOWN_DETAIL", "sessions_send: not connected");
        const frame = JSON.parse(String(args?.frame)) as Frame;
        if (frame.type === "subscribe" && frame.payload.session_id) live.push(frame.payload.session_id);
        if (frame.id) {
          queueMicrotask(() => this.emit("session-event", { frame: { id: frame.id, type: "reply", payload: { ok: true } } }));
        }
      }
      return undefined;
    };

    listen = async <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
      const set = this.listeners.get(event) ?? new Set();
      this.listeners.set(event, set);
      const listener = cb as (ev: { payload: unknown }) => void;
      set.add(listener);
      return () => set.delete(listener);
    };

    emit(event: string, payload: unknown): void {
      for (const cb of this.listeners.get(event) ?? []) cb({ payload });
    }

    live(): string[] | undefined {
      return this.sockets[this.sockets.length - 1];
    }
  }

  function clientOn(host: ReplacingTauriHost) {
    const transport = createTauriTransport({ invoke: host.invoke, listen: host.listen, minBackoffMs: 1, maxBackoffMs: 1 });
    const client = createSessionsClient({ transport, autoConnect: false });
    clients.push(client);
    return client;
  }

  it("a send that fails while sessions_connect is in flight waits for it instead of connecting again", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const host = new ReplacingTauriHost();
      const client = clientOn(host);
      client.connect();
      // A thread switch while the channel is still being opened.
      client.unsubscribe("OLD");
      await client.subscribe("S1", 0);
      // Any retry the failed unsubscribe scheduled is due now.
      mock.timers.tick(1_000);
      await flushAll();
      assert.equal(host.connectCalls, 1);
      assert.deepEqual(host.live(), ["S1"]);
      assert.equal(client.connectionState().status, "open");
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it("reconnect() while open keeps the live socket", async () => {
    const host = new ReplacingTauriHost();
    const client = clientOn(host);
    client.connect();
    await client.subscribe("S1", 0);
    client.reconnect();
    await flushAll();
    assert.equal(host.connectCalls, 1);
    assert.deepEqual(host.live(), ["S1"]);
    client.disconnect();
  });

  it("an open while open is a new socket and gets every subscription again", async () => {
    const host = new ReplacingTauriHost();
    const client = clientOn(host);
    client.connect();
    await client.subscribe("S1", 0);
    // Rust replaced the socket (a sessions_connect from elsewhere) and the
    // new loop reports open.
    host.sockets.push([]);
    host.emit("session-connection", { status: "open" });
    await flushAll();
    assert.deepEqual(host.live(), ["S1"]);
    assert.equal(client.connectionState().status, "open");
    client.disconnect();
  });
});

describe("live-channel: when the chat says the channel is down (#590)", () => {
  it("a channel out of open counts as down only after the grace period", () => {
    const since = 10_000;
    assert.equal(liveChannelDown({ status: "reconnecting", since }, since + 2_999, 3_000), false);
    assert.equal(liveChannelDown({ status: "reconnecting", since }, since + 3_000, 3_000), true);
    assert.equal(liveChannelDown({ status: "closed", since }, since + 5_000, 3_000), true);
    assert.equal(liveChannelDown({ status: "open", since }, since + 60_000, 3_000), false);
  });

  it("the wait until down is null while open and never negative", () => {
    assert.equal(msUntilLiveChannelDown({ status: "open", since: 0 }, 5_000, 3_000), null);
    assert.equal(msUntilLiveChannelDown({ status: "reconnecting", since: 0 }, 1_000, 3_000), 2_000);
    assert.equal(msUntilLiveChannelDown({ status: "reconnecting", since: 0 }, 9_000, 3_000), 0);
  });
});

// The change feed (client traffic contract, rule 3): a node_changed frame
// lands on the window's node-change bus (lib/node-changes.ts).
describe("sessions-client: node_changed frames", () => {
  it("hands a node_changed frame to the node-change bus", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const heard: NodeChangeBatch[] = [];
    const off = onNodeChanges((batch) => heard.push(batch));
    const statuses: string[] = [];
    client.onConnectionStatus((s) => statuses.push(s));
    await waitUntil(() => statuses.includes("open"));
    server.broadcast({ type: "node_changed", payload: { changes: [{ node_id: "N1", kind: "files" }], reset: false } });
    await waitUntil(() => heard.length === 1);
    assert.deepEqual(heard[0], { changes: [{ node_id: "N1", kind: "files" }], reset: false });
    off();
    client.disconnect();
  });
});

// A gap in the live channel (sleep, a sidecar restart, the host replacing
// its socket) may have dropped node_changed frames: a reopen after a loss
// is a reset on the node-change bus, so every surface refetches what it
// shows once instead of waiting out the 60 s fallbacks.
describe("sessions-client: a reopened channel resets the node-change bus", () => {
  it("emits a reset on reopen after a dropped connection, not on the first open", async () => {
    const server = await fakeServer();
    const transport = testTransport(server);
    const client = createSessionsClient({ transport });
    clients.push(client);
    const heard: NodeChangeBatch[] = [];
    const off = onNodeChanges((batch) => heard.push(batch));
    const statuses: string[] = [];
    client.onConnectionStatus((s) => statuses.push(s));
    await waitUntil(() => statuses.includes("open"));
    assert.deepEqual(heard, [], "the first open is not a reset");
    server.dropAllConnections();
    await waitUntil(() => statuses.filter((s) => s === "open").length === 2, 5000);
    await waitUntil(() => heard.length === 1);
    assert.deepEqual(heard[0], { changes: [], reset: true });
    off();
    client.disconnect();
  });
});
