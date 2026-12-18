// Backend for the web Playwright suite (apps/web/e2e): a personal workspace
// (env auth, own graph db, no remote) over a throwaway graph db and
// workspace folder, with the scripted fake runner as its only runner. The
// fake adapter is test-only and must never be registered by a production
// entry point (index.ts, desktop.ts), so it lives here.
//
// Usage: node --import tsx scripts/e2e/web-backend.ts
// Env: PORT (required), PORTUNI_AUTH_TOKEN (required, the same value the
// Vite dev proxy injects).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port <= 0) throw new Error("web-backend: PORT is required");
if (!process.env.PORTUNI_AUTH_TOKEN) throw new Error("web-backend: PORTUNI_AUTH_TOKEN is required");

// Never point this entry at a real database or workspace: every path it
// reads and writes is created here and removed on exit.
const root = mkdtempSync(join(tmpdir(), "portuni-web-e2e-"));
const workspaceRoot = join(root, "workspace");
const dataDir = join(root, "data");
mkdirSync(workspaceRoot);
mkdirSync(dataDir);
process.env.PORTUNI_DATABASE_URL = `file:${join(root, "portuni.db")}`;
delete process.env.TURSO_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.PORTUNI_AUTH_MODE;
delete process.env.PORTUNI_AGENT_MODE;
process.env.PORTUNI_WORKSPACE_ROOT = workspaceRoot;
process.env.PORTUNI_DATA_DIR = dataDir;
process.env.PORTUNI_HOST_ID = "web-e2e-host";

// Module-level state (the db client, sync.db path) reads the env above, so
// the server modules load only after it is set.
const { ensurePersonalWorkspaceSchema } = await import("../../apps/server/boot/content-import.js");
const { getDb } = await import("../../apps/server/infra/db.js");
const { SOLO_USER } = await import("../../apps/server/infra/schema.js");
const { createNodeInternal } = await import("../../apps/server/domain/nodes.js");
const { createMirrorForNode } = await import("../../apps/server/domain/sync/mirror-create.js");
const { registerLocalFile } = await import("../../apps/server/domain/sync/engine.js");
const { registerAdapter } = await import("../../apps/server/domain/runner/registry.js");
const { FakeRunnerAdapter } = await import("../../apps/server/domain/runner/adapters/fake.js");
const { startHttpServer } = await import("../../apps/server/http/server.js");

await ensurePersonalWorkspaceSchema();
const db = getDb();

const orgId = await createNodeInternal(db, SOLO_USER, {
  type: "organization",
  name: "E2E Organization",
});
const projectId = await createNodeInternal(db, SOLO_USER, {
  type: "project",
  name: "E2E Project",
  description: "Seeded for the web Playwright suite.",
  organization_id: orgId,
});
await createNodeInternal(db, SOLO_USER, {
  type: "process",
  name: "E2E Process",
  organization_id: orgId,
});

const mirror = await createMirrorForNode(db, SOLO_USER, { nodeId: projectId });
const files: Record<string, string> = {
  "wip/notes.md": [
    "# E2E notes",
    "",
    "Shopping list:",
    "",
    "- first bullet",
    "- second bullet",
    "",
    "1. step one",
    "2. step two",
    "",
    "See [the Portuni site](https://portuni.com/) for more.",
    "",
  ].join("\n"),
  "wip/page.html": [
    "<!doctype html>",
    "<html><head><title>E2E page</title></head>",
    "<body><h1>E2E HTML heading</h1><p id=\"para\">Rendered by the HTML preview.</p></body></html>",
    "",
  ].join("\n"),
};
for (const [rel, content] of Object.entries(files)) {
  const abs = join(mirror.local_path, rel);
  writeFileSync(abs, content);
  await registerLocalFile(db, { userId: SOLO_USER, nodeId: projectId, localPath: abs });
}

// One reply per user message, then wait for the next one; long enough for
// any test, and a run that outlives it ends as "completed" like a real one.
registerAdapter(
  new FakeRunnerAdapter({
    script: Array.from({ length: 100 }, () => [
      { kind: "assistant_message" as const, payload: { text: "Hello from the fake runner" } },
      { kind: "turn_ended" as const, payload: { run_id: "fake" } },
      { wait: "message" as const },
    ]).flat(),
  }),
);

const handle = startHttpServer({ port, host: "127.0.0.1", registerSigint: false });
const shutdown = () => {
  void handle.shutdown().finally(() => {
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
handle.server.once("listening", () => {
  console.log(`web-e2e backend listening on ${port}; project=${projectId}`);
});
