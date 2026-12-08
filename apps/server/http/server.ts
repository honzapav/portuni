// HTTP composition root. Boots the Node http listener, wires the shared
// gates (host/origin/CORS/auth) once, and dispatches to either the MCP
// transport or the REST router.

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createMcpTransport, type McpTransport } from "../mcp/transport.js";
import { routeApiRequest } from "../api/router.js";
import { routeOAuthRequest } from "../api/oauth.js";
import { createSessionsWsServer, type SessionsWsServer } from "../api/sessions-ws.js";
import { webviewMutationAllowed } from "../api/write-gate.js";
import { minScopeForRoute } from "../auth/min-scopes.js";
import { scopeAtLeast } from "../auth/roles.js";
import { applyGates, checkUpgradeAuth, respondApiError, respondError } from "./middleware.js";
import { assertAuthConfig, authSummary } from "../infra/auth-config.js";
import { getOrCreateLimiter, rateLimitKey } from "./rate-limit.js";
import { REQUEST_ID_HEADER, requestIdFromHeader, runWithRequestId } from "../infra/request-context.js";

export interface HttpServerHandle {
  server: Server;
  shutdown: () => Promise<void>;
}

export interface StartHttpServerOptions {
  port?: number;
  host?: string;
  // Tests pass false so multiple ad-hoc servers don't leave orphan
  // SIGINT handlers behind in the same process.
  registerSigint?: boolean;
  // Alternate REST router. The central-mode sync agent serves only the
  // local-only sync/mirror/scope routes and has no graph db, so it swaps
  // the full API router out (and mounts no MCP transport).
  router?: typeof routeApiRequest;
  // Set false to skip the MCP transport entirely (agent mode: terminals
  // talk to the central MCP, the local agent serves none).
  mountMcp?: boolean;
  // Externally-built MCP transport (e.g. the agent's central-proxying
  // front door from agent-transport.ts). Wins over the internally-built
  // Turso-backed transport; mountMcp is ignored when this is set.
  mcpTransport?: McpTransport;
  // GET /sessions/ws, the session live channel. Defaults to mounted over
  // the local graph db whenever the default router is in use; an agent-mode
  // boot (custom `router`, no graph db) gets it only by passing its own
  // server built over createAgentSessionsWsDeps (desktop.ts) via
  // `sessionsWs`, which always wins. `mountSessionsWs: false` turns it off.
  mountSessionsWs?: boolean;
  sessionsWs?: SessionsWsServer;
}

export function startHttpServer(opts: StartHttpServerOptions = {}): HttpServerHandle {
  const port = opts.port ?? Number(process.env.PORT ?? 4011);
  const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
  const registerSigint = opts.registerSigint ?? true;
  const route = opts.router ?? routeApiRequest;

  assertAuthConfig();

  const mcp = opts.mcpTransport ?? (opts.mountMcp === false ? null : createMcpTransport());

  const mountSessionsWs = opts.mountSessionsWs ?? (opts.sessionsWs !== undefined || opts.router === undefined);
  const sessionsWs = mountSessionsWs ? (opts.sessionsWs ?? createSessionsWsServer()) : null;

  // PORTUNI_LOG_REQUESTS=1 enables a single-line access log per request,
  // ending in the request id. The desktop host keys on its "[req] " prefix
  // to keep these lines out of sidecar.log (is_sidecar_access_log).
  // Used for diagnosing desktop-mode CORS / auth / route problems where
  // the only visible failure is in the webview console.
  const requestLogging = process.env.PORTUNI_LOG_REQUESTS === "1";

  // Every request runs inside its request id (#573): the caller's
  // X-Portuni-Request-Id (webview via the Rust proxy) or a fresh one, echoed
  // in the response and read by respondError, the access log and the sync
  // agent's calls to the central server.
  const httpServer = createServer((req, res) => {
    const requestId = requestIdFromHeader(req.headers[REQUEST_ID_HEADER.toLowerCase()]);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    // node:http ignores the listener's return value; the handler below
    // catches its own errors, so nothing is left for a caller to await.
    void runWithRequestId(requestId, async () => {
      try {
        await handleRequest(req, res, requestId);
      } catch (err) {
        // Last-resort guard: an exception escaping the async handler would
        // otherwise become an unhandled rejection and kill the process.
        respondError(res, `${req.method} ${req.url}`, err);
      }
    });
  });

  // Node cuts a request it has not received in full within requestTimeout
  // (default 5 min, https://nodejs.org/api/http.html#serverrequesttimeout).
  // A streamed file push (#662) is read at the pace the remote accepts it,
  // so a large file on a slow uplink takes longer than that: three hours,
  // above what the sync agent itself waits for the largest file the limit
  // allows (2 GiB at 256 KiB/s, central/client.ts putFileRaw). The header
  // phase keeps its own headersTimeout (60 s).
  httpServer.requestTimeout = 3 * 60 * 60 * 1000;

  async function handleRequest(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const startedAt = requestLogging ? Date.now() : 0;
    if (requestLogging) {
      res.on("finish", () => {
        const took = Date.now() - startedAt;
        console.error(
          `[req] ${req.method} ${req.url} origin=${req.headers.origin ?? "-"} host=${req.headers.host ?? "-"} -> ${res.statusCode} ${took}ms id=${requestId}`,
        );
      });
    }

    // Rate limiting: checked before gates so we can short-circuit early.
    // /health is always exempt so uptime monitors are never blocked.
    const rawPath = (req.url ?? "/").split("?")[0];
    if (rawPath !== "/health") {
      const limiter = getOrCreateLimiter();
      const key = rateLimitKey(
        req.headers.authorization,
        req.socket.remoteAddress,
      );
      const result = limiter.check(key);
      if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        respondApiError(res, 429, "RATE_LIMITED", "rate limited", {
          retryAfterSeconds: result.retryAfterSeconds,
        });
        return;
      }
    }

    // OAuth connector routes (discovery, authorize, callback, consent,
    // token) are public by design -- the client has no bearer token yet,
    // these routes are how it gets one -- so they are dispatched before
    // applyGates rather than exempted path-by-path within it. Each route
    // 404s on its own when the server isn't configured for the connector
    // flow (see routeOAuthRequest / isOAuthEnabled).
    let preGateUrl: URL | null = null;
    try {
      const hostHeader = (req.headers.host ?? "").toLowerCase();
      preGateUrl = new URL(req.url ?? "/", `http://${hostHeader || "localhost"}`);
    } catch {
      preGateUrl = null;
    }
    if (preGateUrl && (await routeOAuthRequest(req, res, preGateUrl))) return;

    const gate = await applyGates(req, res);
    if (gate === "handled") return;
    const identity = gate;

    const hostHeader = (req.headers.host ?? "").toLowerCase();
    const url = new URL(req.url ?? "/", `http://${hostHeader || "localhost"}`);

    if (mcp && (url.pathname === "/mcp" || url.pathname === "/mcp/")) {
      await mcp.handle(req, res, identity);
      return;
    }

    if (url.pathname === "/mcp/info" && req.method === "GET") {
      const address = httpServer.address();
      const boundPort =
        address && typeof address !== "string" ? address.port : port;
      const body = {
        url: `http://${host}:${boundPort}/mcp`,
        port: boundPort,
        has_auth_token: authSummary().has_auth_token,
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }

    // A plain GET without an `Upgrade` header never reaches the "upgrade"
    // event below -- reject it explicitly rather than 404ing or falling
    // into the REST router, which has no handler for this path.
    if (url.pathname === "/sessions/ws") {
      res.setHeader("Upgrade", "websocket");
      respondApiError(res, 426, "WEBSOCKET_UPGRADE_REQUIRED", "this endpoint is a WebSocket upgrade");
      return;
    }

    const handled = await route(req, res, url, identity);
    if (!handled) {
      respondApiError(res, 404, "ROUTE_NOT_FOUND", "Not found");
    }
  }

  if (sessionsWs) {
    httpServer.on("upgrade", (req, socket, head) => {
      void (async () => {
        let pathname: string;
        try {
          const hostHeader = (req.headers.host ?? "").toLowerCase();
          pathname = new URL(req.url ?? "/", `http://${hostHeader || "localhost"}`).pathname;
        } catch {
          socket.destroy();
          return;
        }
        if (pathname !== "/sessions/ws") {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        const auth = await checkUpgradeAuth(req);
        if (!auth.ok || !auth.identity) {
          const statusText = auth.status === 401 ? "Unauthorized" : "Forbidden";
          socket.write(`HTTP/1.1 ${auth.status} ${statusText}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        // Same global role gate every REST route passes through
        // (api/router.ts): the upgrade itself is a read.
        if (!scopeAtLeast(auth.identity.globalScope, minScopeForRoute("GET", pathname))) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        sessionsWs.handleUpgrade(req, socket, head, {
          identity: auth.identity,
          webviewProven: webviewMutationAllowed(req, auth.identity),
        });
      })().catch((err) => {
        console.error("[portuni:sessions-ws] upgrade failed:", err);
        socket.destroy();
      });
    });
  }

  httpServer.listen(port, host, () => {
    console.log(`Portuni MCP server listening on http://${host}:${port}`);
    console.log(`Streamable HTTP endpoint: http://${host}:${port}/mcp`);
    console.log(authSummary().banner);
  });

  const shutdown = async (): Promise<void> => {
    mcp?.shutdown();
    sessionsWs?.closeAll();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };

  if (registerSigint) {
    process.on("SIGINT", () => {
      // Fire-and-forget: the process exits once shutdown settles, either way.
      void shutdown().finally(() => process.exit(0));
    });
  }

  return { server: httpServer, shutdown };
}
