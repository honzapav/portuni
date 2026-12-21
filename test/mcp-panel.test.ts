// The thread's MCP server panel's view (apps/web/src/lib/mcp-panel.ts):
// which acts each row offers in each state the device's answer can be in,
// and what a sign-in's end says.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mcpLoginView, mcpPanelView } from "../apps/web/src/lib/mcp-panel.js";
import { createI18n } from "../apps/server/shared/i18n/create.js";
import { RESOURCES } from "../apps/server/shared/i18n/resources.js";
import type { SessionMcpInfo, SessionMcpLoginInfo } from "../apps/server/shared/api-types.js";

const { i18n } = createI18n({
  lng: "en",
  resources: { en: RESOURCES.en, cs: RESOURCES.cs },
  escapeValue: false,
  initAsync: false,
});
const t = i18n.getFixedT("en", "chat");
const tCs = i18n.getFixedT("cs", "chat");

const live: SessionMcpInfo = {
  session_id: "S1",
  source: "live",
  host: null,
  login: null,
  servers: [
    { name: "portuni", origin: "portuni", status: "connected", error: null, managed: true, can_login: false },
    { name: "claude.ai Portuni", origin: "portuni", status: "disabled", error: null, managed: true, can_login: false },
    { name: "linear", origin: "profile", status: "needs_auth", error: null, managed: false, can_login: true },
    { name: "plugin:ctx:ctx", origin: "plugin", status: "connected", error: null, managed: false, can_login: false },
    { name: "off", origin: "profile", status: "disabled", error: null, managed: false, can_login: true },
    { name: "broken", origin: "profile", status: "failed", error: "ENOENT", managed: false, can_login: false },
  ],
};

const login = (over: Partial<SessionMcpLoginInfo>): SessionMcpLoginInfo => ({
  server: "linear",
  state: "running",
  error: null,
  reconnect: null,
  started_at: "2026-12-19T10:00:00Z",
  finished_at: null,
  ...over,
});

describe("mcpPanelView", () => {
  it("a live run offers reconnect (not on a server that is off) and the toggle on every server but Portuni's, sign-in where it applies", () => {
    const view = mcpPanelView(live, false, t);
    assert.equal(view.togglesLive, true);
    assert.deepEqual(
      view.rows.map((r) => [r.name, r.origin, r.status, r.actions.map((a) => a.action)]),
      [
        ["portuni", "Portuni", "Connected", []],
        ["claude.ai Portuni", "Portuni", "Off", []],
        ["linear", "Profile", "Needs sign-in", ["reconnect", "disable", "login"]],
        ["plugin:ctx:ctx", "Plugin", "Connected", ["reconnect", "disable"]],
        ["off", "Profile", "Off", ["enable"]],
        ["broken", "Profile", "Error", ["reconnect", "disable"]],
      ],
    );
    assert.equal(view.rows[5].error, "ENOENT");
  });

  it("without a live run only sign-in is offered", () => {
    const view = mcpPanelView({ ...live, source: "profile" }, false, t);
    assert.equal(view.togglesLive, false);
    assert.deepEqual(
      view.rows.filter((r) => r.actions.length > 0).map((r) => [r.name, r.actions.map((a) => a.action)]),
      [["linear", ["login"]]],
    );
    assert.match(view.note ?? "", /not running/);
  });

  it("a sign-in in progress hides every other Sign in", () => {
    const view = mcpPanelView(live, true, t);
    assert.ok(view.rows.every((r) => !r.actions.some((a) => a.action === "login")));
  });

  it("a thread elsewhere names the device and lists nothing", () => {
    const view = mcpPanelView({ ...live, source: "elsewhere", host: "Jiný Mac", servers: [] }, false, tCs);
    assert.deepEqual(view.rows, []);
    assert.match(view.note ?? "", /Jiný Mac/);
  });

  it("an empty list says so", () => {
    assert.equal(mcpPanelView({ ...live, servers: [] }, false, t).note, "The runner loads no MCP servers.");
  });
});

describe("mcpLoginView", () => {
  it("each end of a sign-in has its text; only a running one can be cancelled", () => {
    assert.equal(mcpLoginView(null, t), null);
    assert.equal(mcpLoginView(login({}), t)?.running, true);
    assert.match(mcpLoginView(login({ state: "cancelled" }), t)?.text ?? "", /cancelled/);
    const failed = mcpLoginView(login({ state: "failed", error: "not_interactive" }), t);
    assert.equal(failed?.tone, "error");
    assert.match(failed?.text ?? "", /could not open/);
  });

  it("a sign-in the running process cannot take over offers a new session", () => {
    const view = mcpLoginView(login({ state: "succeeded", reconnect: "new_session" }), tCs);
    assert.equal(view?.offerNewSession, true);
    assert.match(view?.text ?? "", /Přihlášeno k linear/);
    assert.equal(mcpLoginView(login({ state: "succeeded", reconnect: "reconnected" }), t)?.offerNewSession, false);
  });
});
