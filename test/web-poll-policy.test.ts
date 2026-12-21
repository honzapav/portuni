// What the window's background polls and the focus refetch may ask for
// (client traffic contract, rule 5): only the node on screen, only while
// the window is visible, never during a 429 cooldown.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_POLL_MS,
  focusRefetchTargets,
  isFresh,
  MCP_LOGIN_FOLLOW_MS,
  mcpLoginFollowDelay,
  nodeDetailPollTarget,
  shouldPollSyncStatus,
} from "../apps/web/src/lib/poll-policy.js";

const base = {
  hidden: false,
  rateLimited: false,
  selectedId: "g1",
  selectedWorkspaceNodeId: "w1",
  workspaceDetailVisible: true,
};

describe("nodeDetailPollTarget", () => {
  it("polls the Práce selection while its detail is visible", () => {
    assert.deepEqual(nodeDetailPollTarget({ ...base, view: "workspace" }), { kind: "workspace", nodeId: "w1" });
  });

  it("polls the graph selection in Graf", () => {
    assert.deepEqual(nodeDetailPollTarget({ ...base, view: "graph" }), { kind: "graph", nodeId: "g1" });
  });

  it("polls nothing in Přehled or Settings even with both selections set", () => {
    assert.equal(nodeDetailPollTarget({ ...base, view: "overview" }), null);
    assert.equal(nodeDetailPollTarget({ ...base, view: "settings" }), null);
  });

  it("polls nothing while the Práce detail is collapsed", () => {
    assert.equal(nodeDetailPollTarget({ ...base, view: "workspace", workspaceDetailVisible: false }), null);
  });

  it("polls nothing without a selection", () => {
    assert.equal(nodeDetailPollTarget({ ...base, view: "workspace", selectedWorkspaceNodeId: null }), null);
    assert.equal(nodeDetailPollTarget({ ...base, view: "graph", selectedId: null }), null);
  });

  it("polls nothing while hidden or rate limited", () => {
    assert.equal(nodeDetailPollTarget({ ...base, view: "workspace", hidden: true }), null);
    assert.equal(nodeDetailPollTarget({ ...base, view: "graph", rateLimited: true }), null);
  });
});

describe("shouldPollSyncStatus", () => {
  it("polls only on the Files tab, visible, outside a cooldown", () => {
    assert.equal(shouldPollSyncStatus({ tab: "files", hidden: false, rateLimited: false, visible: true }), true);
    assert.equal(shouldPollSyncStatus({ tab: "overview", hidden: false, rateLimited: false, visible: true }), false);
    assert.equal(shouldPollSyncStatus({ tab: "files", hidden: true, rateLimited: false, visible: true }), false);
    assert.equal(shouldPollSyncStatus({ tab: "files", hidden: false, rateLimited: true, visible: true }), false);
  });

  it("does not poll a pane whose surface is not on screen (Práce kept mounted behind another view)", () => {
    assert.equal(shouldPollSyncStatus({ tab: "files", hidden: false, rateLimited: false, visible: false }), false);
  });
});

describe("FALLBACK_POLL_MS", () => {
  it("the detail, sync-status and editor polls are 60 s fallbacks behind the change feed", () => {
    assert.equal(FALLBACK_POLL_MS, 60_000);
  });
});

describe("isFresh", () => {
  it("an answer younger than the window is fresh, an older or missing one is not", () => {
    assert.equal(isFresh(10_000, 14_999, 5_000), true);
    assert.equal(isFresh(10_000, 15_000, 5_000), false);
    assert.equal(isFresh(undefined, 15_000, 5_000), false);
  });
});

describe("focusRefetchTargets", () => {
  it("refetches the graph and the node of the shown view only", () => {
    assert.deepEqual(
      focusRefetchTargets({ view: "workspace", rateLimited: false, selectedId: "g1", selectedWorkspaceNodeId: "w1" }),
      { graph: true, nodeId: "w1" },
    );
    assert.deepEqual(
      focusRefetchTargets({ view: "graph", rateLimited: false, selectedId: "g1", selectedWorkspaceNodeId: "w1" }),
      { graph: true, nodeId: "g1" },
    );
    assert.deepEqual(
      focusRefetchTargets({ view: "overview", rateLimited: false, selectedId: "g1", selectedWorkspaceNodeId: "w1" }),
      { graph: true, nodeId: null },
    );
  });

  it("refetches nothing during a cooldown", () => {
    assert.deepEqual(
      focusRefetchTargets({ view: "graph", rateLimited: true, selectedId: "g1", selectedWorkspaceNodeId: "w1" }),
      { graph: false, nodeId: null },
    );
  });
});

describe("mcpLoginFollowDelay", () => {
  const now = 1_000_000;

  it("looks at a running sign-in every 1.5 s while the looks succeed", () => {
    assert.equal(mcpLoginFollowDelay({ failures: 0, rateLimitedUntil: 0, now }), MCP_LOGIN_FOLLOW_MS);
  });

  it("waits twice as long after each failed look, never longer than the fallback interval", () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 1000].map((failures) => mcpLoginFollowDelay({ failures, rateLimitedUntil: 0, now })),
      [3_000, 6_000, 12_000, 24_000, 48_000, FALLBACK_POLL_MS, FALLBACK_POLL_MS, FALLBACK_POLL_MS],
    );
  });

  it("sends no look before a 429 cooldown ends", () => {
    assert.equal(mcpLoginFollowDelay({ failures: 1, rateLimitedUntil: now + 30_000, now }), 30_000);
    assert.equal(mcpLoginFollowDelay({ failures: 0, rateLimitedUntil: now + 90_000, now }), 90_000);
    assert.equal(mcpLoginFollowDelay({ failures: 0, rateLimitedUntil: now - 5_000, now }), MCP_LOGIN_FOLLOW_MS);
  });
});
