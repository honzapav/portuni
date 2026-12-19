// #713: what a live run's MCP action did, read off the server's state
// after it rather than off whether the runner's request resolved. The
// Claude runner applies an enable or a reconnect and *then* rejects when
// the server does not come up connected (SDK: "Server status:
// needs-auth", "ECONNREFUSED: ..."), so a rejection alone does not mean
// nothing changed. `after` is the server as the runner lists it once the
// request settled; undefined when that list could not be read or no
// longer names it.

import type { SessionMcpReconnect } from "../../shared/api-types.js";
import type { RunnerMcpServer, RunnerMcpServerAction } from "./types.js";

type McpState = Pick<RunnerMcpServer, "status" | "error">;

// Whether a rejected action still took effect, so the panel answers with
// the fresh list instead of an error. Enable and disable are judged by
// their goal (on / off); a reconnect by whether the server's state moved.
export function mcpActionApplied(
  action: RunnerMcpServerAction,
  before: McpState,
  after: McpState | undefined,
): boolean {
  if (!after) return false;
  switch (action) {
    case "enable":
      return after.status !== "disabled";
    case "disable":
      return after.status === "disabled";
    case "reconnect":
      return after.status !== before.status || after.error !== before.error;
  }
}

// The live run's reconnect after a sign-in: still needs_auth is a process
// that does not take the new token over (a new session will), connected
// is done; anything else is a reconnect that did not work, or one that
// resolved with the server still coming up.
export function reconnectOutcome(rejected: boolean, after: McpState | undefined): SessionMcpReconnect {
  if (after?.status === "needs_auth") return "new_session";
  if (after?.status === "connected") return "reconnected";
  return rejected ? "failed" : "reconnected";
}
