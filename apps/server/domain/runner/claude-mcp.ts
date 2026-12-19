// The thread's MCP server panel on the Claude runner: the live run's
// mcpServerStatus() and the CLI's `claude mcp list` as the panel's rows,
// what a `claude mcp login` run ended with, and how that run is started.
//
// `claude mcp list` has no machine-readable output (CLI 2.1.x: no --json
// flag); every line is `<name>: <target> - <status>`, the status one of a
// fixed set of phrases. The parser reads only those phrases and treats
// anything else as an unknown status, so a reworded CLI degrades to
// "unknown", never to a wrong state.

import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import type { RunnerMcpLoginResult, RunnerMcpServer } from "./types.js";
import type { SessionMcpStatus } from "../../shared/api-types.js";

// The key the adapter gives the run's own Portuni connection in
// Options.mcpServers.
export const PORTUNI_MCP_SERVER = "portuni";

const CLAUDE_AI_PREFIX = "claude.ai ";

// Terminal escape sequences (CSI, and OSC up to BEL) in the CLI's output.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]|${ESC}\\][^${BEL}]*${BEL}`, "g");

function originOf(origins: ReadonlySet<string>, url: string | undefined): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origins.has(origin) ? origin : null;
  } catch {
    return null;
  }
}

function isPluginServer(name: string, source?: string, scope?: string): boolean {
  return source === "plugin" || scope === "plugin" || name.startsWith("plugin:");
}

const LIVE_STATUS: Record<McpServerStatus["status"], SessionMcpStatus> = {
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs_auth",
  pending: "pending",
  disabled: "disabled",
};

const REMOTE_TYPES = new Set(["http", "sse", "claudeai-proxy"]);

// The live run's servers. `disabledConnectors` are the inherited
// connectors to this Portuni the adapter switched off: Portuni's, never
// to be switched back on from the panel.
export function liveMcpServers(
  statuses: readonly McpServerStatus[],
  disabledConnectors: readonly string[],
): RunnerMcpServer[] {
  const disabled = new Set(disabledConnectors);
  return statuses.map((s) => {
    const managed = s.name === PORTUNI_MCP_SERVER || disabled.has(s.name);
    const type = s.config && "type" in s.config ? s.config.type : undefined;
    const status = LIVE_STATUS[s.status] ?? "unknown";
    return {
      name: s.name,
      origin: managed ? "portuni" : isPluginServer(s.name, s.source, s.scope) ? "plugin" : "profile",
      status,
      error: status === "failed" && typeof s.error === "string" && s.error !== "" ? s.error : null,
      managed,
      remote: (type !== undefined && REMOTE_TYPES.has(type)) || s.scope === "claudeai",
    };
  });
}

// The status phrases of `claude mcp list`, each after the line's last
// " - " separator. "Not checked" and "Not configured" carry a leading
// "- " of their own, so the separator is matched together with them.
const LIST_STATUSES: ReadonlyArray<{ re: RegExp; status: SessionMcpStatus }> = [
  { re: / - [✔✓] Connected\s*$/u, status: "connected" },
  { re: / - [✘✗] Failed to connect(?: — (.*))?\s*$/u, status: "failed" },
  { re: / - ! Needs authentication\s*$/u, status: "needs_auth" },
  { re: / - (?:\S+ )?Pending approval\b.*$/u, status: "pending" },
  { re: / - (?:\S+ )?Disabled\b.*$/u, status: "disabled" },
  { re: / - - Not (?:checked|configured)\b.*$/u, status: "unknown" },
];

// `claude mcp list` output as the panel's rows. `portuniOrigins` marks an
// inherited claude.ai connector to this Portuni as managed, as the live
// run does (adapters/claude.ts, inheritedPortuniConnectors).
export function parseClaudeMcpList(stdout: string, portuniOrigins: readonly string[]): RunnerMcpServer[] {
  const origins = new Set(portuniOrigins);
  const servers: RunnerMcpServer[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(ANSI, "").trimEnd();
    const colon = line.indexOf(": ");
    if (colon <= 0) continue;
    const name = line.slice(0, colon);
    const rest = line.slice(colon + 2);
    let status: SessionMcpStatus | null = null;
    let target = rest;
    let error: string | null = null;
    for (const s of LIST_STATUSES) {
      const m = s.re.exec(rest);
      if (!m) continue;
      status = s.status;
      target = rest.slice(0, m.index);
      if (s.status === "failed" && m[1]?.trim()) error = m[1].trim();
      break;
    }
    if (status === null) {
      const sep = rest.lastIndexOf(" - ");
      if (sep < 0) continue;
      status = "unknown";
      target = rest.slice(0, sep);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const url = /^(https?:\/\/\S+)/.exec(target)?.[1];
    const connector = name.startsWith(CLAUDE_AI_PREFIX);
    const managed = name === PORTUNI_MCP_SERVER || (connector && originOf(origins, url) !== null);
    servers.push({
      name,
      origin: managed ? "portuni" : isPluginServer(name) ? "plugin" : "profile",
      status,
      error,
      managed,
      remote: connector || /\((?:HTTP|SSE)\)\s*$/.test(target),
    });
  }
  return servers;
}

// What a `claude mcp login` run ended with, read from its exit code and
// its terminal output. The output holds the authorization URL (its state
// and code challenge); it is read here and dropped, never logged or kept.
export function mcpLoginOutcome(exitCode: number | null, output: string): RunnerMcpLoginResult {
  const text = output.replace(ANSI, "");
  if (/Authenticated with "/.test(text)) return { ok: true, next_start: false };
  if (/Once authorized on claude\.ai/.test(text)) return { ok: true, next_start: true };
  if (/No MCP server named "/.test(text)) return { ok: false, error: "not_found" };
  if (
    /doesn't support OAuth login|authenticates with the `Authorization` header|authenticates automatically with your Claude login/.test(
      text,
    )
  ) {
    return { ok: false, error: "unsupported" };
  }
  if (/isn't an interactive terminal/.test(text)) return { ok: false, error: "not_interactive" };
  if (exitCode === 0) return { ok: true, next_start: false };
  return { ok: false, error: "failed" };
}

export interface McpLoginCommand {
  file: string;
  args: string[];
  env: Record<string, string>;
}

// How `claude mcp login <name>` is started. The CLI listens for the
// browser's OAuth callback only on a terminal (without one it asks for the
// redirect URL to be pasted and gives up), so the run gets a pseudo-
// terminal from script(1). macOS script takes the command as argv. The
// util-linux one only takes a command string for /bin/sh, so the server
// name and the executable travel in environment variables that string
// quotes: the shell expands them as data and never parses the name.
export function mcpLoginCommand(
  executable: string,
  name: string,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): McpLoginCommand {
  if (platform === "darwin") {
    return { file: "/usr/bin/script", args: ["-q", "/dev/null", executable, "mcp", "login", name], env: { ...env } };
  }
  if (platform === "linux") {
    return {
      file: "script",
      args: ["-q", "-e", "-c", '"$PORTUNI_CLAUDE_BIN" mcp login "$PORTUNI_MCP_SERVER"', "/dev/null"],
      env: { ...env, SHELL: "/bin/sh", PORTUNI_CLAUDE_BIN: executable, PORTUNI_MCP_SERVER: name },
    };
  }
  return { file: executable, args: ["mcp", "login", name], env: { ...env } };
}
