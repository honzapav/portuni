// The thread's MCP server panel on the Claude runner: the parser of
// `claude mcp list` (real CLI 2.1.353 output), the outcome of a
// `claude mcp login` run, how that run is started (argv, never a shell
// string holding the name), the adapter's listMcpServers/loginMcpServer
// against a fake CLI, and the live run's mcpServers/setMcpServer.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { McpServerStatus, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeAdapter, type CreateClaudeAdapterDeps } from "../apps/server/domain/runner/adapters/claude.js";
import {
  liveMcpServers,
  mcpLoginCommand,
  mcpLoginOutcome,
  parseClaudeMcpList,
} from "../apps/server/domain/runner/claude-mcp.js";
import type { RunStart } from "../apps/server/domain/runner/types.js";
import { queryFrom, sdkMessage } from "./helpers/sdk-fakes.js";

const SAMPLE_A = `Checking MCP server health…

stdio-ok: /bin/cat - - Not checked (folder not trusted; run \`claude\` here)
remote-x: https://example.invalid/mcp (HTTP) - ✘ Failed to connect — ERR_PROXY_TUNNEL: Proxy refused to open a tunnel: 403 Forbidden
broken: /nonexistent/bin - ✘ Failed to connect — ENOENT: no such file or directory, posix_spawn '/nonexistent/bin'
sse-x: https://example.com/sse (SSE) - ✘ Failed to connect — SSE error: Proxy refused to open a tunnel: 403 Forbidden
authy: http://127.0.0.1:8765/mcp (HTTP) - ! Needs authentication
good-one: python3 /tmp/mcpok.py - ✔ Connected
plug-ish: http://127.0.0.1:8765/mcp (HTTP) - ! Needs authentication
`;
const SAMPLE_B = "No MCP servers configured. Use `claude mcp add` to add a server.";

const AUTH_STATE = "state=XYZ-SECRET-STATE-41";
const AUTH_URL = `http://127.0.0.1:8765/authorize?response_type=code&client_id=abc&${AUTH_STATE}`;
const LOGIN_OK = `Starting authentication for "authy"…\nIf the browser didn't open, visit:\n  ${AUTH_URL}\n\nWaiting for authorization… (^C to cancel)\nOr paste the redirect URL here: \nAuthenticated with "authy". Its tools are now available in Claude Code.`;
const LOGIN_NOT_TTY = `Starting authentication for "authy"…\nCouldn't complete authentication for "authy": this isn't an interactive terminal. Re-run in one — e.g. \`ssh -t\` — and paste the redirect URL when prompted.`;

describe("parseClaudeMcpList", () => {
  it("reads every status phrase of a real `claude mcp list`", () => {
    const rows = parseClaudeMcpList(SAMPLE_A, []);
    assert.deepEqual(
      rows.map((r) => [r.name, r.origin, r.status, r.managed, r.remote]),
      [
        ["stdio-ok", "profile", "unknown", false, false],
        ["remote-x", "profile", "failed", false, true],
        ["broken", "profile", "failed", false, false],
        ["sse-x", "profile", "failed", false, true],
        ["authy", "profile", "needs_auth", false, true],
        ["good-one", "profile", "connected", false, false],
        ["plug-ish", "profile", "needs_auth", false, true],
      ],
    );
    assert.equal(
      rows.find((r) => r.name === "remote-x")?.error,
      "ERR_PROXY_TUNNEL: Proxy refused to open a tunnel: 403 Forbidden",
    );
    assert.equal(
      rows.find((r) => r.name === "broken")?.error,
      "ENOENT: no such file or directory, posix_spawn '/nonexistent/bin'",
    );
    assert.equal(rows.find((r) => r.name === "authy")?.error, null);
    assert.equal(rows.find((r) => r.name === "stdio-ok")?.error, null);
  });

  it("an empty profile lists nothing", () => {
    assert.deepEqual(parseClaudeMcpList(SAMPLE_B, []), []);
    assert.deepEqual(parseClaudeMcpList("", []), []);
  });

  it("plugins, claude.ai connectors, a connector to this Portuni, an unknown phrase and colour codes", () => {
    const ESC = String.fromCharCode(27);
    const out = [
      "plugin:ctx:ctx: npx ctx - ✔ Connected",
      "claude.ai Portuni: https://portuni.example.com/mcp - ✔ Connected",
      "claude.ai Gmail: https://gmail.mcp.claude.com/mcp - ! Needs authentication",
      "odd: /bin/odd - ? Something new the CLI says",
      `coloured: /bin/c - ${ESC}[32m✔ Connected${ESC}[39m`,
      `coloured-fail: /bin/d - ${ESC}[31m✘ Failed to connect — boom${ESC}[39m`,
    ].join("\n");
    const rows = parseClaudeMcpList(out, ["https://portuni.example.com"]);
    assert.deepEqual(
      rows.map((r) => [r.name, r.origin, r.status, r.managed, r.remote]),
      [
        ["plugin:ctx:ctx", "plugin", "connected", false, false],
        ["claude.ai Portuni", "portuni", "connected", true, true],
        ["claude.ai Gmail", "profile", "needs_auth", false, true],
        ["odd", "profile", "unknown", false, false],
        ["coloured", "profile", "connected", false, false],
        ["coloured-fail", "profile", "failed", false, false],
      ],
    );
    assert.equal(rows.find((r) => r.name === "coloured-fail")?.error, "boom");
    // Without the origin, the same connector is the profile's.
    const other = parseClaudeMcpList("claude.ai Portuni: https://portuni.example.com/mcp - ✔ Connected", []);
    assert.deepEqual([other[0].origin, other[0].managed], ["profile", false]);
  });
});

describe("liveMcpServers", () => {
  it("maps the live run's statuses, origins and transports", () => {
    const statuses: McpServerStatus[] = [
      { name: "portuni", status: "connected", scope: "dynamic", config: { type: "http", url: "http://x/mcp" } },
      { name: "authy", status: "needs-auth", scope: "user", config: { type: "http", url: "http://127.0.0.1:8765/mcp" } },
      { name: "sse-x", status: "failed", error: "boom", config: { type: "sse", url: "https://example.com/sse" } },
      { name: "stdio", status: "pending", config: { type: "stdio", command: "x" } },
      { name: "ctx", status: "connected", source: "plugin", config: { type: "stdio", command: "npx" } },
      { name: "plugin:a:b", status: "disabled" },
      { name: "claude.ai Portuni Tempo", status: "disabled", scope: "claudeai", config: { type: "claudeai-proxy", url: "u", id: "i" } },
      { name: "claude.ai Asana", status: "connected", scope: "claudeai", config: { type: "claudeai-proxy", url: "u", id: "i" } },
    ];
    const rows = liveMcpServers(statuses, ["claude.ai Portuni Tempo"]);
    assert.deepEqual(
      rows.map((r) => [r.name, r.origin, r.status, r.error, r.managed, r.remote]),
      [
        ["portuni", "portuni", "connected", null, true, true],
        ["authy", "profile", "needs_auth", null, false, true],
        ["sse-x", "profile", "failed", "boom", false, true],
        ["stdio", "profile", "pending", null, false, false],
        ["ctx", "plugin", "connected", null, false, false],
        ["plugin:a:b", "plugin", "disabled", null, false, false],
        ["claude.ai Portuni Tempo", "portuni", "disabled", null, true, true],
        ["claude.ai Asana", "profile", "connected", null, false, true],
      ],
    );
  });
});

describe("mcpLoginOutcome", () => {
  it("reads each real outcome", () => {
    assert.deepEqual(mcpLoginOutcome(0, LOGIN_OK), { ok: true, next_start: false });
    assert.deepEqual(mcpLoginOutcome(1, LOGIN_NOT_TTY), { ok: false, error: "not_interactive" });
    assert.deepEqual(mcpLoginOutcome(1, 'No MCP server named "nonexist". Configured servers: authy, broken'), {
      ok: false,
      error: "not_found",
    });
    assert.deepEqual(
      mcpLoginOutcome(1, `"good-one" doesn't support OAuth login — it's only available for HTTP and SSE servers.`),
      { ok: false, error: "unsupported" },
    );
    assert.deepEqual(
      mcpLoginOutcome(
        0,
        "Opening claude.ai…\nOnce authorized on claude.ai, the connector will be available the next time you start Claude Code.",
      ),
      { ok: true, next_start: true },
    );
    assert.deepEqual(mcpLoginOutcome(1, "something else entirely"), { ok: false, error: "failed" });
    assert.deepEqual(mcpLoginOutcome(null, "killed"), { ok: false, error: "failed" });
    assert.deepEqual(mcpLoginOutcome(0, "something else entirely"), { ok: true, next_start: false });
  });
});

describe("mcpLoginCommand", () => {
  const NASTY = 'x"; rm -rf ~; "';
  it("darwin: script(1) with the name as one argv element", () => {
    const cmd = mcpLoginCommand("/bin/claude", NASTY, { CLAUDE_CONFIG_DIR: "/cfg" }, "darwin");
    assert.equal(cmd.file, "/usr/bin/script");
    assert.deepEqual(cmd.args, ["-q", "/dev/null", "/bin/claude", "mcp", "login", NASTY]);
    assert.equal(cmd.env.CLAUDE_CONFIG_DIR, "/cfg");
  });

  it("linux: the name and the executable travel in env, never in the shell string", () => {
    const cmd = mcpLoginCommand("/bin/claude", NASTY, { CLAUDE_CONFIG_DIR: "/cfg" }, "linux");
    assert.equal(cmd.file, "script");
    assert.equal(cmd.args.some((a) => a.includes(NASTY) || a.includes("rm -rf")), false);
    assert.equal(cmd.args.some((a) => a.includes("/bin/claude")), false);
    assert.equal(cmd.env.PORTUNI_MCP_SERVER, NASTY);
    assert.equal(cmd.env.PORTUNI_CLAUDE_BIN, "/bin/claude");
    assert.equal(cmd.env.CLAUDE_CONFIG_DIR, "/cfg");
  });

  it("elsewhere: the CLI itself, argv only", () => {
    const cmd = mcpLoginCommand("C:\\claude.exe", NASTY, {}, "win32");
    assert.equal(cmd.file, "C:\\claude.exe");
    assert.deepEqual(cmd.args, ["mcp", "login", NASTY]);
  });
});

describe("Claude adapter listMcpServers (fake CLI)", () => {
  it("runs `claude mcp list` with the instance env and parses it", async () => {
    const seen: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const exec: CreateClaudeAdapterDeps["exec"] = (
      file: string,
      args: readonly string[],
      opts: { env?: NodeJS.ProcessEnv },
      cb: (e: Error | null, out: string, err: string) => void,
    ): void => {
      seen.push({ file, args, env: opts.env });
      cb(null, SAMPLE_A, "");
    };
    const adapter = createClaudeAdapter({ exec, resolveExecutable: async () => "/fake/bin/claude", portuniOrigins: () => [] });
    const rows = await adapter.listMcpServers?.({ instanceEnv: { CLAUDE_CONFIG_DIR: "/cfg/work" } });
    assert.equal(rows?.length, 7);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].file, "/fake/bin/claude");
    assert.deepEqual(seen[0].args, ["mcp", "list"]);
    assert.equal(seen[0].env?.CLAUDE_CONFIG_DIR, "/cfg/work");
  });

  it("a failed CLI rejects without its output", async () => {
    const exec: CreateClaudeAdapterDeps["exec"] = (
      _f: string,
      _a: readonly string[],
      _o: unknown,
      cb: (e: Error | null, out: string, err: string) => void,
    ): void => {
      cb(Object.assign(new Error("Command failed: claude mcp list\nSTDERR-SECRET"), { code: 2 }), "STDOUT-SECRET", "STDERR-SECRET");
    };
    const adapter = createClaudeAdapter({ exec, resolveExecutable: async () => "/fake/bin/claude" });
    await assert.rejects(adapter.listMcpServers!({ instanceEnv: {} }), (err: Error) => {
      assert.match(err.message, /claude mcp list/);
      assert.equal(err.message.includes("STDOUT-SECRET"), false);
      assert.equal(err.message.includes("STDERR-SECRET"), false);
      return true;
    });
  });

  it("no executable rejects", async () => {
    const adapter = createClaudeAdapter({ resolveExecutable: async () => null });
    await assert.rejects(adapter.listMcpServers!({ instanceEnv: {} }));
  });
});

type FakeChild = ChildProcess & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough };

function fakeChild(pid: number): FakeChild {
  // Only the surface the adapter touches: events, pid and the three pipes.
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  return child as never;
}

function fakeSpawn(pid = 424242) {
  const spawned: Array<{ file: string; args: readonly string[]; env: Record<string, string>; detached: boolean; child: FakeChild }> = [];
  const spawnLogin: NonNullable<CreateClaudeAdapterDeps["spawnLogin"]> = (file, args, options) => {
    const child = fakeChild(pid);
    spawned.push({ file, args, env: options.env, detached: options.detached, child });
    return child;
  };
  return { spawnLogin, spawned };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), "condition never held");
}

describe("Claude adapter loginMcpServer (fake CLI)", () => {
  it("darwin: the name is one argv element; a success is read and its URL never printed", async (t) => {
    const lines: string[] = [];
    for (const m of ["log", "warn", "error", "info", "debug"] as const) {
      t.mock.method(console, m, (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    const fake = fakeSpawn();
    const name = 'x"; rm -rf ~; "';
    const adapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "darwin",
      resolveExecutable: async () => "/fake/bin/claude",
      warn: (line) => void lines.push(line),
    });
    const pending = adapter.loginMcpServer!({
      instanceEnv: { CLAUDE_CONFIG_DIR: "/cfg/work" },
      name,
      signal: new AbortController().signal,
    });
    await until(() => fake.spawned.length === 1);
    const { file, args, env, detached, child } = fake.spawned[0];
    assert.equal(file, "/usr/bin/script");
    assert.deepEqual(args, ["-q", "/dev/null", "/fake/bin/claude", "mcp", "login", name]);
    assert.equal(env.CLAUDE_CONFIG_DIR, "/cfg/work");
    assert.equal(detached, true, "its own process group, so a cancel ends the CLI under script(1)");
    child.stdout.write(LOGIN_OK);
    await new Promise((r) => setImmediate(r));
    child.emit("close", 0);
    assert.deepEqual(await pending, { ok: true, next_start: false });
    assert.equal(lines.some((l) => l.includes(AUTH_STATE) || l.includes("authorize?")), false, lines.join("\n"));
  });

  it("linux: the name reaches the CLI through env only", async () => {
    const fake = fakeSpawn();
    const adapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "linux",
      resolveExecutable: async () => "/fake/bin/claude",
    });
    const pending = adapter.loginMcpServer!({ instanceEnv: {}, name: "authy", signal: new AbortController().signal });
    await until(() => fake.spawned.length === 1);
    const { file, args, env, child } = fake.spawned[0];
    assert.equal(file, "script");
    assert.equal(args.includes("authy"), false);
    assert.equal(env.PORTUNI_MCP_SERVER, "authy");
    assert.equal(env.PORTUNI_CLAUDE_BIN, "/fake/bin/claude");
    child.stderr.write(LOGIN_NOT_TTY);
    await new Promise((r) => setImmediate(r));
    child.emit("close", 1);
    assert.deepEqual(await pending, { ok: false, error: "not_interactive" });
  });

  it("an abort ends the process group and answers cancelled", async (t) => {
    const fake = fakeSpawn(515151);
    const kills: Array<[number, string | number | undefined]> = [];
    t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      kills.push([pid, signal]);
      setImmediate(() => fake.spawned[0]?.child.emit("close", null));
      return true;
    });
    const adapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "darwin",
      resolveExecutable: async () => "/fake/bin/claude",
    });
    const stop = new AbortController();
    const pending = adapter.loginMcpServer!({ instanceEnv: {}, name: "authy", signal: stop.signal });
    await until(() => fake.spawned.length === 1);
    fake.spawned[0].child.stdout.write(LOGIN_OK.split("Authenticated")[0]);
    stop.abort();
    assert.deepEqual(await pending, { ok: false, error: "cancelled" });
    assert.deepEqual(kills[0], [-515151, "SIGTERM"]);
  });

  it("a sign-in nobody finishes times out", async (t) => {
    const fake = fakeSpawn(616161);
    const kills: number[] = [];
    t.mock.method(process, "kill", (pid: number) => {
      kills.push(pid);
      setImmediate(() => fake.spawned[0]?.child.emit("close", null));
      return true;
    });
    const adapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "darwin",
      resolveExecutable: async () => "/fake/bin/claude",
      mcpLoginTimeoutMs: 1,
    });
    const result = await adapter.loginMcpServer!({ instanceEnv: {}, name: "authy", signal: new AbortController().signal });
    assert.deepEqual(result, { ok: false, error: "timeout" });
    assert.deepEqual(kills, [-616161]);
  });

  it("an already-aborted signal spawns nothing; a spawn failure or no executable is failed", async () => {
    const fake = fakeSpawn();
    const stop = new AbortController();
    stop.abort();
    const adapter = createClaudeAdapter({ spawnLogin: fake.spawnLogin, platform: "darwin", resolveExecutable: async () => "/c" });
    assert.deepEqual(await adapter.loginMcpServer!({ instanceEnv: {}, name: "a", signal: stop.signal }), {
      ok: false,
      error: "cancelled",
    });
    assert.equal(fake.spawned.length, 0);

    // A cancel that lands while the executable is being looked up.
    const late = new AbortController();
    const lateAdapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "darwin",
      resolveExecutable: async () => {
        late.abort();
        return "/c";
      },
    });
    assert.deepEqual(await lateAdapter.loginMcpServer!({ instanceEnv: {}, name: "a", signal: late.signal }), {
      ok: false,
      error: "cancelled",
    });
    assert.equal(fake.spawned.length, 0);

    const throwing = createClaudeAdapter({
      spawnLogin: () => {
        throw new Error("ENOENT");
      },
      platform: "darwin",
      resolveExecutable: async () => "/c",
    });
    assert.deepEqual(await throwing.loginMcpServer!({ instanceEnv: {}, name: "a", signal: new AbortController().signal }), {
      ok: false,
      error: "failed",
    });

    const none = createClaudeAdapter({ spawnLogin: fake.spawnLogin, resolveExecutable: async () => null });
    assert.deepEqual(await none.loginMcpServer!({ instanceEnv: {}, name: "a", signal: new AbortController().signal }), {
      ok: false,
      error: "failed",
    });
  });
});

function makeRunStart(): RunStart {
  return {
    sessionId: "S1",
    runId: "R1",
    cwd: "/tmp",
    brief: "Fix the bug",
    resume: null,
    orientation: "orientation text",
    instance: { id: null, env: {} },
    mcp: { url: "http://localhost:4011/mcp", token: "tok", homeNodeId: "N1", headers: { "X-Portuni-Spawn-Id": "S1" } },
    policy: "default",
    portuniRoot: "/tmp",
    mirrors: ["/tmp"],
    model: null,
    effort: null,
  };
}

describe("Claude adapter: the live run's MCP servers", () => {
  const INIT = sdkMessage({
    type: "system",
    subtype: "init",
    apiKeySource: "none",
    claude_code_version: "1.0.0",
    cwd: "/tmp",
    tools: [],
    mcp_servers: [],
    model: "claude",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: "u1",
    session_id: "agent-sess-1",
  });
  const STATUSES: McpServerStatus[] = [
    { name: "portuni", status: "connected", scope: "dynamic", config: { type: "http", url: "http://127.0.0.1:47011/mcp" } },
    {
      name: "claude.ai Portuni Tempo",
      status: "connected",
      scope: "claudeai",
      config: { type: "claudeai-proxy", url: "https://api.portuni.com/mcp", id: "x" },
    },
    { name: "authy", status: "needs-auth", scope: "user", config: { type: "http", url: "http://127.0.0.1:8765/mcp" } },
  ];

  it("lists the run's servers and acts on a profile one; Portuni's own are refused", async () => {
    const toggles: Array<[string, boolean]> = [];
    const reconnects: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const query = ((_params: { prompt: unknown; options?: Options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield INIT;
        await held;
      }
      return queryFrom(gen(), {
        mcpServerStatus: async () => STATUSES,
        supportedModels: async () => [],
        toggleMcpServer: async (name: string, enabled: boolean) => {
          toggles.push([name, enabled]);
        },
        reconnectMcpServer: async (name: string) => {
          reconnects.push(name);
        },
        interrupt: async () => undefined,
        close: () => release(),
      });
    }) as CreateClaudeAdapterDeps["query"];
    const adapter = createClaudeAdapter({ query, portuniOrigins: () => ["https://api.portuni.com"] });
    const handle = await adapter.start(makeRunStart(), () => undefined);
    await until(() => toggles.length === 1);
    assert.deepEqual(toggles, [["claude.ai Portuni Tempo", false]]);

    const rows = await handle.mcpServers!();
    assert.deepEqual(
      rows.map((r) => [r.name, r.origin, r.status, r.managed]),
      [
        ["portuni", "portuni", "connected", true],
        ["claude.ai Portuni Tempo", "portuni", "connected", true],
        ["authy", "profile", "needs_auth", false],
      ],
    );

    await assert.rejects(handle.setMcpServer!("portuni", "disable"), /managed by Portuni/);
    await assert.rejects(handle.setMcpServer!("claude.ai Portuni Tempo", "enable"), /managed by Portuni/);
    assert.equal(toggles.length, 1, "nothing reached the CLI for a managed server");

    await handle.setMcpServer!("authy", "disable");
    await handle.setMcpServer!("authy", "enable");
    await handle.setMcpServer!("authy", "reconnect");
    assert.deepEqual(toggles.slice(1), [
      ["authy", false],
      ["authy", true],
    ]);
    assert.deepEqual(reconnects, ["authy"]);
    release();
    await handle.close();
  });
});
