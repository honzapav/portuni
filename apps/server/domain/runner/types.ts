// Canonical event model for the runner batch (docs/superpowers/specs/
// 2026-09-12-runner-and-session-design.md, "Events"). session_events is the
// record the chat renders from after a reload -- streamed text deltas
// (DeltaFrame, defined by the live-channel issue) never persist. This file
// grows the RunnerAdapter/RunHandle/RunStart interface as later runner-batch
// issues land (#318 adds them); for now it holds only what the storage layer
// (store.ts) needs to type and cap event payloads.

import type {
  RunnerCapabilitiesInfo,
  RunnerContextBreakdownInfo,
  SessionMcpLoginError,
  SessionMcpOrigin,
  SessionMcpStatus,
} from "../../shared/api-types.js";
import type { ModelDescriptionCode } from "../../shared/chat-event-codes.js";
import type { CanonicalEvent, QuestionDecision } from "../../shared/session-events.js";

// The event types themselves live in shared/session-events.ts so the web
// types the same union; re-exported here for every server import.
export type {
  RunEndReason,
  ToolCallCategory,
  QuestionDecision,
  CanonicalEvent,
} from "../../shared/session-events.js";

// Streamed text, never persisted (rule 3: "Events are the record; deltas
// are not"). Carried only on the live channel (the WebSocket issue).
// `channel` says which persisted event this delta is a live preview of --
// "text" builds up towards an assistant_message, "reasoning" towards a
// reasoning event -- so a client can buffer and render the two separately.
export interface DeltaFrame {
  type: "delta";
  run_id: string;
  channel: "text" | "reasoning";
  text: string;
}

// --- Runner interface (spec: "Runner interface") -------------------------
// The contract every adapter (adapters/claude.ts, adapters/fake.ts, and
// later Codex/OpenCode) implements, and the shape session-runtime.ts drives
// them through. Deliberately free of any SDK type -- an adapter translates
// its own provider's shapes into this one, not the other way around.

// "default" enforces the write tiers and asks before an mcp__portuni__
// portuni_expand_scope call (permissions.ts); "auto" allows scope expansion
// without asking -- everything else (write tiers, AskUserQuestion,
// ExitPlanMode) is unaffected by the policy.
export type PermissionPolicy = "default" | "auto";

// Reasoning effort (#375, phase 4 of docs/superpowers/specs/2026-09-15-
// task-surface-design.md): mirrors @anthropic-ai/claude-agent-sdk's own
// EffortLevel exactly, duplicated here (not imported) so this adapter-
// agnostic types file has no dependency on a specific runner's SDK package
// -- the Claude adapter is the only one that currently reads it.
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export interface RunnerAvailability {
  installed: boolean;
  version: string | null;
  logged_in: boolean;
  instances_supported: boolean;
}

// #376: one entry in a runner's model picker (GET /runners/:runner/models).
// `id` is what a caller sends back as `model` on POST/PATCH /sessions.
export interface RunnerModel {
  id: string;
  displayName: string;
  // The provider's own text; empty when description_code is set (#532).
  description: string;
  description_code?: ModelDescriptionCode;
  supportsEffort: boolean;
  effortLevels: readonly EffortLevel[];
  // The full model id an alias row stands for ("default" -> the account's
  // default model), when the provider says so.
  resolvedModel?: string;
}

// What a thread runs on when it names no model or effort of its own, and
// where that value comes from (GET /runners/:runner/defaults). `detail`
// names the environment variable or the settings file (null for
// "managed": the SDK names no file for the policy tier); `value`
// is null when the runner cannot tell. "organization" is the effort the
// organization's default gave a run of this account on the model.
export type DefaultModelSource = "instance" | "env" | "settings" | "managed" | "account";
export type DefaultEffortSource = "instance" | "env" | "settings" | "managed" | "organization" | "model";
export interface RunnerDefaults {
  model: { value: string | null; source: DefaultModelSource; detail: string | null };
  effort: { value: EffortLevel | null; source: DefaultEffortSource; detail: string | null };
}

export interface RunnerDefaultsInput {
  // The thread's own model; the effort default is the one of the model the
  // thread runs on. null means the default model.
  model: string | null;
  instanceEnv: Readonly<Record<string, string>>;
  instanceDefaults: { model?: string; effort?: EffortLevel } | null;
}

// What an instance of the runner offers without running a turn (GET
// /runners/:runner/capabilities); the wire shape is the shared one.
export type RunnerCapabilities = RunnerCapabilitiesInfo;

export type RunnerContextBreakdown = RunnerContextBreakdownInfo;

// One MCP server as a runner reports it (the panel's row without its
// derived `can_login`). `remote`: a transport the runner can sign in to.
export interface RunnerMcpServer {
  name: string;
  origin: SessionMcpOrigin;
  status: SessionMcpStatus;
  error: string | null;
  managed: boolean;
  remote: boolean;
}
export type RunnerMcpServerAction = "reconnect" | "enable" | "disable";
// `next_start`: the sign-in finishes outside the runner (a claude.ai
// connector) and a running process does not take it over.
export type RunnerMcpLoginResult =
  | { ok: true; next_start: boolean }
  | { ok: false; error: SessionMcpLoginError | "cancelled" };

export interface RunStart {
  sessionId: string;
  runId: string;
  cwd: string;
  // First user message on a fresh run; null on a resume (the conversation
  // already has the context).
  brief: string | null;
  resume: null | { agentSessionId: string; at?: string };
  // Appended to the runner's own system prompt.
  orientation: string;
  instance: { id: string | null; env: Record<string, string> };
  // headers always carries X-Portuni-Spawn-Id: <sessionId> so the runner's
  // MCP handshake binds to the session row the runtime already created
  // (the REST/MCP issue makes the transport honour it).
  mcp: { url: string; token: string; homeNodeId: string; headers: Record<string, string> };
  policy: PermissionPolicy;
  // permissions.ts's decidePermission needs these to classify a write tool's
  // target path (classifyWrite) -- provision.ts/provision-central.ts already
  // compute both, they just weren't threaded onto RunStart until the Claude
  // adapter (#324) needed them.
  portuniRoot: string;
  mirrors: readonly string[];
  // #375: resolved once by session-runtime.ts (the thread's own value, else
  // the runner instance's defaults, else unset) -- the adapter never reads
  // config itself. null means "the runner's own default", not "off".
  model: string | null;
  effort: EffortLevel | null;
}

// #489: what send() throws when the run behind the handle is over or in
// teardown. Pushing the message into a prompt stream nobody reads any more
// would drop it silently -- the message is already in the chat by then, so
// the runtime has to learn that this run never got it and deliver it to the
// next one instead.
export class RunEndedError extends Error {
  constructor(message = "the run has ended") {
    super(message);
    this.name = "RunEndedError";
  }
}

export function isRunEndedError(e: unknown): boolean {
  return e instanceof RunEndedError || (e instanceof Error && e.name === "RunEndedError");
}

export interface RunHandle {
  // Next user message (queued mid-turn if the runner is still working).
  // Throws RunEndedError when the run is already over or tearing down --
  // never drops the message silently (#489).
  send(text: string): Promise<void>;
  answer(requestId: string, decision: QuestionDecision): Promise<void>;
  interrupt(): Promise<void>;
  // Graceful end of the run's process.
  close(): Promise<void>;
  // #375: changes the model on the LIVE query, no restart -- the one
  // setting the SDK allows to change mid-run. null resets to the runner's
  // own default. Reasoning effort has no equivalent live setter (SDK
  // limitation); it only ever applies from the next run.
  setModel(model: string | null): Promise<void>;
  // What the live run's context holds by category, read without a model
  // turn. A runner without it cannot tell.
  contextUsage?(): Promise<RunnerContextBreakdown>;
  // The MCP servers the live run loads and their state, read without a
  // model turn. A runner without it cannot tell.
  mcpServers?(): Promise<RunnerMcpServer[]>;
  // Reconnects, enables or disables one of the live run's MCP servers for
  // this run only. Refuses a managed server.
  setMcpServer?(name: string, action: RunnerMcpServerAction): Promise<void>;
  agentSessionId(): string | null;
  // The runner's own child process id, or null when the adapter has none
  // (the fake adapter, or a real one that hasn't captured it yet) -- the
  // pid-file boot sweep (#325) uses this to notice and clean up a run whose
  // process outlived the sidecar that started it.
  pid(): number | null;
}

export type EventSink = (event: CanonicalEvent | DeltaFrame) => void;

export interface RunnerAdapter {
  // e.g. "claude", "fake" -- string rather than a literal union so the
  // registry (a later issue) can hold a heterogeneous set of adapters.
  id: string;
  detect(): Promise<RunnerAvailability>;
  start(run: RunStart, sink: EventSink): Promise<RunHandle>;
  // #376: the picker's list. Never starts a process just to build it --
  // an adapter that hasn't run anything yet in this process returns a
  // documented fallback (aliases plus free text) rather than throwing or
  // blocking.
  // `instanceEnv` names the account (an instance can log in to another
  // one): its own list when the adapter has one, else the fallback.
  models(input?: { instanceEnv: Readonly<Record<string, string>> }): Promise<RunnerModel[]>;
  // The defaults a thread without its own model/effort runs on. Unlike
  // models(), this may start the runner once to ask for its list: the
  // account's default model is known only to the runner itself.
  defaults?(input: RunnerDefaultsInput): Promise<RunnerDefaults>;
  // The instance's slash commands, skills, account and plan limits, read
  // without a model turn (it may start the runner to ask). A runner without
  // it offers no commands.
  // `maxAgeMs` asks for an answer no older than that (the context ring's
  // panel shows the plan limits as they are now); left out, a cached
  // answer may be served while a fresh one is read.
  capabilities?(input: { instanceEnv: Readonly<Record<string, string>>; maxAgeMs?: number }): Promise<RunnerCapabilities>;
  // The MCP servers the instance's profile configures, each checked by the
  // runner (it connects to them), without a live run. `cwd` is the
  // thread's folder: the servers the profile configures for that folder
  // alone are listed too. The runner never starts a server for the
  // listing from the folder's own content (a project `.mcp.json`).
  listMcpServers?(input: { instanceEnv: Readonly<Record<string, string>>; cwd?: string }): Promise<RunnerMcpServer[]>;
  // Signs the instance's profile in to one MCP server: the runner opens
  // the browser and waits for the user. Resolves when the runner is done;
  // `signal` ends it early (the result is then `cancelled`).
  loginMcpServer?(input: {
    instanceEnv: Readonly<Record<string, string>>;
    name: string;
    signal: AbortSignal;
    // The thread's folder, as for listMcpServers: a server the profile
    // configures for it alone is signed in to there.
    cwd?: string;
  }): Promise<RunnerMcpLoginResult>;
}
