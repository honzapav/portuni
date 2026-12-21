// The thread's MCP server panel (GET /sessions/:id/mcp): pure derivation of
// what the panel renders from the device's answer. Dependency-free so
// test/mcp-panel.test.ts covers every state the answer can be in.

import type { TFunction } from "i18next";
import type {
  SessionMcpAction,
  SessionMcpInfo,
  SessionMcpLoginInfo,
  SessionMcpServerInfo,
} from "../../../server/shared/api-types";

export type McpPanelRow = {
  name: string;
  origin: string;
  status: string;
  // The status as a tone the row colours itself with.
  tone: "ok" | "warn" | "error" | "muted";
  error: string | null;
  managed: boolean;
  // The acts the row offers, in the order they are shown.
  actions: Array<{ action: RowAction; label: string }>;
};

type RowAction = Exclude<SessionMcpAction, "cancel_login">;

export type McpPanelLogin = {
  text: string;
  running: boolean;
  tone: "ok" | "error" | "muted";
  // After a sign-in the running process could not take over.
  offerNewSession: boolean;
};

export type McpPanelView = {
  note: string | null;
  rows: McpPanelRow[];
  // Turning a server off or on is offered (a live run).
  togglesLive: boolean;
};

function actionLabel(action: RowAction, t: TFunction<"chat">): string {
  switch (action) {
    case "reconnect":
      return t(($) => $.mcp.action.reconnect);
    case "enable":
      return t(($) => $.mcp.action.enable);
    case "disable":
      return t(($) => $.mcp.action.disable);
    case "login":
      return t(($) => $.mcp.action.login);
  }
}

function tone(status: SessionMcpServerInfo["status"]): McpPanelRow["tone"] {
  if (status === "connected") return "ok";
  if (status === "needs_auth") return "warn";
  if (status === "failed") return "error";
  return "muted";
}

function mcpPanelRows(info: SessionMcpInfo, loginRunning: boolean, t: TFunction<"chat">): McpPanelRow[] {
  const live = info.source === "live";
  return info.servers.map((s) => {
    const acts: RowAction[] = [];
    if (!s.managed) {
      // The runner refuses to reconnect a server that is switched off.
      if (live) acts.push(...(s.status === "disabled" ? (["enable"] as const) : (["reconnect", "disable"] as const)));
      if (s.can_login && !loginRunning && s.status !== "disabled") acts.push("login");
    }
    const actions = acts.map((action) => ({ action, label: actionLabel(action, t) }));
    return {
      name: s.name,
      origin: t(($) => $.mcp.origin[s.origin]),
      status: t(($) => $.mcp.status[s.status]),
      tone: tone(s.status),
      error: s.error,
      managed: s.managed,
      actions,
    };
  });
}

export function mcpPanelView(info: SessionMcpInfo, loginRunning: boolean, t: TFunction<"chat">): McpPanelView {
  let note: string | null;
  switch (info.source) {
    case "live":
      note = t(($) => $.mcp.source.live);
      break;
    case "profile":
      note = t(($) => $.mcp.source.profile);
      break;
    case "elsewhere":
      note = t(($) => $.mcp.source.elsewhere, { host: info.host ?? "" });
      break;
    case "unsupported":
      note = t(($) => $.mcp.source.unsupported);
      break;
    case "failed":
      note = t(($) => $.mcp.source.failed);
      break;
    default:
      note = null;
  }
  const rows = mcpPanelRows(info, loginRunning, t);
  if (rows.length === 0 && (info.source === "live" || info.source === "profile")) note = t(($) => $.mcp.empty);
  return { note, rows, togglesLive: info.source === "live" };
}

export function mcpLoginView(login: SessionMcpLoginInfo | null, t: TFunction<"chat">): McpPanelLogin | null {
  if (!login) return null;
  const server = login.server;
  switch (login.state) {
    case "running":
      return { text: t(($) => $.mcp.login.running, { server }), running: true, tone: "muted", offerNewSession: false };
    case "cancelled":
      return { text: t(($) => $.mcp.login.cancelled, { server }), running: false, tone: "muted", offerNewSession: false };
    case "failed":
      return {
        text: t(($) => $.mcp.login.error[login.error ?? "failed"], { server }),
        running: false,
        tone: "error",
        offerNewSession: false,
      };
    case "succeeded": {
      const parts: string[] = [t(($) => $.mcp.login.succeeded, { server })];
      if (login.reconnect) parts.push(t(($) => $.mcp.login.reconnect[login.reconnect ?? "no_run"]));
      return {
        text: parts.join(" "),
        running: false,
        tone: login.reconnect === "failed" ? "error" : "ok",
        offerNewSession: login.reconnect === "new_session",
      };
    }
  }
}
