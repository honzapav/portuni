// #713: what a live run's MCP action did, judged by the server's state
// after it. The rows come from the real SDK against CLI 2.1.353: an
// enable of an http server that needs OAuth rejects with "Server status:
// needs-auth" and mcpServerStatus() then reports needs-auth; an enable of
// one whose port refuses rejects with "ECONNREFUSED: ..." and the status
// then is failed; a reconnect of a server still needing a sign-in rejects
// with "Server status: needs-auth" and it stays needs-auth.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mcpActionApplied, reconnectOutcome } from "../apps/server/domain/runner/mcp-actions.js";
import type { RunnerMcpServer, RunnerMcpServerAction } from "../apps/server/domain/runner/types.js";

type S = Pick<RunnerMcpServer, "status" | "error">;
const st = (status: RunnerMcpServer["status"], error: string | null = null): S => ({ status, error });

describe("mcpActionApplied", () => {
  const rows: Array<[string, RunnerMcpServerAction, S, S | undefined, boolean]> = [
    ["enable, came up needing a sign-in", "enable", st("disabled"), st("needs_auth"), true],
    ["enable, connection refused", "enable", st("disabled"), st("failed", "ECONNREFUSED"), true],
    ["enable, still connecting (request timed out)", "enable", st("disabled"), st("pending"), true],
    ["enable, never applied", "enable", st("disabled"), st("disabled"), false],
    ["enable, list unreadable", "enable", st("disabled"), undefined, false],
    ["disable, applied", "disable", st("connected"), st("disabled"), true],
    ["disable, not applied", "disable", st("connected"), st("connected"), false],
    ["reconnect, connected to failed", "reconnect", st("connected"), st("failed", "boom"), true],
    ["reconnect, failed with a new error", "reconnect", st("failed", "a"), st("failed", "b"), true],
    ["reconnect, needs_auth stays needs_auth", "reconnect", st("needs_auth"), st("needs_auth"), false],
    ["reconnect, list unreadable", "reconnect", st("failed", "a"), undefined, false],
  ];
  for (const [label, action, before, after, expected] of rows) {
    it(label, () => assert.equal(mcpActionApplied(action, before, after), expected));
  }
});

describe("reconnectOutcome", () => {
  const rows: Array<[string, boolean, S | undefined, ReturnType<typeof reconnectOutcome>]> = [
    ["rejected, still needs a sign-in", true, st("needs_auth"), "new_session"],
    ["resolved, still needs a sign-in", false, st("needs_auth"), "new_session"],
    ["resolved, connected", false, st("connected"), "reconnected"],
    ["rejected but connected by the re-read", true, st("connected"), "reconnected"],
    ["rejected, failed", true, st("failed", "ECONNREFUSED"), "failed"],
    ["rejected, list unreadable", true, undefined, "failed"],
    ["resolved, still connecting", false, st("pending"), "reconnected"],
  ];
  for (const [label, rejected, after, expected] of rows) {
    it(label, () => assert.equal(reconnectOutcome(rejected, after), expected));
  }
});
