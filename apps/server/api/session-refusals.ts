// The one mapping of a session runtime refusal to what a client receives,
// shared by the local router (api/sessions.ts), the sync agent's router
// (api/agent-router.ts) and the live channel (api/sessions-ws.ts), so the
// three paths cannot drift apart:
//
// - SessionHandoffError (Předat, Navázat na handoff, a resume with nothing
//   to continue from on this device): 409 with the error's code.
// - NoLiveRunError (a message into a thread whose run is not live): 409
//   NO_LIVE_RUN.
// - SessionNotFoundError (the record store has no such session: an unknown
//   id, or another user's thread in a team workspace): 404
//   SESSION_NOT_FOUND, the answer auth/session-access.ts gives.
// - NoRunnerAvailableError (a start or a first message with no runner
//   installed and signed in on this device): 400 NO_RUNNER_AVAILABLE.
//
// #530: the code always comes from the error's type, never from its
// message text -- rewording a message never changes the code a client gets.
// #531: the message is English (for logs); `params` carries what the web's
// catalog message interpolates (the device label, the thread's state...).
// REST answers `{ error, code, params? }`, the live channel's error frame
// `{ code, message, params? }`.

import type { ServerResponse } from "node:http";
import { respondApiError } from "../http/middleware.js";
import type { ErrorParams } from "../shared/error-codes.js";
import {
  NoLiveRunError,
  NoRunnerAvailableError,
  SessionHandoffError,
  SessionMcpError,
  SessionNotFoundError,
} from "../domain/runner/session-runtime.js";

export interface SessionRefusal {
  status: 400 | 404 | 409;
  code:
    | SessionHandoffError["code"]
    | SessionMcpError["code"]
    | "NO_LIVE_RUN"
    | "NO_RUNNER_AVAILABLE"
    | "SESSION_NOT_FOUND";
  message: string;
  params?: ErrorParams;
}

export function sessionRefusal(err: unknown): SessionRefusal | null {
  if (err instanceof SessionHandoffError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      ...(err.params && Object.keys(err.params).length > 0 ? { params: err.params } : {}),
    };
  }
  if (err instanceof SessionMcpError) {
    const params = Object.fromEntries(Object.entries(err.params ?? {}).filter(([, v]) => v !== undefined));
    return {
      status: err.code === "MCP_SERVER_NOT_FOUND" ? 404 : 409,
      code: err.code,
      message: err.message,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    };
  }
  if (err instanceof NoLiveRunError) {
    return { status: 409, code: "NO_LIVE_RUN", message: err.message };
  }
  if (err instanceof SessionNotFoundError) {
    return { status: 404, code: "SESSION_NOT_FOUND", message: err.message };
  }
  if (err instanceof NoRunnerAvailableError) {
    return { status: 400, code: "NO_RUNNER_AVAILABLE", message: err.message };
  }
  return null;
}

// Writes the refusal and answers true when `err` is one; false leaves the
// response to the caller.
export function respondSessionRefusal(res: ServerResponse, err: unknown): boolean {
  const refusal = sessionRefusal(err);
  if (!refusal) return false;
  respondApiError(res, refusal.status, refusal.code, refusal.message, refusal.params);
  return true;
}
