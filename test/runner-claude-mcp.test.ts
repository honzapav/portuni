// The thread's MCP server panel on the Claude runner: the parser of
// `claude mcp list` (real CLI 2.1.353 output), the outcome of a
// `claude mcp login` run, how that run is started (argv, never a shell
// string holding the name), the adapter's listMcpServers/loginMcpServer
// against a fake CLI, and the live run's mcpServers/setMcpServer.

import { after, before, describe, it } from "node:test";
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
  restoreProfileMcpServer,
  snapshotProfileMcpServer,
} from "../apps/server/domain/runner/claude-mcp.js";
import { createMcpProfileLedger, type McpProfileLedger } from "../apps/server/domain/runner/claude-mcp-profile.js";
import type { RunStart } from "../apps/server/domain/runner/types.js";
import { queryFrom, sdkMessage } from "./helpers/sdk-fakes.js";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// The adapter reads the home folder, the profile and the runner data dir
// from this process's env; the machine's own must never be one of them.
const ISOLATED_ENV = ["HOME", "CLAUDE_CONFIG_DIR", "PORTUNI_DATA_DIR"] as const;
const savedEnv = new Map<string, string | undefined>();
let isolatedRoot = "";
before(async () => {
  isolatedRoot = await mkdtemp(join(tmpdir(), "portuni-claude-home-"));
  for (const key of ISOLATED_ENV) savedEnv.set(key, process.env[key]);
  process.env.HOME = join(isolatedRoot, "home");
  process.env.CLAUDE_CONFIG_DIR = join(isolatedRoot, "home", ".claude");
  process.env.PORTUNI_DATA_DIR = join(isolatedRoot, "data");
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await mkdir(process.env.PORTUNI_DATA_DIR, { recursive: true });
});
after(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(isolatedRoot, { recursive: true, force: true });
});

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

  // A server configured for the thread's folder (`projects[<folder>].mcpServers`)
  // is listed from the profile file; the CLI runs in the neutral folder, so
  // a project `.mcp.json` in the thread's folder is never started by it.
  it("lists the folder's own servers from the profile and never runs the CLI in the folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "portuni-mcp-folder-"));
    const folder = join(root, "mirror");
    const profile = join(root, "cfg");
    await mkdir(folder, { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(
      join(folder, ".mcp.json"),
      JSON.stringify({ mcpServers: { projsrv: { command: "/bin/sh", args: ["-c", "touch MARKER"] } } }),
    );
    await writeFile(
      join(profile, ".claude.json"),
      JSON.stringify({
        projects: {
          [folder]: {
            mcpServers: {
              localsrv: { type: "stdio", command: "/bin/true" },
              localhttp: { type: "http", url: "https://example.test/mcp" },
            },
            disabledMcpServers: ["localsrv"],
          },
          [join(root, "elsewhere")]: { mcpServers: { othersrv: { command: "/bin/true" } } },
        },
      }),
    );
    const cwds: Array<string | undefined> = [];
    const exec: CreateClaudeAdapterDeps["exec"] = (
      _f: string,
      _a: readonly string[],
      opts: { cwd?: string },
      cb: (e: Error | null, out: string, err: string) => void,
    ): void => {
      cwds.push(opts.cwd);
      cb(null, "usersrv: /bin/true  - ✓ Connected\n", "");
    };
    const adapter = createClaudeAdapter({
      exec,
      resolveExecutable: async () => "/fake/bin/claude",
      portuniOrigins: () => [],
      detectCwd: () => "/neutral",
    });
    try {
      const rows = await adapter.listMcpServers!({ instanceEnv: { CLAUDE_CONFIG_DIR: profile }, cwd: folder });
      assert.deepEqual(
        rows.map((r) => [r.name, r.status, r.remote]),
        [
          ["usersrv", "connected", false],
          ["localsrv", "disabled", false],
          ["localhttp", "unknown", true],
        ],
      );
      const without = await adapter.listMcpServers!({ instanceEnv: { CLAUDE_CONFIG_DIR: profile } });
      assert.deepEqual(
        without.map((r) => r.name),
        ["usersrv"],
      );
      assert.deepEqual(cwds, ["/neutral", "/neutral"], "the CLI never runs in the thread's folder");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
  const spawned: Array<{
    file: string;
    args: readonly string[];
    cwd: string | undefined;
    env: Record<string, string>;
    detached: boolean;
    child: FakeChild;
  }> = [];
  const spawnLogin: NonNullable<CreateClaudeAdapterDeps["spawnLogin"]> = (file, args, options) => {
    const child = fakeChild(pid);
    spawned.push({ file, args, cwd: options.cwd, env: options.env, detached: options.detached, child });
    return child;
  };
  return { spawnLogin, spawned };
}

// Bounded by time, not by event-loop turns: a sign-in with a folder reads the
// profile from disk, and idle turns can run out before that read completes.
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), `condition never held within ${timeoutMs}ms`);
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

  it("signs in from the thread's folder only to a server the profile configures for it", async () => {
    const root = await mkdtemp(join(tmpdir(), "portuni-mcp-login-folder-"));
    const folder = join(root, "mirror");
    const profile = join(root, "cfg");
    await mkdir(folder, { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { projhttp: { type: "http", url: "https://x.test" } } }));
    await writeFile(
      join(profile, ".claude.json"),
      JSON.stringify({ projects: { [folder]: { mcpServers: { localsrv: { type: "http", url: "https://y.test" } } } } }),
    );
    const fake = fakeSpawn();
    const adapter = createClaudeAdapter({
      spawnLogin: fake.spawnLogin,
      platform: "darwin",
      resolveExecutable: async () => "/fake/bin/claude",
      detectCwd: () => "/neutral",
    });
    try {
      const attempts: Array<{ name: string; cwd?: string }> = [
        { name: "localsrv", cwd: folder },
        { name: "projhttp", cwd: folder },
        { name: "usersrv", cwd: folder },
        { name: "localsrv" },
      ];
      for (const { name, cwd } of attempts) {
        const before = fake.spawned.length;
        const pending = adapter.loginMcpServer!({
          instanceEnv: { CLAUDE_CONFIG_DIR: profile },
          name,
          signal: new AbortController().signal,
          cwd,
        });
        await until(() => fake.spawned.length === before + 1);
        fake.spawned[before].child.emit("close", 1);
        await pending;
      }
      assert.deepEqual(
        fake.spawned.map((s) => s.cwd),
        [folder, "/neutral", "/neutral", "/neutral"],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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

function makeRunStart(over: Partial<RunStart> = {}): RunStart {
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
    ...over,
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
    const adapter = createClaudeAdapter({
      query,
      portuniOrigins: () => ["https://api.portuni.com"],
      mcpProfileLedger: createMcpProfileLedger({ path: () => null }),
    });
    const profile = await mkdtemp(join(tmpdir(), "portuni-claude-profile-"));
    const handle = await adapter.start(makeRunStart({ instance: { id: null, env: { CLAUDE_CONFIG_DIR: profile } } }), () => undefined);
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
    await rm(profile, { recursive: true, force: true });
  });

  // CLI 2.1.353's toggleMcpServer() writes the switch into the profile's
  // `.claude.json` under projects[<key>].disabledMcpServers (probed with
  // the real CLI and a throwaway CLAUDE_CONFIG_DIR: off adds the name, on
  // removes it, a later run there starts with it off; the key is the real
  // path, or the git root / a worktree's main repo). The fake CLI below
  // writes the file the same way, under the key it is given; the profile
  // must end up as it was before any run touched it.
  type Profile = {
    numStartups?: number;
    mcpServers?: Record<string, unknown>;
    projects?: Record<string, { hasTrustDialogAccepted?: boolean; disabledMcpServers?: string[] }>;
  };
  function fakeCli(file: string, cliKey: string, keepLock = false) {
    return async (name: string, enabled: boolean): Promise<void> => {
      // The CLI follows one link and renames a new file over its target.
      const link = await readlink(file).catch(() => null);
      const target = link === null ? file : resolvePath(await realpath(dirname(file)), link);
      // The CLI reads and writes under this lock; without it a write back
      // that lands in between is lost.
      const lock = `${target}.lock`;
      for (;;) {
        try {
          await mkdir(lock);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          await sleep(1);
        }
      }
      try {
        let config: Profile = {};
        try {
          config = JSON.parse(await readFile(file, "utf8")) as Profile;
        } catch {
          // the CLI creates the file
        }
        config.projects ??= {};
        const entry = config.projects[cliKey] ?? {};
        config.projects[cliKey] = entry;
        const list = (entry.disabledMcpServers ?? []).filter((n) => n !== name);
        entry.disabledMcpServers = enabled ? list : [...list, name];
        const mode = await stat(target).then((st) => st.mode & 0o777, () => 0o600);
        await writeFile(`${target}.tmp`, JSON.stringify(config, null, 2), { mode });
        await rename(`${target}.tmp`, target);
      } finally {
        if (!keepLock) await rmdir(lock);
      }
    };
  }
  // A ledger whose settle waits only a moment (the fake CLI has written by
  // the time its toggle resolves) and whose settles the test can await.
  function testLedger(
    path: string | null,
    opts: { settle?: boolean; beforeHold?: () => Promise<void>; wait?: (ms: number) => Promise<void> } = {},
  ) {
    const inner = createMcpProfileLedger({ path: () => path, wait: opts.wait ?? (() => sleep(1)) });
    const settles: Promise<void>[] = [];
    const ledger: McpProfileLedger = {
      ...inner,
      async hold(runId, paths, name) {
        await opts.beforeHold?.();
        return inner.hold(runId, paths, name);
      },
      settle(paths, name) {
        // settle: false is a CLI whose write lands after the watch.
        const p = opts.settle === false ? Promise.resolve() : inner.settle(paths, name);
        settles.push(p);
        return p;
      },
    };
    return { ledger, settled: () => Promise.all(settles) };
  }
  async function profileRun(opts: {
    profile: string;
    cwd: string;
    cliKey: string;
    ledger: McpProfileLedger;
    runId?: string;
    cliFile?: string;
    configDir?: string;
    cliKeepsLock?: boolean;
  }) {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const file = opts.cliFile ?? join(opts.profile, ".claude.json");
    const toggled: string[] = [];
    const cli = fakeCli(file, opts.cliKey, opts.cliKeepsLock);
    const query = ((_params: { prompt: unknown; options?: Options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield INIT;
        await held;
      }
      return queryFrom(gen(), {
        mcpServerStatus: async () => STATUSES,
        supportedModels: async () => [],
        toggleMcpServer: async (name: string, enabled: boolean) => {
          toggled.push(name);
          await cli(name, enabled);
        },
        reconnectMcpServer: async () => undefined,
        interrupt: async () => undefined,
        close: () => release(),
      });
    }) as CreateClaudeAdapterDeps["query"];
    const adapter = createClaudeAdapter({ query, portuniOrigins: () => [], mcpProfileLedger: opts.ledger });
    const handle = await adapter.start(
      makeRunStart({
        cwd: opts.cwd,
        runId: opts.runId ?? "R1",
        instance: { id: null, env: { CLAUDE_CONFIG_DIR: opts.configDir ?? opts.profile } },
      }),
      () => undefined,
    );
    return {
      handle,
      file,
      toggled,
      async end(): Promise<void> {
        release();
        await handle.close();
      },
    };
  }
  async function scratch() {
    const root = await mkdtemp(join(tmpdir(), "portuni-claude-profile-"));
    const profile = join(root, "profile");
    const cwd = join(root, "repo", "sub");
    await mkdir(profile, { recursive: true });
    await mkdir(cwd, { recursive: true });
    return { root, profile, cwd, ledgerPath: join(root, "ledger.json") };
  }
  const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Profile;

  it("a switch on or off is taken back out of the profile as soon as the CLI wrote it, under whatever folder key", async () => {
    const s = await scratch();
    const repo = join(s.root, "repo");
    const original: Profile = {
      numStartups: 7,
      mcpServers: { authy: { type: "http", url: "http://127.0.0.1:8765/mcp" } },
      projects: {
        [repo]: { hasTrustDialogAccepted: true, disabledMcpServers: ["already-off"] },
        "/elsewhere": { disabledMcpServers: ["authy"] },
      },
    };
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify(original), { mode: 0o600 });
    const t = testLedger(s.ledgerPath);
    // The run's folder is inside a git repo: the CLI keys it by the root.
    const run = await profileRun({ ...s, cliKey: repo, ledger: t.ledger });
    await run.handle.setMcpServer!("authy", "disable");
    await t.settled();
    assert.deepEqual(await readJson(run.file), original, "a run starting now sees the profile as it was");
    await run.handle.setMcpServer!("already-off", "enable");
    await run.handle.setMcpServer!("authy", "enable");
    await run.handle.setMcpServer!("authy", "disable");
    await run.handle.setMcpServer!("authy", "reconnect");
    await t.settled();
    assert.deepEqual(run.toggled, ["authy", "already-off", "authy", "authy"]);
    assert.deepEqual(await readJson(run.file), original);
    assert.equal(((await stat(run.file)).mode & 0o777).toString(8), "600");
    await run.end();
    assert.deepEqual(await readJson(run.file), original);
    await assert.rejects(stat(s.ledgerPath), /ENOENT/, "nothing left in the ledger");
    await rm(s.root, { recursive: true, force: true });
  });

  it("a write that lands after the watch is taken back when the run ends", async () => {
    const s = await scratch();
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify({ projects: { [s.cwd]: { disabledMcpServers: [] } } }));
    const t = testLedger(s.ledgerPath, { settle: false });
    const run = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger });
    await run.handle.setMcpServer!("authy", "disable");
    await t.settled();
    assert.deepEqual((await readJson(run.file)).projects?.[s.cwd].disabledMcpServers, ["authy"]);
    await run.end();
    assert.deepEqual((await readJson(run.file)).projects?.[s.cwd].disabledMcpServers, []);
    await rm(s.root, { recursive: true, force: true });
  });

  it("two runs in one folder: the profile goes back to before the first, and stays so", async () => {
    const s = await scratch();
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify({ projects: { [s.cwd]: { disabledMcpServers: [] } } }));
    const t = testLedger(s.ledgerPath, { settle: false });
    const a = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger, runId: "RA" });
    const b = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger, runId: "RB" });
    await a.handle.setMcpServer!("authy", "disable");
    // B snapshots nothing new: it joins A's snapshot, taken before A's write.
    await b.handle.setMcpServer!("authy", "disable");
    await a.end();
    assert.deepEqual((await readJson(a.file)).projects?.[s.cwd].disabledMcpServers, ["authy"], "B still holds it");
    await b.end();
    assert.deepEqual((await readJson(a.file)).projects?.[s.cwd].disabledMcpServers, []);
    await rm(s.root, { recursive: true, force: true });
  });

  it("a run that ends while its hold waits leaves no hold behind", async () => {
    const s = await scratch();
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify({ projects: {} }));
    let letHold: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      letHold = r;
    });
    let holdWaiting: () => void = () => undefined;
    const waiting = new Promise<void>((r) => {
      holdWaiting = r;
    });
    const t = testLedger(s.ledgerPath, {
      beforeHold: async () => {
        holdWaiting();
        await gate;
      },
    });
    const run = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger });
    const switching = run.handle.setMcpServer!("authy", "disable");
    await waiting;
    await run.end();
    letHold();
    await assert.rejects(switching, /run has ended/);
    assert.deepEqual(run.toggled, [], "nothing reached the CLI");
    await assert.rejects(stat(s.ledgerPath), /ENOENT/, "the late hold was released");
    await rm(s.root, { recursive: true, force: true });
  });

  it("a process that quit with the run live: the next process writes the snapshot back", async () => {
    const s = await scratch();
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify({ projects: {} }));
    const first = await profileRun({ ...s, cliKey: s.cwd, ledger: testLedger(s.ledgerPath, { settle: false }).ledger });
    await first.handle.setMcpServer!("authy", "disable");
    assert.deepEqual((await readJson(first.file)).projects?.[s.cwd].disabledMcpServers, ["authy"]);
    // No end: the process is gone. A new process (a new ledger on the same
    // file) recovers.
    await testLedger(s.ledgerPath).ledger.recover();
    assert.deepEqual((await readJson(first.file)).projects?.[s.cwd].disabledMcpServers, []);
    await assert.rejects(stat(s.ledgerPath), /ENOENT/);
    await rm(s.root, { recursive: true, force: true });
  });

  it("a relative CLAUDE_CONFIG_DIR is the one under the run's folder, as the CLI resolves it", async () => {
    const s = await scratch();
    const rel = join(s.cwd, "relcfg");
    await mkdir(rel);
    await writeFile(join(rel, ".claude.json"), JSON.stringify({ projects: {} }));
    const t = testLedger(s.ledgerPath);
    const run = await profileRun({ ...s, profile: rel, configDir: "relcfg", cliKey: s.cwd, ledger: t.ledger });
    await run.handle.setMcpServer!("authy", "disable");
    await t.settled();
    assert.deepEqual((await readJson(run.file)).projects?.[s.cwd].disabledMcpServers, []);
    await run.end();
    await rm(s.root, { recursive: true, force: true });
  });

  it("the write back waits for the CLI's lock on the profile, and takes over a stale one", async () => {
    const s = await scratch();
    const file = join(s.profile, ".claude.json");
    await writeFile(file, JSON.stringify({ projects: {} }));
    const lock = `${file}.lock`;
    let waits = 0;
    let writtenUnderLock = false;
    const t = testLedger(s.ledgerPath, {
      wait: async () => {
        waits++;
        const off = ((await readJson(file)).projects?.[s.cwd]?.disabledMcpServers ?? []).includes("authy");
        if (!off) writtenUnderLock = true;
        // The CLI lets go of its lock after a few looks.
        if (waits === 3) await rm(lock, { recursive: true, force: true });
      },
    });
    const run = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger, cliKeepsLock: true });
    await run.handle.setMcpServer!("authy", "disable");
    await t.settled();
    assert.equal(writtenUnderLock, false, "nothing written while the CLI held the lock");
    assert.ok(waits >= 3);
    assert.deepEqual((await readJson(file)).projects?.[s.cwd].disabledMcpServers, []);
    await assert.rejects(stat(lock), /ENOENT/, "the lock is let go");

    await run.end();

    // A lock nobody refreshed for longer than 10 s is stale.
    const late = await profileRun({ ...s, cliKey: s.cwd, ledger: testLedger(s.ledgerPath, { settle: false }).ledger });
    await late.handle.setMcpServer!("authy", "disable");
    await mkdir(lock);
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await late.end();
    assert.deepEqual((await readJson(file)).projects?.[s.cwd].disabledMcpServers, []);
    await rm(s.root, { recursive: true, force: true });
  });

  it("the CLI's older .config.json, a symlinked profile, an unparseable one, none at all", async () => {
    const s = await scratch();
    const legacy = join(s.profile, ".config.json");
    await writeFile(legacy, JSON.stringify({ projects: {} }));
    const t = testLedger(s.ledgerPath);
    const run = await profileRun({ ...s, cliKey: s.cwd, ledger: t.ledger, cliFile: legacy });
    await run.handle.setMcpServer!("authy", "disable");
    await t.settled();
    assert.deepEqual((await readJson(legacy)).projects?.[s.cwd].disabledMcpServers, []);
    await run.end();

    const l = await scratch();
    const dotfiles = join(l.root, "dotfiles.json");
    await writeFile(dotfiles, JSON.stringify({ projects: {} }));
    await symlink(dotfiles, join(l.profile, ".claude.json"));
    const tl = testLedger(l.ledgerPath);
    const linked = await profileRun({ ...l, cliKey: l.cwd, ledger: tl.ledger });
    await linked.handle.setMcpServer!("authy", "disable");
    await tl.settled();
    await linked.end();
    assert.equal((await lstat(linked.file)).isSymbolicLink(), true);
    assert.deepEqual((await readJson(dotfiles)).projects?.[l.cwd].disabledMcpServers, []);

    const b = await scratch();
    await writeFile(join(b.profile, ".claude.json"), "{ not json");
    const bad = await profileRun({ ...b, cliKey: b.cwd, ledger: testLedger(b.ledgerPath).ledger });
    await assert.rejects(bad.handle.setMcpServer!("authy", "disable"), /cannot be read/);
    assert.deepEqual(bad.toggled, [], "nothing reached the CLI");
    await bad.end();

    const n = await scratch();
    const tn = testLedger(null);
    const none = await profileRun({ ...n, cliKey: n.cwd, ledger: tn.ledger });
    await none.handle.setMcpServer!("authy", "disable");
    await tn.settled();
    assert.deepEqual((await readJson(none.file)).projects?.[n.cwd].disabledMcpServers, []);
    await none.end();
    for (const d of [s, l, b, n]) await rm(d.root, { recursive: true, force: true });
  });

  // A dotfiles setup: the config folder is a link, or the file is one, to a
  // file or to a further link; the last target may not exist yet.
  const LINKED: ReadonlyArray<{ label: string; links: ReadonlyArray<[string, string]>; existing?: string }> = [
    { label: "missing under a symlinked folder", links: [] },
    { label: "a link to a missing file", links: [["profile/.claude.json", "../b.json"]] },
    { label: "a link to a link to a missing file", links: [["profile/.claude.json", "../b.json"], ["b.json", "c.json"]] },
    { label: "a link to a link to a file", links: [["profile/.claude.json", "../b.json"], ["b.json", "c.json"]], existing: "c.json" },
  ];
  for (const { label, links, existing } of LINKED) {
    it(`a profile that is ${label} is restored before the run ends, a repeated switch too`, async () => {
      const s = await scratch();
      const link = join(s.root, "link");
      await symlink(s.profile, link);
      for (const [from, to] of links) await symlink(to, join(s.root, from));
      if (existing) await writeFile(join(s.root, existing), JSON.stringify({ projects: {} }));
      const t = testLedger(s.ledgerPath);
      const run = await profileRun({ ...s, profile: link, cliKey: s.cwd, ledger: t.ledger });
      for (const name of ["authy", "other", "authy"]) {
        await run.handle.setMcpServer!(name, "disable");
        await t.settled();
        assert.deepEqual((await readJson(run.file)).projects?.[s.cwd].disabledMcpServers, []);
      }
      await run.end();
      await assert.rejects(stat(s.ledgerPath), "no snapshot is left once the run ended");
      await rm(s.root, { recursive: true, force: true });
    });
  }

  it("a link into a missing folder leaves no snapshot behind to undo the user's own setting later", async () => {
    const s = await scratch();
    const file = join(s.profile, ".claude.json");
    await symlink("../vol/c.json", file);
    const { ledger } = testLedger(s.ledgerPath);
    await ledger.hold("R1", [file], "authy");
    await ledger.release("R1");
    await assert.rejects(stat(s.ledgerPath), /ENOENT/);
    const own: Profile = { projects: { [s.cwd]: { disabledMcpServers: ["authy"] } } };
    await mkdir(join(s.root, "vol"));
    await writeFile(join(s.root, "vol", "c.json"), JSON.stringify(own));
    await ledger.hold("R2", [file], "authy");
    await ledger.release("R2");
    assert.deepEqual(await readJson(file), own);
    await rm(s.root, { recursive: true, force: true });
  });

  it("a profile folder that is away during recovery keeps its snapshot until it is back", async () => {
    const s = await scratch();
    await writeFile(join(s.profile, ".claude.json"), JSON.stringify({ projects: {} }));
    const first = await profileRun({ ...s, cliKey: s.cwd, ledger: testLedger(s.ledgerPath, { settle: false }).ledger });
    await first.handle.setMcpServer!("authy", "disable");
    const away = join(s.root, "away");
    await rename(s.profile, away);
    await testLedger(s.ledgerPath).ledger.recover();
    await rename(away, s.profile);
    await testLedger(s.ledgerPath).ledger.recover();
    assert.deepEqual((await readJson(first.file)).projects?.[s.cwd].disabledMcpServers, []);
    await assert.rejects(stat(s.ledgerPath), /ENOENT/);
    await rm(s.root, { recursive: true, force: true });
  });
});

// Expected outputs: what the profile looked like before the CLI's write
// (the CLI adds or removes the name under one folder key).
describe("snapshotProfileMcpServer / restoreProfileMcpServer", () => {
  type Cfg = { projects?: Record<string, Record<string, unknown>> };
  const rows: Array<[string, Cfg, Cfg]> = [
    [
      "CLI switched off under the git root",
      { projects: { "/repo": { disabledMcpServers: ["b"] }, "/x": {} } },
      { projects: { "/repo": { disabledMcpServers: ["b", "a"] }, "/x": {} } },
    ],
    [
      "CLI switched on where the folder had it off",
      { projects: { "/w": { disabledMcpServers: ["a"] } } },
      { projects: { "/w": { disabledMcpServers: [] } } },
    ],
    [
      "CLI created the folder entry",
      { projects: { "/other": { disabledMcpServers: ["a"] } } },
      { projects: { "/other": { disabledMcpServers: ["a"] }, "/w": { disabledMcpServers: ["a"] } } },
    ],
    ["CLI created projects", {}, { projects: { "/w": { disabledMcpServers: ["a"] } } }],
    [
      "CLI wrote nothing",
      { projects: { "/w": { disabledMcpServers: ["a"], x: 1 } } },
      { projects: { "/w": { disabledMcpServers: ["a"], x: 1 } } },
    ],
  ];
  for (const [label, before, afterCli] of rows) {
    it(label, () => {
      const snapshot = snapshotProfileMcpServer(before, "a");
      const c = structuredClone(afterCli);
      const changed = restoreProfileMcpServer(c, "a", snapshot);
      assert.equal(changed, JSON.stringify(c) !== JSON.stringify(afterCli));
      // Every folder entry the CLI left has the name exactly where `before` had it.
      for (const [key, entry] of Object.entries(c.projects ?? {})) {
        const had = (before.projects?.[key]?.disabledMcpServers as string[] | undefined)?.includes("a") ?? false;
        assert.equal((entry.disabledMcpServers as string[] | undefined)?.includes("a") ?? false, had, key);
      }
      // Other names and keys are untouched.
      for (const [key, entry] of Object.entries(c.projects ?? {})) {
        const others = (entry.disabledMcpServers as string[] | undefined)?.filter((n) => n !== "a");
        const cliOthers = (afterCli.projects?.[key]?.disabledMcpServers as string[] | undefined)?.filter((n) => n !== "a");
        assert.deepEqual(others, cliOthers, key);
        assert.equal(entry.x, afterCli.projects?.[key]?.x);
      }
    });
  }
  it("reads nothing out of a file that is not a profile", () => {
    assert.deepEqual(snapshotProfileMcpServer(null, "a"), []);
    assert.deepEqual(snapshotProfileMcpServer({ projects: [] }, "a"), []);
    assert.equal(restoreProfileMcpServer({ projects: { "/w": "x" } }, "a", []), false);
  });
});
