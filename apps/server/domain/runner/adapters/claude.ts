// Claude Code adapter over @anthropic-ai/claude-agent-sdk (spec: "Claude
// adapter"). `query`/`exec` are constructor-injected so tests run against a
// scripted fake SDK instead of a real, logged-in CLI (the container has
// neither); production callers (registry.ts) use the real SDK function and
// node:child_process.execFile.
//
// Streaming-input mode throughout (spec: "this is what makes interrupt(),
// queued messages and answer() possible"): the prompt passed to query() is
// an async iterable this module feeds via a small push queue, never a plain
// string, even for a brief-only fresh run.

import { execFile as nodeExecFile, type ExecFileOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "node:path";
import { query as sdkQuery, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type {
  ElicitationRequest,
  ElicitationResult,
  HookInput,
  HookJSONOutput,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { isPortuniEnvKey } from "../../../shared/runner-env.js";
import type { ChatEventParams, DenyCode, RunErrorCode } from "../../../shared/chat-event-codes.js";
import { askUserQuestionAnswers, decidePermission } from "../permissions.js";
import { isProcessAlive } from "../process-liveness.js";
import {
  type ClaudeUserSettings,
  type ResolveClaudeDefaultsInput,
  claudeEffortIsLearnable,
  resolveClaudeDefaults,
} from "../claude-defaults.js";
import {
  capabilityAccount,
  capabilityCommands,
  capabilityLimits,
  contextBreakdown,
  type ClaudeInitCommands,
} from "../claude-capabilities.js";
import {
  folderMcpServers,
  liveMcpServers,
  mcpLoginCommand,
  mcpLoginOutcome,
  parseClaudeMcpList,
  PORTUNI_MCP_SERVER,
} from "../claude-mcp.js";
import { createMcpProfileLedger, type McpProfileLedger } from "../claude-mcp-profile.js";
import { resolveRunnerDataDir } from "../data-dir.js";
import { EFFORT_LEVELS, RunEndedError } from "../types.js";
import type {
  CanonicalEvent,
  EventSink,
  QuestionDecision,
  RunEndReason,
  RunHandle,
  RunStart,
  RunnerAdapter,
  RunnerAvailability,
  RunnerCapabilities,
  RunnerContextBreakdown,
  RunnerDefaults,
  RunnerMcpLoginResult,
  RunnerMcpServer,
  RunnerMcpServerAction,
  RunnerDefaultsInput,
  RunnerModel,
  EffortLevel,
  ToolCallCategory,
} from "../types.js";

// #376: before this process has ever run a live query, there is nothing to
// ask supportedModels() -- and starting a throwaway process just to build a
// picker is explicitly ruled out (defaults() is the one caller that probes:
// the account's default model is known only to the CLI). These are the documented aliases the SDK
// accepts as a bare `model` string; "sonnet" first since it's the sensible
// everyday default. Effort support is left false/[] here (deliberately
// conservative -- the real per-model answer only exists once
// supportedModels() has actually answered).
// #532: the description is a code the web renders; a list the provider
// answered carries the provider's own text instead.
const CLAUDE_ALIAS_MODELS: readonly RunnerModel[] = [
  { id: "sonnet", displayName: "Sonnet", description: "", description_code: "balanced", supportsEffort: false, effortLevels: [] },
  { id: "opus", displayName: "Opus", description: "", description_code: "most_capable", supportsEffort: false, effortLevels: [] },
  { id: "haiku", displayName: "Haiku", description: "", description_code: "fastest", supportsEffort: false, effortLevels: [] },
];

// #532: what the agent reads as the tool result of a call the runner denied
// on its own (always English); the chat renders the code instead.
const DENY_MESSAGES = {
  connector_disabled: "This connector is disabled for the run: use the portuni server (mcp__portuni__*).",
  run_ended: "The run ended before an answer arrived.",
  turn_stopped: "The turn was stopped before an answer arrived.",
  denied_by_user: "Denied by the user.",
  not_answered: "The user did not answer the question.",
} as const satisfies Partial<Record<DenyCode, string>>;
type RunnerDenyCode = keyof typeof DENY_MESSAGES;

const DETECT_TIMEOUT_MS = 5_000;
const DEFAULT_CLOSE_POLL_INTERVAL_MS = 500;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;
// close()'s escalation (spec, "Process lifecycle": end stdin, 2 s, SIGTERM,
// 5 s, SIGKILL) -- how long the child gets to finish on its own after its
// prompt stream ends, then after SIGTERM, before the next step.
const DEFAULT_CLOSE_GRACE_MS = 2_000;
const DEFAULT_CLOSE_TERM_MS = 5_000;

// The one execFile form the adapter calls: options and a string callback.
type ExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;
type SdkQuery = typeof sdkQuery;
// The spawn form `claude mcp login` is started with.
type SpawnLogin = (
  file: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; detached: boolean; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcess;

// How long `claude mcp list` may take: it connects to every server.
const DEFAULT_MCP_LIST_TIMEOUT_MS = 60_000;
// How long a sign-in may wait for the user in the browser.
const DEFAULT_MCP_LOGIN_TIMEOUT_MS = 10 * 60_000;
// What of a sign-in's terminal output is kept to read its outcome.
const MCP_LOGIN_OUTPUT_LIMIT = 64 * 1024;
// Environment a sign-in needs on top of the run's to open the browser on
// a Linux desktop.
const BROWSER_ENV_KEYS = ["BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export interface CreateClaudeAdapterDeps {
  query?: SdkQuery;
  exec?: ExecFile;
  // Where the `claude` binary is; defaults to `resolveClaudeExecutable`.
  resolveExecutable?: () => Promise<string | null>;
  // Test-only overrides for close()/interrupt()'s "the pid is already dead"
  // safety net -- production leaves these at their 500ms/10s defaults.
  closePollIntervalMs?: number;
  closeTimeoutMs?: number;
  closeGraceMs?: number;
  closeTermMs?: number;
  // Clock for the reasoning duration; tests inject a fake.
  now?: () => number;
  // Origins of this Portuni, for switching off inherited claude.ai
  // connectors to it; defaults to PORTUNI_CENTRAL_URL / PORTUNI_PUBLIC_URL.
  portuniOrigins?: () => string[];
  // Reads a Claude Code settings file for defaults(); null when it is
  // missing or not JSON. Tests inject the file's content.
  readSettings?: (path: string) => Promise<ClaudeUserSettings | null>;
  // Reads the managed (policy) settings tier for defaults(); null when
  // none applies. Tests inject it.
  readManagedSettings?: () => Promise<{ settings: ClaudeUserSettings } | null>;
  // How long defaults() waits for the runner's list before answering
  // without it.
  modelsProbeTimeoutMs?: number;
  // How long capabilities() serves an account's answer before probing
  // again; tests inject it.
  capabilitiesTtlMs?: number;
  // Working directory for detect()'s `claude --version` / `auth status`;
  // defaults to `detectCwd()`. Tests inject it.
  detectCwd?: () => string;
  // Where detect() reports a failed probe (#645); defaults to console.warn.
  // Tests inject it.
  warn?: (line: string) => void;
  // Starts `claude mcp login`; tests inject a fake CLI.
  spawnLogin?: SpawnLogin;
  // The platform the sign-in's terminal wrapper is chosen for.
  platform?: NodeJS.Platform;
  mcpListTimeoutMs?: number;
  mcpLoginTimeoutMs?: number;
  // Where panel switches of the profile are snapshotted and undone;
  // by default a ledger file in the runner data dir.
  mcpProfileLedger?: McpProfileLedger;
}

// #644: detect() never inherits this process's working directory. The
// desktop sidecar starts inside the app bundle, which an updater install
// deletes while the app is still running; `claude auth status` then exits 1
// ("The current directory no longer exists") and the device reads as logged
// out until a restart. The home directory outlives any bundle swap.
function detectCwd(): string {
  return homedir() || process.env.HOME || tmpdir();
}

const DEFAULT_MODELS_PROBE_TIMEOUT_MS = 20_000;
// How long an account's capabilities answer is served before the next read
// probes again (the read still answers at once, with the older list).
const DEFAULT_CAPABILITIES_TTL_MS = 10 * 60_000;

async function readSettingsFile(path: string): Promise<ClaudeUserSettings | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// The managed tier through the SDK's own merge engine, without starting the
// CLI: no user, project or local file, so what is left is the policy tier
// (managed-settings.json, MDM, the remote-cached settings). The remote
// cache is read from the default config dir, whatever an instance's
// CLAUDE_CONFIG_DIR says: the SDK reads it from this process's env.
async function readManagedSettingsTier(): Promise<{ settings: ClaudeUserSettings } | null> {
  try {
    const resolved = await resolveSettings({ settingSources: [], cwd: process.env.HOME ?? process.cwd() });
    if (!resolved.sources.some((s) => s.source === "managed")) return null;
    return { settings: resolved.effective };
  } catch {
    return null;
  }
}

// A model id as the init message names it, without a context-window
// suffix ("claude-opus-5-5[1m]").
function baseModelId(model: unknown): string | null {
  return typeof model === "string" && model !== "" ? model.replace(/\[[^\]]*\]$/, "") : null;
}

function toRunnerModels(list: Awaited<ReturnType<Query["supportedModels"]>>): RunnerModel[] {
  return list.map((m) => ({
    id: m.value,
    displayName: m.displayName,
    description: m.description,
    supportsEffort: m.supportsEffort ?? false,
    effortLevels: m.supportedEffortLevels ?? [],
    ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
  }));
}

// `signal` lets a caller cancel a still-pending sleep the instant it no
// longer cares about the result -- used by close()/interrupt() to tear down
// the "losing" branch of a Promise.race against state.endedPromise as soon
// as the race is decided, instead of leaving a timer to fire (and, if
// unref'd, risking it never firing at all once nothing else keeps the event
// loop alive -- exactly what a plain `await` on this function in a test
// depends on).
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

// Resolves once `pid` is confirmed dead, after `timeoutMs` either way, or as
// soon as `signal` aborts -- a safety net for close()/interrupt() not
// hanging forever waiting for the SDK's own iterator to notice a process
// that already exited/crashed. A null pid (not captured yet) can't be
// polled at all, so this just waits out the full timeout as the bound.
export async function waitForPidDeadOrTimeout(
  pid: number | null,
  pollIntervalMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  if (pid === null) {
    await sleep(timeoutMs, signal);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    if (signal?.aborted) return;
    await sleep(Math.min(pollIntervalMs, Math.max(deadline - Date.now(), 0)), signal);
  }
}

// --- Push queue feeding query()'s streaming prompt -------------------------

interface PushQueue<T> {
  push(item: T): void;
  end(): void;
  // #489: a push after this is a message nobody will ever read -- send()
  // asks before pushing so it can refuse instead of dropping it.
  isEnded(): boolean;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}

function createPushQueue<T>(): PushQueue<T> {
  const buffer: T[] = [];
  let waiter: ((r: IteratorResult<T>) => void) | null = null;
  let ended = false;
  return {
    push(item: T): void {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve({ value: item, done: false });
      } else {
        buffer.push(item);
      }
    },
    isEnded(): boolean {
      return ended;
    },
    end(): void {
      if (ended) return;
      ended = true;
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        next(): Promise<IteratorResult<T>> {
          if (buffer.length > 0) return Promise.resolve({ value: buffer.shift() as T, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            waiter = resolve;
          });
        },
      };
    },
  };
}

// #490: every message pushed into the prompt stream carries a uuid of our
// own, so the result that answers it can be tied back to it -- the SDK
// echoes the uuids a turn consumed in `user_message_uuids`. Without it a
// turn that folded two sends into one is indistinguishable from a turn that
// answered one and left the other queued.
function userMessage(text: string, uuid: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid: uuid as SDKUserMessage["uuid"],
  };
}

// #490: how many of the messages we sent this turn answered, taken off
// `pending` (the uuids of sends no turn has accounted for yet, in push
// order). The SDK's own contract, @anthropic-ai/claude-agent-sdk 0.3.270:
//   - "The CLI emits exactly one result message per turn."
//   - `user_message_uuids`: "Client uuids of every user message whose
//     prompt this turn consumed, in consumption order -- all members of a
//     prompt batch the host merged into this one turn (several messages
//     sent close together run as one turn whose user_message_uuid is the
//     LAST member's), then any queued user message folded into the running
//     turn between tool rounds".
//   - `queued_turn_count`: "User-initiated sends still waiting in the
//     command queue when this result was produced ... Queued sends may
//     coalesce into fewer turns, so this counts pending sends, not
//     remaining results."
// So: the uuid echo is exact and is used first; the queue count is the
// resync for anything it did not report (an interrupt that discarded the
// backlog, a producer too old to echo); one message is the last-resort
// default, which is what one result per turn means.
export function consumeSendUuids(
  pending: string[],
  msg: { user_message_uuid?: unknown; user_message_uuids?: unknown; queued_turn_count?: unknown },
): number {
  const before = pending.length;
  if (before === 0) return 0;
  const list = Array.isArray(msg.user_message_uuids)
    ? msg.user_message_uuids.filter((u): u is string => typeof u === "string")
    : null;
  const last = typeof msg.user_message_uuid === "string" ? msg.user_message_uuid : null;
  if (list?.some((u) => pending.includes(u))) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (list.includes(pending[i])) pending.splice(i, 1);
    }
  } else if (last !== null && pending.includes(last)) {
    // A coalesced turn echoes the LAST message it folded in, so everything
    // queued before it went into the same turn.
    pending.splice(0, pending.indexOf(last) + 1);
  } else if (list === null && last === null) {
    pending.shift();
  }
  const queued = typeof msg.queued_turn_count === "number" ? msg.queued_turn_count : null;
  if (queued !== null && pending.length > queued) pending.splice(0, pending.length - queued);
  return before - pending.length;
}

// --- executable resolution ---------------------------------------------
// The sidecar's PATH is whatever the host process handed it -- the desktop
// (lib.rs) resolves a login shell's PATH for it, but a standalone server or
// an older host may not -- so a bare `execFile("claude")` is not enough.
// Walk PATH first, then the native installer's and Homebrew's usual
// targets. The same absolute path then goes to the SDK as
// `pathToClaudeCodeExecutable`: the compiled sidecar does not ship the
// SDK's own optional native-binary package, so the SDK's default lookup
// would fail there even with `claude` on PATH.

const CLAUDE_FALLBACK_DIRS = [".local/bin", ".claude/local"];
const CLAUDE_SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

export async function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (path: string) => Promise<boolean> = canExecute,
): Promise<string | null> {
  const candidates: string[] = [];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir) candidates.push(join(dir, "claude"));
  }
  if (env.HOME) {
    for (const dir of CLAUDE_FALLBACK_DIRS) candidates.push(join(env.HOME, dir, "claude"));
  }
  for (const dir of CLAUDE_SYSTEM_DIRS) candidates.push(join(dir, "claude"));
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

async function canExecute(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// --- env composition ---------------------------------------------------
// The SDK replaces the subprocess environment entirely (no merge with
// process.env), so PATH, HOME, USER and LOGNAME are passed explicitly --
// none of the four are overridden by an instance's own env, since the CLI
// login lives in the Keychain under USER (HOME locates the Keychain search
// path, USER is the account key); CLAUDE_CONFIG_DIR (an instance's own env
// key) is what actually selects a different account.

export function buildEnv(instanceEnv: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.USER) env.USER = process.env.USER;
  if (process.env.LOGNAME) env.LOGNAME = process.env.LOGNAME;
  for (const [key, value] of Object.entries(instanceEnv)) {
    if (isPortuniEnvKey(key) || key === "HOME" || key === "USER" || key === "LOGNAME") continue;
    // The CLI keys its Keychain login by whether CLAUDE_CONFIG_DIR is set,
    // not only by where it points: with the variable set to its own
    // default (~/.claude) it looks for a different item than a plain
    // `claude` login wrote, and reports "Not logged in". An instance that
    // names the default dir is the unset case.
    if (key === "CLAUDE_CONFIG_DIR" && env.HOME && isDefaultClaudeConfigDir(value, env.HOME)) continue;
    env[key] = value;
  }
  return env;
}

// The identity of the login a CLI started with this instance env uses: a
// hash of the composed env, entries sorted so key order does not matter.
function loginKey(instanceEnv: Readonly<Record<string, string>>): string {
  const entries = Object.entries(buildEnv(instanceEnv)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function isDefaultClaudeConfigDir(value: string, home: string): boolean {
  const strip = (p: string) => p.replace(/\/+$/, "");
  return strip(value) === strip(join(home, ".claude"));
}

// The global config files a CLI started with this instance env may
// read and write: `<config home>/.config.json` (the config home is
// CLAUDE_CONFIG_DIR, else ~/.claude), which the CLI prefers while it
// exists, and `<CLAUDE_CONFIG_DIR>/.claude.json`, else `~/.claude.json`.
// buildEnv drops a CLAUDE_CONFIG_DIR naming the default dir, as the CLI
// then sees none; a relative one is resolved, as the CLI does, against the
// run's cwd.
function claudeProfileConfigPaths(instanceEnv: Readonly<Record<string, string>>, cwd: string): string[] {
  const env = buildEnv(instanceEnv);
  const home = env.HOME || homedir();
  const raw = env.CLAUDE_CONFIG_DIR?.trim();
  const dir = raw ? resolvePath(cwd, raw) : undefined;
  return [join(dir || join(home, ".claude"), ".config.json"), join(dir || home, ".claude.json")];
}

// --- tool categorization / titling --------------------------------------

const FILE_CHANGE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const FILE_READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const ALWAYS_EDIT_WRITE_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit"]);

export function categorizeTool(tool: string): ToolCallCategory {
  if (tool === "Bash") return "command";
  if (FILE_READ_TOOLS.has(tool)) return "file_read";
  if (FILE_CHANGE_TOOLS.has(tool)) return "file_change";
  if (tool.startsWith("mcp__")) return "mcp";
  return "other";
}

const TITLE_ARG_KEYS = ["command", "file_path", "notebook_path", "pattern", "path", "url", "prompt", "query"];

function primaryArgument(input: Record<string, unknown>): string | null {
  for (const key of TITLE_ARG_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  for (const value of Object.values(input)) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

export function toolTitle(tool: string, input: Record<string, unknown>): string {
  const arg = primaryArgument(input);
  const firstLine = arg?.split("\n")[0];
  return firstLine ? `${tool}: ${firstLine}` : tool;
}

// Write on a path that did not exist -> create, else edit (spec). Edit/
// MultiEdit/NotebookEdit always operate on an existing file. `path` is
// resolved against `cwd` when relative.
async function resolveWriteOp(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
): Promise<"create" | "edit" | undefined> {
  if (ALWAYS_EDIT_WRITE_TOOLS.has(tool)) return "edit";
  if (tool !== "Write") return undefined;
  const rawPath = input.file_path;
  if (typeof rawPath !== "string" || rawPath.length === 0) return "edit";
  const absPath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
  try {
    await stat(absPath);
    return "edit";
  } catch {
    return "create";
  }
}

// --- run state -----------------------------------------------------------

interface PendingToolCall {
  tool: string;
  category: ToolCallCategory;
  writeOp?: "create" | "edit";
  // The tool_use's own path argument, captured at "started" time -- the
  // matching tool_result never carries the original arguments back, so a
  // completed file_change event needs this snapshot to name the file.
  path: string | null;
  // Set for a subagent's call: the main agent's Task call it runs under.
  parentToolUseId?: string;
}

interface PendingPermission {
  resolve: (result: PermissionResult) => void;
  input: Record<string, unknown>;
  // The tool call asked about, so a denial can be named in the chat (#532).
  toolUseId: string | undefined;
  // What the chat was asked: an approval allows only on `true`; an input
  // question (AskUserQuestion) carries the typed answer back as input.
  type: "approval" | "input";
}

// A connector dialog (MCP elicitation) waiting on the chat's answer.
type PendingElicitation = (result: ElicitationResult) => void;

// The chat renders a dialog as one yes/no question showing only the
// dialog's message, so it can answer a form only when the form is exactly
// one boolean field (Portuni's scope and write confirmations are one
// `confirm: boolean`). A second field would be granted unseen; any other
// form, or a URL dialog, needs input the chat cannot collect. null means
// the dialog is declined without asking.
export function confirmationField(request: ElicitationRequest): string | null {
  if (request.mode === "url") return null;
  const properties = (request.requestedSchema?.properties ?? {}) as Record<string, { type?: unknown }>;
  const names = Object.keys(properties);
  if (names.length !== 1) return null;
  return properties[names[0]]?.type === "boolean" ? names[0] : null;
}

// The tool-name prefix Claude Code gives an MCP server's tools:
// `mcp__<server>__<tool>`, the server name with every character outside
// [A-Za-z0-9] replaced by an underscore ("claude.ai Portuni Tempo" ->
// "mcp__claude_ai_Portuni_Tempo__").
export function mcpToolPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/[^A-Za-z0-9]/g, "_")}__`;
}

// A run inherits the claude.ai connectors of its profile's account. One
// pointing at this Portuni is a second Portuni: a connector session whose
// confirmation dialogs go to claude.ai, where nobody sees them. The run has
// its own Portuni connection, so those are switched off. Recognised by the
// upstream URL the SDK reports, never by the name the user gave it.
export function inheritedPortuniConnectors(
  statuses: readonly { name: string; scope?: string; config?: { type?: string; url?: string } }[],
  portuniOrigins: readonly string[],
): string[] {
  const origins = new Set(portuniOrigins);
  return statuses
    .filter((s) => s.scope === "claudeai" || s.config?.type === "claudeai-proxy")
    .filter((s) => {
      try {
        return s.config?.url !== undefined && origins.has(new URL(s.config.url).origin);
      } catch {
        return false;
      }
    })
    .map((s) => s.name);
}

// The origins this Portuni is reachable at from outside: the central
// server a team workspace's sync agent talks to, and the public URL the
// central server itself serves connectors on.
function defaultPortuniOrigins(): string[] {
  const origins: string[] = [];
  for (const raw of [process.env.PORTUNI_CENTRAL_URL, process.env.PORTUNI_PUBLIC_URL]) {
    try {
      if (raw?.trim()) origins.push(new URL(raw.trim()).origin);
    } catch {
      // Not a URL: nothing to match against.
    }
  }
  return origins;
}

interface RunTranslationState {
  agentSessionId: string | null;
  latestUsage: unknown;
  // v2 context ring: the model the latest assistant message named and its
  // context window from the latest result's modelUsage (null until one).
  model: string | null;
  contextMaxTokens: number | null;
  // What the latest assistant message's prompt held, so the result that
  // ends the turn can report the window's content without its own usage.
  promptTokens: { input: number; cached: number } | null;
  // #501: the trigger the PreCompact hook reported for the compaction in
  // progress. The hook only records it; compact_boundary, which arrives
  // once the compaction is done, emits the single marker.
  compactionTrigger: "manual" | "auto" | null;
  // When the first thinking delta of the current block arrived; the
  // batched thinking block reads it as duration_ms and clears it. #502:
  // every result and every interrupt() clears it too, so a thinking block
  // a Stop cut off never dates the next turn's reasoning.
  reasoningStartedAt: number | null;
  pendingToolCalls: Map<string, PendingToolCall>;
  // #532: calls the runner denied, by tool_use id -- their tool_result
  // becomes a failed tool_call that carries the denial's code.
  deniedToolUses: Map<string, { code: DenyCode; params: ChatEventParams }>;
  pendingPermissions: Map<string, PendingPermission>;
  pendingElicitations: Map<string, PendingElicitation>;
  // #509: one stop per dialog still open or waiting in line. interrupt()
  // calls them, because the SDK does not abort a dialog's signal when the
  // turn is interrupted (scripts/probe-sdk-elicitation.mjs, PROBE_ANSWER=
  // interrupt) and the server would otherwise wait for its own timeout.
  elicitationStops: Set<() => void>;
  // The chat shows one open question at a time (the runtime keeps a single
  // pending question per session): a permission ask or a dialog raised
  // while another is open waits in line for its turn.
  questionOpen: boolean;
  questionQueue: (() => void)[];
  // Inherited claude.ai connectors switched off at init, by tool prefix:
  // the backstop for a call the model issues before the toggle lands.
  disabledToolPrefixes: string[];
  // The same connectors by name: Portuni's, never switched back on.
  disabledConnectors: string[];
  // Set once the panel switched a server on or off in this run; the
  // run's end then releases its holds on the profile ledger.
  mcpProfileHeld: boolean;
  mcpProfileRelease: Promise<void> | null;
  ended: boolean;
  endedResolve: () => void;
  endedPromise: Promise<void>;
  capturedPid: number | null;
  // #411: set once a `result` message reports a provider failure (a spend
  // limit, an error subtype). The run then ends with THIS reason instead of
  // the "completed" a natural end reports.
  providerEndReason: RunEndReason | null;
  // #411: run_ended is emitted exactly once, whichever path gets there
  // first -- the translate loop's own completion, its catch branch, or the
  // provider-failure teardown below.
  runEndedEmitted: boolean;
  // Set by interrupt(): the SDK closes a stopped turn with an
  // `error_during_execution` result, which is the user's Stop, not a
  // provider failure. Taken by the next result.
  interruptRequested: boolean;
  // The last result was that Stop. The SDK then throws on a later end of
  // the prompt stream ("Claude Code returned an error result"), which is
  // still a graceful close.
  lastResultWasInterrupt: boolean;
  // #490: uuids of the messages pushed into the prompt stream that no turn
  // has answered yet, in push order. Each result takes the ones its turn
  // consumed off the front (consumeSendUuids), and what it took is what
  // turn_ended reports.
  pendingSends: string[];
}

function createState(): RunTranslationState {
  let endedResolve!: () => void;
  const endedPromise = new Promise<void>((resolve) => {
    endedResolve = resolve;
  });
  return {
    agentSessionId: null,
    latestUsage: null,
    model: null,
    contextMaxTokens: null,
    promptTokens: null,
    compactionTrigger: null,
    reasoningStartedAt: null,
    pendingToolCalls: new Map(),
    deniedToolUses: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    elicitationStops: new Set(),
    questionOpen: false,
    questionQueue: [],
    disabledToolPrefixes: [],
    disabledConnectors: [],
    mcpProfileHeld: false,
    mcpProfileRelease: null,
    ended: false,
    endedResolve,
    endedPromise,
    capturedPid: null,
    providerEndReason: null,
    runEndedEmitted: false,
    interruptRequested: false,
    lastResultWasInterrupt: false,
    pendingSends: [],
  };
}

function notLoggedInMessage(message: string): boolean {
  return /not logged in|not authenticated|please run.*login|no valid credentials/i.test(message);
}

// #411: a `result` message is the turn-complete signal, and it is also how
// the SDK reports a provider failure -- a spend/rate limit arrives as
// `subtype: "success"` with `is_error: true` and the provider's text in
// `result`; the `error_*` subtypes say the turn stopped early. Neither ends
// the CLI process in streaming-input mode (it waits for the next prompt),
// so without this the run would stay live forever. Returns null for an
// ordinary successful turn.
export function providerResultFailure(
  msg: Extract<SDKMessage, { type: "result" }>,
): { reason: RunEndReason; message: string; code?: RunErrorCode; params?: ChatEventParams } | null {
  const subtype = typeof msg.subtype === "string" ? msg.subtype : "success";
  const isError = (msg as { is_error?: unknown }).is_error === true;
  if (!isError && subtype === "success") return null;

  const text = (msg as { result?: unknown }).result;
  const errors = (msg as { errors?: unknown }).errors;
  let message = "";
  if (typeof text === "string" && text.trim() !== "") {
    message = text;
  } else if (Array.isArray(errors)) {
    message = errors.filter((e): e is string => typeof e === "string" && e.trim() !== "").join("\n");
  }
  // #532: with no text of the provider's own, the runner's sentence is a
  // code the web renders.
  let own: { code: RunErrorCode; params: ChatEventParams } | null = null;
  if (message.trim() === "") {
    message = `The run ended with a provider error (${subtype}).`;
    own = { code: "provider_failed", params: { subtype } };
  }

  const terminalReason = (msg as { terminal_reason?: unknown }).terminal_reason;
  const limitByMetadata =
    /budget|limit/i.test(subtype) ||
    (typeof terminalReason === "string" && /budget|limit|exhaust/i.test(terminalReason));
  const reason: RunEndReason = limitByMetadata || (own === null && /limit/i.test(message)) ? "limit" : "error";
  return { reason, message, ...(own ?? {}) };
}

// --- message translation --------------------------------------------------

function usageNumber(usage: Record<string, unknown> | undefined, key: string): number {
  const v = usage?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

// The context ring's event (v2 spec): what the model's context holds
// after this message -- input plus both cache buckets of its usage. The
// prompt's two numbers stay on the state for the turn's end, which has no
// honest reading of its own.
function contextUsageFrom(
  runId: string,
  state: RunTranslationState,
  usage: Record<string, unknown> | undefined,
): CanonicalEvent {
  const input = usageNumber(usage, "input_tokens");
  const cached = usageNumber(usage, "cache_creation_input_tokens") + usageNumber(usage, "cache_read_input_tokens");
  state.promptTokens = { input, cached };
  return {
    kind: "context_usage",
    payload: {
      run_id: runId,
      model: state.model,
      used_tokens: input + cached,
      max_tokens: state.contextMaxTokens,
      input_tokens: input,
      cached_tokens: cached,
      output_tokens: usageNumber(usage, "output_tokens"),
    },
  };
}

// The same ring once the turn is over, where the window's size is the only
// new fact (it comes with the result's modelUsage). A result's own usage is
// the turn's SUM over every request it made, counting each request's cache
// read again, so a turn with many tool calls adds up far past the window --
// reported as the context's content it drove the ring to 103 %. The content
// is still the last message's prompt; only the output count is read here,
// where it covers the whole turn instead of one message. Null before the
// turn's first assistant message: nothing was ever in the context.
function contextUsageAtTurnEnd(
  runId: string,
  state: RunTranslationState,
  usage: Record<string, unknown> | undefined,
): CanonicalEvent | null {
  const prompt = state.promptTokens;
  if (prompt === null) return null;
  return {
    kind: "context_usage",
    payload: {
      run_id: runId,
      model: state.model,
      used_tokens: prompt.input + prompt.cached,
      max_tokens: state.contextMaxTokens,
      input_tokens: prompt.input,
      cached_tokens: prompt.cached,
      output_tokens: usageNumber(usage, "output_tokens"),
    },
  };
}

// #501: one compaction, one marker. The boundary's own metadata names the
// trigger; the PreCompact hook's record is the fallback. The ring then
// shows the context's size after compaction (post_tokens) at once, and the
// prompt kept for the turn's end is replaced, so the result that closes a
// `/compact` turn never reports the size from before. Without post_tokens
// there is no honest reading: the kept prompt is dropped and the next
// assistant message sets the ring.
function translateCompactBoundary(
  msg: SDKMessage,
  state: RunTranslationState,
  runId: string,
): CanonicalEvent[] {
  const meta = (msg as { compact_metadata?: { trigger?: unknown; post_tokens?: unknown } }).compact_metadata;
  const trigger =
    meta?.trigger === "manual" || meta?.trigger === "auto" ? meta.trigger : (state.compactionTrigger ?? "auto");
  state.compactionTrigger = null;
  const events: CanonicalEvent[] = [{ kind: "compaction", payload: { trigger } }];
  const post = meta?.post_tokens;
  if (typeof post === "number" && Number.isFinite(post)) {
    state.promptTokens = { input: post, cached: 0 };
    events.push({
      kind: "context_usage",
      payload: {
        run_id: runId,
        model: state.model,
        used_tokens: post,
        max_tokens: state.contextMaxTokens,
        input_tokens: post,
        cached_tokens: 0,
        output_tokens: 0,
      },
    });
  } else {
    state.promptTokens = null;
  }
  return events;
}

// The tool_use of the main agent that started the subagent a frame comes
// from, null for the main agent's own frames (sdk.d.ts: "parent_tool_use_id
// is non-null when the message was produced inside a subagent started by
// that tool_use").
function subagentParent(msg: SDKMessage): string | null {
  if (msg.type !== "assistant" && msg.type !== "user" && msg.type !== "stream_event") return null;
  const parent = (msg as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof parent === "string" && parent !== "" ? parent : null;
}

// A subagent's assistant frame yields its tool calls only, each naming the
// main agent's call it runs under. Its text and reasoning are no reply of
// this thread, and its model and usage describe another context (#499).
async function translateSubagentAssistantMessage(
  msg: Extract<SDKMessage, { type: "assistant" }>,
  parentToolUseId: string,
  state: RunTranslationState,
  cwd: string,
  sink: EventSink,
): Promise<void> {
  const blocks = msg.message.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (block.type === "tool_use") await startToolCall(block, parentToolUseId, state, cwd, sink);
  }
}

// A tool_use block becomes a started tool_call and a pending entry its
// tool_result completes. parentToolUseId is the main agent's Task call a
// subagent's call runs under, null for the main agent's own calls (whose
// payload then carries no parent_tool_use_id, so older logs replay as is).
async function startToolCall(
  block: { id: string; name: string; input?: unknown },
  parentToolUseId: string | null,
  state: RunTranslationState,
  cwd: string,
  sink: EventSink,
): Promise<void> {
  const input = (block.input ?? {}) as Record<string, unknown>;
  const category = categorizeTool(block.name);
  const writeOp = await resolveWriteOp(block.name, input, cwd);
  const path = typeof input.file_path === "string" ? input.file_path : null;
  const parent = parentToolUseId === null ? {} : { parentToolUseId };
  state.pendingToolCalls.set(block.id, { tool: block.name, category, writeOp, path, ...parent });
  sink({
    kind: "tool_call",
    payload: {
      tool_use_id: block.id,
      tool: block.name,
      category,
      title: toolTitle(block.name, input),
      input_summary: JSON.stringify(input),
      status: "started",
      output_excerpt: null,
      truncated: false,
      ...(parentToolUseId === null ? {} : { parent_tool_use_id: parentToolUseId }),
    },
  });
}

// #500: an API failure (model unavailable, overloaded after retries, prompt
// too long, a limit) arrives as a synthetic assistant message -- `error`
// set, `model: "<synthetic>"`, zero usage -- and then as a `result` with the
// same text. The result is the one that reports it (#411); translating the
// synthetic message too showed the error twice, as a reply and as an
// error, and its zero usage dropped the context ring to nothing.
function isSyntheticErrorMessage(msg: Extract<SDKMessage, { type: "assistant" }>): boolean {
  const error = (msg as { error?: unknown }).error;
  if (typeof error === "string" && error !== "") return true;
  return (msg.message as { model?: unknown }).model === "<synthetic>";
}

// The output of the runner's own slash command (/context, /usage, /compact,
// a failed or unknown command's notice): an assistant frame the CLI writes
// itself, with no model call. CLI 2.1.281 marks the frame
// (`local_command_source`), names the command (`local_command_run`) and,
// when it did not succeed, says why (`local_command_outcome.kind`:
// failed, unknown, unavailable_headless, restart_required); none of the
// three is in the SDK's types, so all are read defensively. A CLI without
// them still marks the frame `model: "<synthetic>"` with no `error`; that
// frame is command output only after a slash message was sent
// (`lastSlash`), otherwise it stays dropped like every synthetic frame.
function localCommandOutput(
  msg: Extract<SDKMessage, { type: "assistant" }>,
  lastSlash: string | null,
): { name: string; args?: string; failed?: boolean } | null {
  const fields = msg as { local_command_run?: unknown; local_command_source?: unknown; local_command_outcome?: unknown };
  const run = fields.local_command_run;
  const ran = run !== null && typeof run === "object" ? (run as { command?: unknown; args?: unknown }) : null;
  const marked = typeof ran?.command === "string" || fields.local_command_source !== undefined;
  if (!marked) {
    const error = (msg as { error?: unknown }).error;
    if (typeof error === "string" && error !== "") return null;
    if ((msg.message as { model?: unknown }).model !== "<synthetic>" || lastSlash === null) return null;
    return { name: lastSlash };
  }
  const outcome = fields.local_command_outcome;
  const failed =
    outcome !== null && typeof outcome === "object" && typeof (outcome as { kind?: unknown }).kind === "string";
  const name = typeof ran?.command === "string" ? ran.command : (lastSlash ?? "");
  return {
    name,
    ...(typeof ran?.args === "string" && ran.args.trim() !== "" ? { args: ran.args } : {}),
    ...(failed ? { failed: true } : {}),
  };
}

// The command a message starts with, without the slash; null for a message
// that is no slash command.
function slashCommandName(text: string): string | null {
  const match = /^\/([^\s/]+)/.exec(text.trimStart());
  return match ? match[1] : null;
}

async function translateAssistantMessage(
  msg: Extract<SDKMessage, { type: "assistant" }>,
  state: RunTranslationState,
  cwd: string,
  runId: string,
  sink: EventSink,
  now: () => number,
): Promise<void> {
  const message = msg.message as { model?: unknown; usage?: unknown };
  if (typeof message.model === "string") state.model = message.model;
  const blocks = msg.message.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      sink({ kind: "assistant_message", payload: { text: block.text } });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      const startedAt = state.reasoningStartedAt;
      state.reasoningStartedAt = null;
      sink({
        kind: "reasoning",
        payload:
          startedAt === null
            ? { summary: block.thinking }
            : { summary: block.thinking, duration_ms: Math.max(0, now() - startedAt) },
      });
    } else if (block.type === "tool_use") {
      await startToolCall(block, null, state, cwd, sink);
    }
  }
  sink(contextUsageFrom(runId, state, message.usage as Record<string, unknown> | undefined));
}

function excerptFromToolResultContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") parts.push(text);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

// Translates a completed/failed tool_call from its matching tool_result,
// plus the file_change a successful write tool produces -- the result
// itself carries no arguments back, so the path/op come from the
// PendingToolCall snapshot taken when the tool_use started.
function translateUserMessage(
  msg: Extract<SDKMessage, { type: "user" }>,
  state: RunTranslationState,
  sink: EventSink,
): void {
  const content = msg.message.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "tool_result") {
      continue;
    }
    const result = block;
    const pending = state.pendingToolCalls.get(result.tool_use_id);
    if (!pending) continue;
    state.pendingToolCalls.delete(result.tool_use_id);
    const isError = result.is_error === true;
    const denied = state.deniedToolUses.get(result.tool_use_id);
    state.deniedToolUses.delete(result.tool_use_id);
    sink({
      kind: "tool_call",
      payload: {
        tool_use_id: result.tool_use_id,
        tool: pending.tool,
        category: pending.category,
        title: "",
        input_summary: "",
        status: isError ? "failed" : "completed",
        output_excerpt: excerptFromToolResultContent(result.content),
        truncated: false,
        ...(isError && denied ? { output_code: denied.code, output_params: denied.params } : {}),
        ...(pending.parentToolUseId ? { parent_tool_use_id: pending.parentToolUseId } : {}),
      },
    });
    // A subagent's write shows as its nested call; the thread's own file
    // changes stay the main agent's (#499).
    if (pending.parentToolUseId) continue;
    if (!isError && pending.category === "file_change" && pending.writeOp && pending.path) {
      sink({ kind: "file_change", payload: { path: pending.path, op: pending.writeOp } });
    }
  }
}

function translateStreamEvent(
  msg: Extract<SDKMessage, { type: "stream_event" }>,
  state: RunTranslationState,
  runId: string,
  sink: EventSink,
  now: () => number,
): void {
  const event = msg.event;
  if (event.type !== "content_block_delta") return;
  const delta = event.delta;
  if (delta.type === "text_delta" && typeof delta.text === "string") {
    sink({ type: "delta", run_id: runId, channel: "text", text: delta.text });
  } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
    if (state.reasoningStartedAt === null) state.reasoningStartedAt = now();
    sink({ type: "delta", run_id: runId, channel: "reasoning", text: delta.thinking });
  }
}

// Signals the child's whole process group (it is spawned detached, i.e. as
// its own group leader, so `-pid` reaches every helper it forked too);
// falls back to the pid alone when the group is already gone. Never
// throws: a process that exited between the liveness check and the signal
// is exactly the outcome wanted.
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // No such group (or not a group leader on this platform) -- try the
    // process itself.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

// --- adapter ---------------------------------------------------------------

export function createClaudeAdapter(deps: CreateClaudeAdapterDeps = {}): RunnerAdapter {
  const query = deps.query ?? sdkQuery;
  const exec = deps.exec ?? nodeExecFile;
  const warnDetect = deps.warn ?? ((line: string) => console.warn(line));
  const resolveExecutable = deps.resolveExecutable ?? (() => resolveClaudeExecutable());
  const execCwd = deps.detectCwd ?? detectCwd;
  const closePollIntervalMs = deps.closePollIntervalMs ?? DEFAULT_CLOSE_POLL_INTERVAL_MS;
  const closeTimeoutMs = deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const closeGraceMs = deps.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const closeTermMs = deps.closeTermMs ?? DEFAULT_CLOSE_TERM_MS;
  const now = deps.now ?? Date.now;
  const portuniOrigins = deps.portuniOrigins ?? defaultPortuniOrigins;
  const spawnLogin: SpawnLogin = deps.spawnLogin ?? ((file, args, options) => nodeSpawn(file, args, options));
  const platform = deps.platform ?? process.platform;
  const mcpListTimeoutMs = deps.mcpListTimeoutMs ?? DEFAULT_MCP_LIST_TIMEOUT_MS;
  const mcpLoginTimeoutMs = deps.mcpLoginTimeoutMs ?? DEFAULT_MCP_LOGIN_TIMEOUT_MS;
  const mcpProfileLedger: McpProfileLedger =
    deps.mcpProfileLedger ??
    createMcpProfileLedger({ path: () => join(resolveRunnerDataDir(), "claude-mcp-toggles.json") });
  // Switches a process that quit with runs live left in a profile.
  void mcpProfileLedger.recover();
  // #376: filled from the first live run's own Query.supportedModels() --
  // null until then (and re-attempted on the next run if that call itself
  // failed), never re-fetched once it holds a real list.
  let modelsCache: RunnerModel[] | null = null;

  // An account's own list once it has one (the picker must offer what that
  // account's default model supports), else the first list this process
  // saw, else the aliases.
  async function models(input?: { instanceEnv: Readonly<Record<string, string>> }): Promise<RunnerModel[]> {
    const own = input ? accountModels.get(accountKey(input.instanceEnv)) : undefined;
    return own ?? modelsCache ?? [...CLAUDE_ALIAS_MODELS];
  }

  const readSettings = deps.readSettings ?? readSettingsFile;
  const readManagedSettings = deps.readManagedSettings ?? readManagedSettingsTier;
  // The effort a run of an account got for a model when nothing set one,
  // keyed by account then full model id: the organization's default for
  // the model is known only to the CLI, which reports the effort it
  // applies on every turn's hooks. Kept for this process's lifetime.
  const accountEfforts = new Map<string, Record<string, EffortLevel>>();
  const modelsProbeTimeoutMs = deps.modelsProbeTimeoutMs ?? DEFAULT_MODELS_PROBE_TIMEOUT_MS;
  // The account's default model, its learned efforts, commands and plan
  // limits are per login. CLAUDE_CONFIG_DIR is not the only thing that
  // selects one: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
  // CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_BASE_URL, CLAUDE_CODE_USE_BEDROCK /
  // _VERTEX / _FOUNDRY and others the CLI may add later do too, so every
  // per-login cache is keyed on the whole environment the CLI is started
  // with (buildEnv), hashed so no credential sits in a map key. Two
  // instances share an entry only when the CLI would see the same env.
  const accountModels = new Map<string, RunnerModel[]>();
  const accountProbes = new Map<string, Promise<void>>();
  const accountKey = (env: Readonly<Record<string, string>>): string => loginKey(env);
  // Whether the instance names an account directory of its own (one whose
  // remote-managed settings tier this process does not read).
  const hasOwnConfigDir = (env: Readonly<Record<string, string>>): boolean =>
    buildEnv(env).CLAUDE_CONFIG_DIR !== undefined;

  // The runner's own list before any run on this account: a query with no
  // prompt, asked for supportedModels() (the CLI's initialize answer, no
  // model call) and closed. No settings file is loaded and hooks are off,
  // so a read of the defaults cannot start a SessionStart (or any other)
  // hook. One probe per account at a time; a probe that fails, throws or
  // times out leaves that account's list empty and the next defaults()
  // tries again.
  function probeModels(env: Readonly<Record<string, string>>): Promise<void> {
    const key = accountKey(env);
    if (accountModels.has(key)) return Promise.resolve();
    const running = accountProbes.get(key);
    if (running) return running;
    const probe = (async () => {
      const prompt = createPushQueue<SDKUserMessage>();
      const stop = new AbortController();
      let q: Query | null = null;
      try {
        const executable = await resolveExecutable();
        q = query({
          prompt,
          options: {
            cwd: process.env.HOME ?? process.cwd(),
            ...(executable !== null ? { pathToClaudeCodeExecutable: executable } : {}),
            settingSources: [],
            settings: { disableAllHooks: true },
            env: buildEnv(env),
          },
        });
        const started = q;
        const list = await Promise.race([
          Promise.resolve().then(() => started.supportedModels()),
          sleep(modelsProbeTimeoutMs, stop.signal).then(() => null),
        ]);
        if (list) {
          const listed = toRunnerModels(list);
          accountModels.set(key, listed);
          if (modelsCache === null) modelsCache = listed;
        }
      } catch {
        // No list: defaults() answers without the account's default.
      } finally {
        stop.abort();
        prompt.end();
        q?.close();
        accountProbes.delete(key);
      }
    })();
    accountProbes.set(key, probe);
    return probe;
  }

  async function defaultsInput(input: RunnerDefaultsInput): Promise<ResolveClaudeDefaultsInput> {
    const configDir = input.instanceEnv.CLAUDE_CONFIG_DIR?.trim() || join(process.env.HOME ?? "", ".claude");
    const settingsPath = join(configDir, "settings.json");
    const key = accountKey(input.instanceEnv);
    return {
      ...input,
      settings: await readSettings(settingsPath),
      settingsPath,
      managed: await readManagedSettings(),
      models: accountModels.get(key) ?? [],
      accountEfforts: accountEfforts.get(key) ?? {},
    };
  }

  async function defaults(input: RunnerDefaultsInput): Promise<RunnerDefaults> {
    await probeModels(input.instanceEnv);
    return resolveClaudeDefaults(await defaultsInput(input));
  }

  // An instance's commands, skills, account and plan limits, without a
  // model turn: a query with the user's settings (their own commands and
  // skills), no MCP server (strict, claude.ai connectors off), no hook, no
  // tool and no session file, asked for its initialize answer; then the
  // local /clear, which runs no model call (CLI 2.1.281: num_turns 0, no
  // API time) but opens a turn whose init frame says which commands are
  // skills and which are terminal-bound; then the usage call, which is
  // experimental and may fail on its own without costing the commands.
  // Kept per account; a stale answer is served while a fresh one is read.
  const capabilitiesTtlMs = deps.capabilitiesTtlMs ?? DEFAULT_CAPABILITIES_TTL_MS;
  const accountCapabilities = new Map<string, { value: RunnerCapabilities; at: number }>();
  const capabilityProbes = new Map<string, Promise<RunnerCapabilities>>();

  function probeCapabilities(env: Readonly<Record<string, string>>): Promise<RunnerCapabilities> {
    const key = accountKey(env);
    const running = capabilityProbes.get(key);
    if (running) return running;
    const probe = (async (): Promise<RunnerCapabilities> => {
      const prompt = createPushQueue<SDKUserMessage>();
      const stop = new AbortController();
      const within = <T>(p: Promise<T>): Promise<T | null> =>
        Promise.race([p, sleep(modelsProbeTimeoutMs, stop.signal).then(() => null)]);
      let q: Query | null = null;
      try {
        const executable = await resolveExecutable();
        q = query({
          prompt,
          options: {
            cwd: process.env.HOME ?? process.cwd(),
            ...(executable !== null ? { pathToClaudeCodeExecutable: executable } : {}),
            settingSources: ["user"],
            settings: { disableAllHooks: true },
            mcpServers: {},
            strictMcpConfig: true,
            allowedTools: [],
            persistSession: false,
            env: { ...buildEnv(env), ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
          },
        });
        const started = q;
        // Read to the end, never left early: ending the iteration would end
        // the query before the usage call below.
        let settleInit: (init: ClaudeInitCommands | null) => void = () => undefined;
        const initFrame = new Promise<ClaudeInitCommands | null>((resolve) => {
          settleInit = resolve;
        });
        void (async () => {
          try {
            for await (const msg of started) {
              if (msg.type === "system" && msg.subtype === "init") settleInit(msg);
              else if (msg.type === "result") settleInit(null);
            }
          } catch {
            // A failed stream just has no init frame.
          }
          settleInit(null);
        })();
        const initialized = await within(Promise.resolve().then(() => started.initializationResult()));
        if (initialized === null) throw new Error("the runner did not answer its initialize request in time");
        prompt.push(userMessage("/clear", randomUUID()));
        const init = await within(initFrame);
        let limits: RunnerCapabilities["limits"] = null;
        try {
          limits = capabilityLimits(
            await within(
              Promise.resolve().then(() =>
                started.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
              ),
            ),
          );
        } catch {
          // No limits; the commands stand.
        }
        const value: RunnerCapabilities = {
          commands: capabilityCommands(Array.isArray(initialized.commands) ? initialized.commands : [], init),
          account: capabilityAccount(initialized.account),
          limits,
          probed_at: new Date(now()).toISOString(),
        };
        accountCapabilities.set(key, { value, at: now() });
        return value;
      } finally {
        stop.abort();
        prompt.end();
        q?.close();
        capabilityProbes.delete(key);
      }
    })();
    capabilityProbes.set(key, probe);
    return probe;
  }

  async function capabilities(input: {
    instanceEnv: Readonly<Record<string, string>>;
    maxAgeMs?: number;
  }): Promise<RunnerCapabilities> {
    const cached = accountCapabilities.get(accountKey(input.instanceEnv));
    // A caller that names an age wants the plan limits as they are now: an
    // older answer, or one whose limits could not be read, is probed again
    // and waited for.
    const wantsFresh = input.maxAgeMs !== undefined;
    const maxAge = input.maxAgeMs ?? capabilitiesTtlMs;
    if (cached && now() - cached.at < maxAge && (!wantsFresh || cached.value.limits !== null)) return cached.value;
    const probe = probeCapabilities(input.instanceEnv);
    if (cached && !wantsFresh) {
      void probe.catch(() => undefined);
      return cached.value;
    }
    try {
      return await probe;
    } catch {
      // Nothing to offer yet; the next read probes again.
      return { commands: [], account: null, limits: null, probed_at: null };
    }
  }

  async function runExec(executable: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
    return new Promise((resolve) => {
      exec(executable, args, { timeout: DETECT_TIMEOUT_MS, cwd: execCwd() }, (err, stdout, stderr) => {
        // #645: a failed probe leaves a line in the sidecar's log -- the
        // exit code (or the signal / spawn error) and stderr -- so a device
        // that reads as "no runner" can be explained afterwards.
        if (err) logDetectFailure(executable, args, err, stderr?.toString() ?? "");
        resolve({ ok: !err, stdout: stdout?.toString() ?? "" });
      });
    });
  }

  function logDetectFailure(executable: string, args: string[], err: Error, stderr: string): void {
    const e = err as Error & { code?: unknown; signal?: unknown; killed?: boolean };
    const exit =
      typeof e.code === "number"
        ? `exit ${e.code}`
        : e.signal
          ? `signal ${String(e.signal)}${e.killed ? " (timed out)" : ""}`
          : `error ${String(e.code ?? e.message)}`;
    const detail = stderr.trim() || e.message;
    warnDetect(`[portuni:runner] claude detect: \`${executable} ${args.join(" ")}\` failed (${exit}): ${detail}`);
  }

  const notInstalled: RunnerAvailability = {
    installed: false,
    version: null,
    logged_in: false,
    instances_supported: true,
  };

  async function detect(): Promise<RunnerAvailability> {
    const executable = await resolveExecutable();
    if (executable === null) {
      warnDetect("[portuni:runner] claude detect: no `claude` executable found on PATH or in the known install locations");
      return notInstalled;
    }
    const versionResult = await runExec(executable, ["--version"]);
    if (!versionResult.ok) return notInstalled;
    const version = versionResult.stdout.trim().split("\n")[0] || null;
    const authResult = await runExec(executable, ["auth", "status"]);
    return { installed: true, version, logged_in: authResult.ok, instances_supported: true };
  }

  async function start(run: RunStart, sink: EventSink): Promise<import("../types.js").RunHandle> {
    // Switches a process that quit with runs live left in a profile
    // are written back before any CLI of this process reads it.
    await mcpProfileLedger.recover();
    const state = createState();
    const promptQueue = createPushQueue<SDKUserMessage>();
    // #490: the brief is the run's first message and is counted like any
    // other -- the turn that answers it echoes this uuid back.
    // Learning the organization's effort (below) stops for good on a
    // slash command: /effort, /model or a skill sets the turn's level.
    let learningStopped = false;
    // The command of the latest message sent, when it was a slash command.
    let pendingSlash: string | null = null;
    const pushPrompt = (text: string): void => {
      if (text.trimStart().startsWith("/")) learningStopped = true;
      pendingSlash = slashCommandName(text);
      const uuid = randomUUID();
      state.pendingSends.push(uuid);
      promptQueue.push(userMessage(text, uuid));
    };
    if (run.brief !== null) pushPrompt(run.brief);

    // A denial of the runner's own: the agent reads the English message, the
    // chat shows the failed call from the code (#532).
    function deny(toolUseId: string | undefined, code: RunnerDenyCode): PermissionResult {
      if (toolUseId !== undefined) state.deniedToolUses.set(toolUseId, { code, params: {} });
      return { behavior: "deny", message: DENY_MESSAGES[code] };
    }

    async function canUseTool(
      toolName: string,
      input: Record<string, unknown>,
      options: { requestId: string; signal: AbortSignal; toolUseID?: string },
    ): Promise<PermissionResult> {
      const toolUseId = options.toolUseID;
      if (state.disabledToolPrefixes.some((prefix) => toolName.startsWith(prefix))) {
        return deny(toolUseId, "connector_disabled");
      }
      const decision = decidePermission({
        tool: toolName,
        input,
        cwd: run.cwd,
        portuniRoot: run.portuniRoot,
        mirrors: run.mirrors,
        policy: run.policy,
      });
      if (decision.kind === "allow") return { behavior: "allow", updatedInput: input };
      if (decision.kind === "deny") {
        if (toolUseId !== undefined) state.deniedToolUses.set(toolUseId, { code: decision.code, params: decision.params });
        return { behavior: "deny", message: decision.message };
      }

      const ended = (): PermissionResult => deny(toolUseId, "run_ended");
      // The run is already over (the SDK can still call this from a turn
      // that was in flight when the iterator finished): nobody is left to
      // answer, so deny instead of parking a promise nothing will resolve.
      if (state.ended) return ended();
      // #493: the SDK aborts the signal when the turn is cancelled (Stop,
      // Esc): the tool call is gone, so nobody will use an answer.
      const cancelled = (): PermissionResult => deny(toolUseId, "turn_stopped");
      if (options.signal.aborted) return cancelled();
      const requestId = options.requestId;
      const payload = {
        request_id: requestId,
        type: decision.question.type,
        tool: toolName,
        title: decision.question.title,
        code: decision.question.code,
        params: {},
        detail: decision.question.detail,
        options: decision.question.options,
        ...(decision.question.questions ? { questions: decision.question.questions } : {}),
      };
      return askInTurn(
        () => {
          // Cancelled while waiting in line behind another question: never
          // shown, so there is nothing to close in the chat either.
          if (options.signal.aborted) return Promise.resolve(cancelled());
          sink({ kind: "question", payload: { ...payload, decision: null } });
          // Settling the ask frees the question line (askInTurn), and the
          // question event carrying a decision tells the runtime the
          // question closed without the user, the way an abandoned dialog
          // does in onElicitation.
          const onAbort = () => {
            const pending = state.pendingPermissions.get(requestId);
            if (!pending) return;
            state.pendingPermissions.delete(requestId);
            pending.resolve(cancelled());
            sink({
              kind: "question",
              payload: { ...payload, decision: { by: "system", value: false, at: new Date(now()).toISOString() } },
            });
          };
          options.signal.addEventListener("abort", onAbort, { once: true });
          return new Promise<PermissionResult>((resolve) => {
            state.pendingPermissions.set(requestId, { resolve, input, toolUseId, type: decision.question.type });
          }).finally(() => {
            // Answered, ended or aborted: the listener has nothing left to
            // settle, and the signal may outlive the ask by a whole turn.
            options.signal.removeEventListener("abort", onAbort);
          });
        },
        ended,
        { signal: options.signal, result: cancelled },
      );
    }

    // Runs `ask` once no other question is open in the chat, so two asks
    // never race for the runtime's single pending question. With no
    // question open it asks synchronously, so the pending entry exists
    // before the caller's promise is even returned (an answer can arrive
    // right away). A run that ends while an ask waits in line answers with
    // `ifEnded` instead of asking. An ask whose `cancel.signal` aborts
    // while it waits in line leaves the line at once and answers with
    // `cancel.result` -- it was never shown, and the SDK is waiting on it.
    function askInTurn<T>(
      ask: () => Promise<T>,
      ifEnded: () => T,
      cancel?: { signal: AbortSignal; result: () => T },
    ): Promise<T> {
      const run = (): Promise<T> => {
        state.questionOpen = true;
        const settled = state.ended ? Promise.resolve(ifEnded()) : ask();
        return settled.finally(() => {
          state.questionOpen = false;
          state.questionQueue.shift()?.();
        });
      };
      if (!state.questionOpen) return run();
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          const index = state.questionQueue.indexOf(entry);
          if (index === -1) return;
          state.questionQueue.splice(index, 1);
          resolve(cancel!.result());
        };
        const entry = () => {
          cancel?.signal.removeEventListener("abort", onAbort);
          void run().then(resolve, reject);
        };
        state.questionQueue.push(entry);
        cancel?.signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    // An MCP server's confirmation dialog (Portuni's scope expansion and
    // write access) is asked in the chat like any other question; the
    // answer comes back through handle.answer().
    async function onElicitation(
      request: ElicitationRequest,
      options: { signal: AbortSignal; requestId: string },
    ): Promise<ElicitationResult> {
      // A URL dialog (a sign-in the server wants opened in a browser) is
      // never granted from the chat: it is declined, and the transcript
      // says which server asked, so the refusal the agent reports has a
      // cause the user can see.
      if (request.mode === "url") {
        sink({
          kind: "error",
          payload: {
            class: "permission",
            message: `Server ${request.displayName ?? request.serverName} asked for a sign-in in a browser; the chat cannot open one, so the request was declined.`,
            code: "browser_sign_in_declined",
            params: { server: request.displayName ?? request.serverName },
          },
        });
        return { action: "decline" };
      }
      const field = confirmationField(request);
      if (field === null) return { action: "decline" };
      if (state.ended || options.signal.aborted) return { action: "cancel" };
      const requestId = options.requestId;
      const payload = {
        request_id: requestId,
        type: "approval" as const,
        tool: `mcp__${request.serverName}`,
        // The dialog's own title is the MCP server's text (English, shown as
        // stored); without one the runner names the server (#532).
        title: request.title ?? `Confirm: ${request.displayName ?? request.serverName}`,
        ...(request.title ? {} : { code: "mcp_confirmation" as const, params: { server: request.displayName ?? request.serverName } }),
        detail: request.message,
        options: null,
      };
      // Aborted by the SDK giving up on the dialog (its own timeout) or by
      // interrupt() (Stop): either way the tool call waiting on it is gone.
      const stop = new AbortController();
      const stopDialog = () => stop.abort();
      options.signal.addEventListener("abort", stopDialog, { once: true });
      state.elicitationStops.add(stopDialog);
      return askInTurn<ElicitationResult>(
        () => {
          // Stopped while waiting in line behind another question: never
          // shown, so there is nothing to close in the chat either.
          if (stop.signal.aborted) return Promise.resolve<ElicitationResult>({ action: "cancel" });
          sink({ kind: "question", payload: { ...payload, decision: null } });
          return new Promise<ElicitationResult>((resolve) => {
            const settle = (result: ElicitationResult) => {
              if (!state.pendingElicitations.delete(requestId)) return;
              resolve(result);
            };
            state.pendingElicitations.set(requestId, (result) =>
              settle(result.action === "accept" ? { action: "accept", content: { [field]: true } } : result),
            );
            // The chat must stop waiting for an answer nobody will use. A
            // question event carrying a decision is how the runtime learns
            // a question closed without the user.
            stop.signal.addEventListener(
              "abort",
              () => {
                if (!state.pendingElicitations.has(requestId)) return;
                settle({ action: "cancel" });
                sink({
                  kind: "question",
                  payload: { ...payload, decision: { by: "system", value: false, at: new Date(now()).toISOString() } },
                });
              },
              { once: true },
            );
          });
        },
        () => ({ action: "cancel" }),
        { signal: stop.signal, result: () => ({ action: "cancel" }) },
      ).finally(() => {
        state.elicitationStops.delete(stopDialog);
        options.signal.removeEventListener("abort", stopDialog);
      });
    }

    // When nothing sets this run's effort, the effort its turns report is
    // the account's default for the model -- the organization's, where it
    // has one. The CLI reports only the level, never why (HookInput.effort),
    // so the learning errs towards keeping nothing: a level kept wrongly
    // outlives the setting that chose it. Whether anything sets it depends
    // on the model, and a run without a model of its own learns its model
    // only from its init message: the decision waits for it
    // (claudeEffortIsLearnable). Only the first turn of a new session
    // counts. Its Stop hook offers the level, and the turn's result keeps
    // it: hooks are answered as they arrive, messages in order, so only at
    // the result has every message of the turn been seen. A model switched
    // (setModel, a fallback), a slash command, a skill or a main-thread
    // agent before then stops the learning, since each sets the turn's
    // model or level.
    const runAccountKey = accountKey(run.instance.env);
    let learnEffort: Promise<boolean> = Promise.resolve(false);
    let runModelId: string | null = null;
    let offeredEffort: EffortLevel | null = null;
    // A resumed session may carry a level set in it; an account of its own
    // (CLAUDE_CONFIG_DIR) has a remote-managed tier this process does not
    // read (readManagedSettingsTier).
    if (run.resume || hasOwnConfigDir(run.instance.env)) learningStopped = true;

    function stopEffortLearning(): void {
      learningStopped = true;
      learnEffort = Promise.resolve(false);
      offeredEffort = null;
    }

    function decideEffortLearning(initModel: unknown): void {
      if (run.effort !== null || learningStopped || runModelId !== null) return;
      runModelId = baseModelId(initModel);
      if (runModelId === null) return;
      const model = initModel as string;
      learnEffort = defaultsInput({ model: null, instanceEnv: run.instance.env, instanceDefaults: null })
        .then((input) => claudeEffortIsLearnable(input, run.model, model))
        .catch(() => false);
    }

    // A model the turn ran on other than the init message's.
    function checkTurnModel(model: unknown): void {
      if (runModelId !== null && baseModelId(model) !== runModelId) stopEffortLearning();
    }

    async function stopHook(input: HookInput): Promise<HookJSONOutput> {
      const level = (input as { effort?: { level?: unknown } }).effort?.level;
      // A second Stop before the first turn's result is a later turn's.
      const offered =
        !learningStopped &&
        offeredEffort === null &&
        input.agent_type === undefined &&
        typeof level === "string" &&
        (EFFORT_LEVELS as readonly string[]).includes(level);
      if (offered) offeredEffort = level as EffortLevel;
      else stopEffortLearning();
      return {};
    }

    async function keepOfferedEffort(result: { subtype: string; modelUsage?: Record<string, unknown> }): Promise<void> {
      const model = runModelId;
      const level = offeredEffort;
      // No per-model usage: whether the turn stayed on its model is unknown.
      const used = result.modelUsage && typeof result.modelUsage === "object" ? Object.keys(result.modelUsage) : [];
      if (result.subtype !== "success" || used.length === 0) stopEffortLearning();
      for (const id of used) checkTurnModel(id);
      const learn = learnEffort;
      stopEffortLearning();
      if (model === null || level === null || !(await learn)) return;
      const known = accountEfforts.get(runAccountKey) ?? {};
      known[model] = level;
      accountEfforts.set(runAccountKey, known);
    }

    async function preCompactHook(input: HookInput): Promise<HookJSONOutput> {
      if (input.hook_event_name === "PreCompact") {
        state.compactionTrigger = input.trigger === "manual" ? "manual" : "auto";
      }
      return {};
    }

    // Overrides the SDK's own spawn for two reasons: to capture the pid
    // (the runtime's pid file, close()'s liveness race) and to put the
    // child in its own process group (spec, "Process lifecycle"), so
    // close()'s SIGTERM/SIGKILL reaches the CLI and every helper it forked,
    // never this sidecar's own group. `detached` on its own does not
    // unref the child -- the SDK still owns its stdio and lifetime.
    function spawnClaudeCodeProcess(spawnOptions: SpawnOptions): SpawnedProcess {
      const child = nodeSpawn(spawnOptions.command, spawnOptions.args, {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        detached: process.platform !== "win32",
      });
      state.capturedPid = child.pid ?? null;
      return child;
    }

    const executable = await resolveExecutable();
    const options: Options = {
      cwd: run.cwd,
      ...(executable !== null ? { pathToClaudeCodeExecutable: executable } : {}),
      systemPrompt: { type: "preset", preset: "claude_code", append: run.orientation },
      mcpServers: {
        [PORTUNI_MCP_SERVER]: {
          type: "http",
          url: run.mcp.url,
          headers: { Authorization: `Bearer ${run.mcp.token}`, ...run.mcp.headers },
        },
      },
      settingSources: ["user"],
      includePartialMessages: true,
      permissionMode: "default",
      canUseTool,
      onElicitation,
      env: buildEnv(run.instance.env),
      hooks: { PreCompact: [{ hooks: [preCompactHook] }], Stop: [{ hooks: [stopHook] }] },
      spawnClaudeCodeProcess,
      ...(run.model !== null ? { model: run.model } : {}),
      ...(run.effort !== null ? { effort: run.effort } : {}),
      ...(run.resume
        ? {
            resume: run.resume.agentSessionId,
            ...(run.resume.at !== undefined ? { resumeSessionAt: run.resume.at } : {}),
          }
        : {}),
    };

    const q: Query = query({ prompt: promptQueue, options });

    // #376: fire-and-forget -- never blocks this run on the picker's own
    // data. A failure here just leaves modelsCache null, so models() keeps
    // serving the alias fallback and the next run's start() tries again.
    // Deferred into the promise chain itself (Promise.resolve().then(...))
    // rather than calling q.supportedModels() directly, so a query mock
    // that doesn't implement it (an older SDK, or a test double) rejects
    // instead of throwing synchronously past the .catch below.
    // The same answer is this run's account's list for defaults().
    const runAccount = accountKey(run.instance.env);
    if (modelsCache === null || !accountModels.has(runAccount)) {
      void Promise.resolve()
        .then(() => q.supportedModels())
        .then((list) => {
          const listed = toRunnerModels(list);
          if (modelsCache === null) modelsCache = listed;
          if (!accountModels.has(runAccount)) accountModels.set(runAccount, listed);
        })
        .catch(() => undefined);
    }

    async function translateMessage(msg: SDKMessage): Promise<void> {
      if (msg.type === "system" && msg.subtype === "init") {
        state.agentSessionId = msg.session_id;
        decideEffortLearning(msg.model);
        const origins = portuniOrigins();
        if (origins.length > 0) {
          void Promise.resolve()
            .then(() => q.mcpServerStatus())
            .then((statuses) => {
              const names = inheritedPortuniConnectors(statuses, origins);
              state.disabledToolPrefixes = names.map(mcpToolPrefix);
              state.disabledConnectors = names;
              return Promise.all(names.map((name) => q.toggleMcpServer(name, false)));
            })
            .catch(() => undefined);
        }
        return;
      }
      if (msg.type === "system" && msg.subtype === "compact_boundary") {
        for (const e of translateCompactBoundary(msg, state, run.runId)) sink(e);
        return;
      }
      // #499: a subagent's own frames (Agent/Task tool; parent_tool_use_id
      // set) are not the main agent's: its text is no reply, and its model
      // and usage describe another context -- translating them overwrote
      // state.model and drove the ring to the subagent's window. Only its
      // tool calls translate, nested under the main agent's Task call
      // (`parent_tool_use_id`), so the chat shows what the subagent does.
      // The main agent's Task tool_use and its tool_result are top-level
      // frames and translate as before.
      const subagentParentId = subagentParent(msg);
      if (subagentParentId !== null) {
        if (msg.type === "assistant" && !isSyntheticErrorMessage(msg)) {
          await translateSubagentAssistantMessage(msg, subagentParentId, state, run.cwd, sink);
        } else if (msg.type === "user") {
          translateUserMessage(msg, state, sink);
        }
        return;
      }
      if (msg.type === "assistant") {
        const command = localCommandOutput(msg, pendingSlash);
        if (command !== null) {
          for (const block of Array.isArray(msg.message.content) ? msg.message.content : []) {
            if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
              sink({ kind: "assistant_message", payload: { text: block.text, command } });
            }
          }
          return;
        }
      }
      if (msg.type === "assistant" && isSyntheticErrorMessage(msg)) return;
      if (msg.type === "assistant") {
        checkTurnModel(msg.message.model);
        if (msg.message.content.some((block) => block.type === "tool_use" && block.name === "Skill")) stopEffortLearning();
        await translateAssistantMessage(msg, state, run.cwd, run.runId, sink, now);
        return;
      }
      if (msg.type === "user") {
        translateUserMessage(msg, state, sink);
        return;
      }
      if (msg.type === "stream_event") {
        translateStreamEvent(msg, state, run.runId, sink, now);
        return;
      }
      if (msg.type === "result") {
        await keepOfferedEffort(msg);
        state.latestUsage = { usage: msg.usage, total_cost_usd: msg.total_cost_usd };
        // The window comes with the result's per-model usage; the ring
        // shows a bare count until the first one (spec, known gaps).
        const modelUsage = (msg as { modelUsage?: Record<string, { contextWindow?: unknown }> }).modelUsage ?? {};
        const entry = state.model ? modelUsage[state.model] : Object.values(modelUsage)[0];
        if (entry && typeof entry.contextWindow === "number") state.contextMaxTokens = entry.contextWindow;
        const atTurnEnd = contextUsageAtTurnEnd(run.runId, state, msg.usage);
        if (atTurnEnd) sink(atTurnEnd);
        // #411: a provider limit/error ends the run. The provider's own text
        // goes into the transcript once, then the prompt stream is ended so
        // the CLI exits and the translate loop below reports the run_ended
        // this reason belongs to; endAfterProviderFailure is the bound on a
        // child that ignores the end of its stdin.
        const interrupted = state.interruptRequested && msg.subtype === "error_during_execution";
        state.interruptRequested = false;
        // #502: the turn is over; the next turn's reasoning times itself.
        state.reasoningStartedAt = null;
        state.lastResultWasInterrupt = interrupted;
        // #490: which of our sends this turn answered -- taken here, before
        // the failure branch, so a result that ends the run leaves no
        // message counted as still unanswered either.
        const consumed = consumeSendUuids(state.pendingSends, msg);
        const failure = interrupted ? null : providerResultFailure(msg);
        if (failure !== null && state.providerEndReason === null) {
          state.providerEndReason = failure.reason;
          sink({
            kind: "error",
            payload: {
              class: "provider",
              message: failure.message,
              ...(failure.code ? { code: failure.code, params: failure.params ?? {} } : {}),
            },
          });
          void endAfterProviderFailure(failure.reason);
        } else if (failure === null) {
          // The turn is over and the process waits for the next prompt: say
          // so, or the surface keeps showing the run as working.
          sink({ kind: "turn_ended", payload: { run_id: run.runId, consumed_messages: consumed } });
        }
      }
    }

    // Emits the run's single run_ended, whichever path gets here first.
    function emitRunEnded(reason: RunEndReason): void {
      if (state.runEndedEmitted) return;
      state.runEndedEmitted = true;
      sink({ kind: "run_ended", payload: { run_id: run.runId, reason, usage: state.latestUsage } });
    }

    // Marks the run over and settles every SDK-side awaiter (a question
    // nobody answered would otherwise stay pending forever -- spec: "blocks
    // ... until answered or the run ends"). Idempotent.
    function finalizeEnded(): void {
      if (state.ended) return;
      state.ended = true;
      void releaseMcpProfile();
      for (const [requestId, pending] of state.pendingPermissions) {
        state.pendingPermissions.delete(requestId);
        pending.resolve(deny(pending.toolUseId, "run_ended"));
      }
      for (const settle of [...state.pendingElicitations.values()]) settle({ action: "cancel" });
      // Asks still waiting in line: each runs, sees the run ended and
      // answers with its own refusal without asking.
      for (const next of state.questionQueue.splice(0)) next();
      state.endedResolve();
    }

    // #411: the teardown a provider failure triggers. Normally the child
    // exits on the end of its prompt stream, the iterator finishes and the
    // loop's own completion reports the run end; this only has work left
    // when it does not -- then the escalation kills it and the run is ended
    // here instead of hanging live forever, which is the bug this fixes.
    async function endAfterProviderFailure(reason: RunEndReason): Promise<void> {
      try {
        await shutdownProcess();
      } catch {
        // Best-effort -- the run still has to end below.
      }
      if (state.ended) return;
      emitRunEnded(reason);
      finalizeEnded();
    }

    void (async () => {
      try {
        for await (const msg of q) {
          await translateMessage(msg);
        }
        // #378: the loop only ends naturally once the prompt queue itself
        // ends (close()'s own job) -- interrupt() no longer touches the
        // queue, so this is always a graceful close. session-runtime.ts's
        // own withSuspendReason is what rewrites this to "suspended" when
        // the close wasn't an explicit Uzavřít/continue. #411: a provider
        // failure ended the queue itself and left its own reason behind,
        // which withSuspendReason leaves untouched.
        emitRunEnded(state.providerEndReason ?? "completed");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (state.lastResultWasInterrupt && state.providerEndReason === null && /returned an error result/i.test(message)) {
          emitRunEnded("completed");
          return;
        }
        // #411: on a provider failure the provider's own message is already
        // in the transcript and this throw is a consequence of the teardown
        // it triggered -- exactly one error event per run.
        if (state.providerEndReason === null) {
          if (notLoggedInMessage(message)) {
            sink({
              kind: "error",
              payload: {
                class: "provider",
                message: "Claude Code is not signed in on this device.",
                code: "provider_not_logged_in",
                params: {},
              },
            });
          } else {
            sink({ kind: "error", payload: { class: "unknown", message } });
          }
        }
        emitRunEnded(state.providerEndReason ?? "error");
      } finally {
        finalizeEnded();
      }
    })();

    // Waits up to `ms` for the run to end on its own; true when it did.
    async function endedWithin(ms: number): Promise<boolean> {
      const abort = new AbortController();
      try {
        await Promise.race([
          state.endedPromise,
          waitForPidDeadOrTimeout(state.capturedPid, closePollIntervalMs, ms, abort.signal),
        ]);
      } finally {
        abort.abort();
      }
      return state.ended || (state.capturedPid !== null && !isProcessAlive(state.capturedPid));
    }

    // The profile ledger's holds of this run, released once the
    // process is gone (the CLI no longer writes the file then). A hold
    // that lands after this releases itself (setMcpServer).
    function releaseMcpProfile(): Promise<void> {
      state.mcpProfileRelease ??= state.mcpProfileHeld ? mcpProfileLedger.release(run.runId) : Promise.resolve();
      return state.mcpProfileRelease;
    }

    // Spec, "Process lifecycle": end stdin (the prompt stream), 2 s,
    // SIGTERM, 5 s, SIGKILL. Each step is skipped as soon as the run ends
    // on its own or the child is confirmed dead; a run whose child is
    // already gone (crashed, killed out of band) therefore returns almost
    // immediately instead of waiting for the SDK's own iterator to notice.
    // Shared by close() and #411's provider-failure teardown.
    async function shutdownProcess(): Promise<void> {
      if (state.ended) return;
      promptQueue.end();
      if (await endedWithin(closeGraceMs)) return;
      if (state.capturedPid === null) {
        // Nothing to signal (the pid was never captured): fall back to the
        // bounded wait for the SDK to finish.
        await endedWithin(closeTimeoutMs);
        return;
      }
      signalProcessGroup(state.capturedPid, "SIGTERM");
      if (await endedWithin(closeTermMs)) return;
      signalProcessGroup(state.capturedPid, "SIGKILL");
      await endedWithin(closeTimeoutMs);
    }

    const handle: RunHandle = {
      async send(text: string): Promise<void> {
        // #489: the run is over, or a close()/provider-failure teardown has
        // already ended the prompt stream (providerEndReason is set one
        // microtask before endAfterProviderFailure gets to end it, so it
        // counts as ending too). Pushing here would buffer the message into
        // a stream the CLI no longer reads; the runtime instead waits for
        // the run to end and delivers it to the next one.
        if (state.ended || state.providerEndReason !== null || promptQueue.isEnded()) {
          throw new RunEndedError("send: the run has ended, the message was not delivered");
        }
        pushPrompt(text);
      },
      async answer(requestId: string, decision: QuestionDecision): Promise<void> {
        const elicitation = state.pendingElicitations.get(requestId);
        if (elicitation) {
          elicitation(decision.value === true ? { action: "accept" } : { action: "decline" });
          return;
        }
        const pending = state.pendingPermissions.get(requestId);
        if (!pending) return;
        state.pendingPermissions.delete(requestId);
        if (pending.type === "input") {
          // AskUserQuestion (input-type ask, #492): the tool reads the
          // user's reply from `answers`, keyed by question text. `false` is
          // the user's refusal; a bare `true` carries no answer, and the
          // model is told so plainly instead of being handed an allow with
          // nothing answered.
          if (typeof decision.value === "string" || (typeof decision.value === "object" && decision.value !== null)) {
            const answers = askUserQuestionAnswers(pending.input, decision.value);
            pending.resolve({ behavior: "allow", updatedInput: { ...pending.input, answers } });
          } else if (decision.value === false) {
            pending.resolve(deny(pending.toolUseId, "denied_by_user"));
          } else {
            pending.resolve(deny(pending.toolUseId, "not_answered"));
          }
        } else if (decision.value === true) {
          pending.resolve({ behavior: "allow", updatedInput: pending.input });
        } else {
          // `false`, or text where an approval was asked: never an allow.
          pending.resolve(deny(pending.toolUseId, "denied_by_user"));
        }
      },
      // #378 ("Stop, not Přerušit"): cancels the CURRENT TURN only
      // (Query.interrupt()) -- the process, the prompt queue and the run
      // all stay alive, so the very next send() is an ordinary message.
      // Ending the queue (and therefore the run) belongs to close() alone.
      async interrupt(): Promise<void> {
        if (state.ended) return;
        state.interruptRequested = true;
        // #509: Stop closes an open connector dialog (and drops the ones
        // waiting in line) with `cancel`; the SDK leaves them open.
        for (const stopDialog of [...state.elicitationStops]) stopDialog();
        // #502: the stopped turn's thinking never completes; its start must
        // not carry over into the next turn's duration.
        state.reasoningStartedAt = null;
        try {
          await q.interrupt();
        } catch {
          // Best-effort -- the process may already be gone.
        }
      },
      async close(): Promise<void> {
        await shutdownProcess();
        if (state.ended) await releaseMcpProfile();
      },
      async setModel(model: string | null): Promise<void> {
        if (state.ended) return;
        stopEffortLearning();
        await q.setModel(model ?? undefined);
      },
      // A control request beside the turn, never a turn of its own.
      // `summary` answers from the last response's usage and local
      // estimates; `full` would spend a token-count API call per category.
      async contextUsage(): Promise<RunnerContextBreakdown> {
        if (state.ended) throw new RunEndedError("contextUsage: the run has ended");
        const stop = new AbortController();
        try {
          const usage = await Promise.race([
            q.getContextUsage({ detail: "summary" }),
            sleep(modelsProbeTimeoutMs, stop.signal).then(() => null),
          ]);
          if (usage === null) throw new Error("the runner did not answer its context usage request in time");
          return contextBreakdown(usage);
        } finally {
          stop.abort();
        }
      },
      async mcpServers(): Promise<RunnerMcpServer[]> {
        if (state.ended) throw new RunEndedError("mcpServers: the run has ended");
        const statuses = await withinTimeout(q.mcpServerStatus(), modelsProbeTimeoutMs, "MCP server status");
        // Recognised by URL as well as by the init-time switch-off, so a
        // connector to this Portuni stays managed when that switch-off
        // did not land.
        const portuniConnectors = inheritedPortuniConnectors(statuses, portuniOrigins());
        return liveMcpServers(statuses, [...state.disabledConnectors, ...portuniConnectors]);
      },
      // For this run only. The CLI also writes an on/off switch into the
      // profile; the profile ledger snapshots the server first and writes
      // the snapshot back when the run ends (claude-mcp-profile.ts).
      async setMcpServer(name: string, action: RunnerMcpServerAction): Promise<void> {
        if (state.ended) throw new RunEndedError("setMcpServer: the run has ended");
        const origins = portuniOrigins();
        const managed =
          name === PORTUNI_MCP_SERVER ||
          state.disabledConnectors.includes(name) ||
          (origins.length > 0 &&
            inheritedPortuniConnectors(
              await withinTimeout(q.mcpServerStatus(), modelsProbeTimeoutMs, "MCP server status"),
              origins,
            ).includes(name));
        if (managed) throw new Error(`setMcpServer: ${name} is managed by Portuni`);
        if (action === "reconnect") {
          await withinTimeout(q.reconnectMcpServer(name), mcpListTimeoutMs, "MCP server reconnect");
          return;
        }
        // Held before the await, so the run's release (queued behind the
        // hold) drops it even when the run ends meanwhile.
        const profiles = claudeProfileConfigPaths(run.instance.env, run.cwd);
        state.mcpProfileHeld = true;
        await mcpProfileLedger.hold(run.runId, profiles, name);
        if (state.ended) {
          // The run ended while the hold waited: its release may have run
          // before the hold did.
          await mcpProfileLedger.release(run.runId);
          throw new RunEndedError("setMcpServer: the run has ended");
        }
        try {
          await withinTimeout(q.toggleMcpServer(name, action === "enable"), mcpListTimeoutMs, `MCP server ${action}`);
        } finally {
          // A rejected switch may have been applied (and written) too.
          void mcpProfileLedger.settle(profiles, name);
        }
      },
      agentSessionId(): string | null {
        return state.agentSessionId;
      },
      pid(): number | null {
        return state.capturedPid;
      },
    };
    return handle;
  }

  async function withinTimeout<T>(op: Promise<T>, ms: number, what: string): Promise<T> {
    const stop = new AbortController();
    try {
      const answer = await Promise.race([op.then((value) => ({ value })), sleep(ms, stop.signal).then(() => null)]);
      if (answer === null) throw new Error(`the runner did not answer its ${what} request in time`);
      return answer.value;
    } finally {
      stop.abort();
    }
  }

  // The profile's servers without a live run. The CLI connects to each
  // one to report its state; its output carries no credential, and only
  // the parsed rows leave this function. It runs in the neutral folder,
  // never the thread's: there the CLI would also start the folder's
  // approved `.mcp.json` servers, content the runs do not load. The
  // servers the profile configures for the thread's folder alone are
  // added from the profile file, unchecked (folderMcpServers).
  async function listMcpServers(input: {
    instanceEnv: Readonly<Record<string, string>>;
    cwd?: string;
  }): Promise<RunnerMcpServer[]> {
    const executable = await resolveExecutable();
    if (executable === null) throw new Error("no `claude` executable found");
    const stdout = await new Promise<string>((resolve, reject) => {
      exec(
        executable,
        ["mcp", "list"],
        {
          timeout: mcpListTimeoutMs,
          cwd: execCwd(),
          env: buildEnv(input.instanceEnv),
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, out) => {
          if (err) {
            const e = err as Error & { code?: unknown; signal?: unknown };
            reject(new Error(`\`claude mcp list\` failed (${String(e.code ?? e.signal ?? "error")})`));
            return;
          }
          resolve(out?.toString() ?? "");
        },
      );
    });
    const listed = parseClaudeMcpList(stdout, portuniOrigins());
    if (!input.cwd) return listed;
    const names = new Set(listed.map((m) => m.name));
    const local = await profileFolderMcpServers(input.instanceEnv, input.cwd);
    return [...listed, ...local.filter((m) => !names.has(m.name))];
  }

  // The profile's servers for one folder (`projects[<folder>].mcpServers`
  // under the folder's path or its real path), read from the file the CLI
  // reads (`.config.json` while it exists). An unreadable profile has none.
  async function profileFolderMcpServers(
    instanceEnv: Readonly<Record<string, string>>,
    folder: string,
  ): Promise<RunnerMcpServer[]> {
    const real = await realpath(folder).catch(() => folder);
    for (const path of claudeProfileConfigPaths(instanceEnv, execCwd())) {
      const text = await readFile(path, "utf8").catch(() => null);
      if (text === null) continue;
      try {
        return folderMcpServers(JSON.parse(text), [folder, real]);
      } catch {
        return [];
      }
    }
    return [];
  }

  // `claude mcp login <name>` with the instance's env, in a pseudo-
  // terminal (mcpLoginCommand). A server the profile configures for the
  // thread's folder alone is signed in to from that folder, where the CLI
  // finds it; every other name from the neutral folder, so a `.mcp.json`
  // in the thread's folder is never what the name resolves to. Its output
  // holds the authorization URL; it is kept in memory to read the outcome
  // and never logged.
  async function loginMcpServer(input: {
    instanceEnv: Readonly<Record<string, string>>;
    name: string;
    signal: AbortSignal;
    cwd?: string;
  }): Promise<RunnerMcpLoginResult> {
    if (input.signal.aborted) return { ok: false, error: "cancelled" };
    const executable = await resolveExecutable();
    if (input.signal.aborted) return { ok: false, error: "cancelled" };
    if (executable === null) return { ok: false, error: "failed" };
    const env = buildEnv(input.instanceEnv);
    for (const key of BROWSER_ENV_KEYS) {
      const value = process.env[key];
      if (value && env[key] === undefined) env[key] = value;
    }
    const command = mcpLoginCommand(executable, input.name, env, platform);
    const folder = input.cwd;
    const local =
      folder !== undefined &&
      (await profileFolderMcpServers(input.instanceEnv, folder)).some((m) => m.name === input.name);
    if (input.signal.aborted) return { ok: false, error: "cancelled" };
    const cwd = local ? folder : execCwd();
    return new Promise<RunnerMcpLoginResult>((resolve) => {
      let output = "";
      let settled = false;
      let ending: "cancelled" | "timeout" | null = null;
      let kill: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcess;
      const finish = (result: RunnerMcpLoginResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (kill !== undefined) clearTimeout(kill);
        input.signal.removeEventListener("abort", onAbort);
        output = "";
        resolve(result);
      };
      const end = (why: "cancelled" | "timeout") => {
        if (ending !== null) return;
        ending = why;
        const pid = child?.pid;
        if (pid !== undefined) signalProcessGroup(pid, "SIGTERM");
        child?.stdin?.destroy();
        // A wrapper that outlives SIGTERM is killed; the sign-in never
        // stays "running" after a cancel or a timeout.
        kill = setTimeout(() => {
          if (pid !== undefined) signalProcessGroup(pid, "SIGKILL");
          finish({ ok: false, error: why });
        }, DEFAULT_CLOSE_TERM_MS);
        kill.unref?.();
      };
      const onAbort = () => end("cancelled");
      const timer = setTimeout(() => end("timeout"), mcpLoginTimeoutMs);
      try {
        child = spawnLogin(command.file, command.args, {
          cwd,
          env: command.env,
          detached: platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        finish({ ok: false, error: "failed" });
        return;
      }
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted) onAbort();
      // stdin stays open and unwritten: at EOF the CLI gives up waiting.
      child.stdin?.on("error", () => undefined);
      const collect = (chunk: Buffer | string) => {
        if (output.length < MCP_LOGIN_OUTPUT_LIMIT) output += chunk.toString();
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      child.on("error", () => finish({ ok: false, error: "failed" }));
      child.on("close", (code) => {
        if (ending !== null) finish({ ok: false, error: ending });
        else finish(mcpLoginOutcome(code, output));
      });
    });
  }

  return {
    id: "claude",
    detect,
    start,
    models,
    defaults,
    capabilities,
    listMcpServers,
    loginMcpServer,
  };
}
