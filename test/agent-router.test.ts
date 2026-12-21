import { downloadFromRaw } from "./helpers/fake-central.js";
import { TEST_BEARER, authFetch, useTestBearer } from "./helpers/auth.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, utimes } from "node:fs/promises";
import { join, posix } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { startHttpServer, type HttpServerHandle } from "../apps/server/http/server.js";
import { createAgentRouter } from "../apps/server/api/agent-router.js";
import type { CentralClient } from "../apps/server/domain/sync/central/client.js";
import { CentralHttpError } from "../apps/server/domain/sync/central/client.js";
import type { NodeSyncInfo } from "../apps/server/domain/sync/sync-remote-api.js";
import { registerMirror } from "../apps/server/domain/sync/mirror-registry.js";
import { resetLocalDbForTests, getFileState } from "../apps/server/domain/sync/local-db.js";
import { awaitAllPendingPushes } from "../apps/server/domain/sync/pending-pushes.js";
import { SOLO_USER } from "../apps/server/infra/schema.js";
import { resetGateCachesForTesting } from "../apps/server/http/middleware.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const NODE_ID = "N000000000000000000000PROJ";
const NODE_ROOT = posix.join("workflow", "projects", "stan-gws");
// Second node for cross-node move tests (#278).
const NODE_ID2 = "N000000000000000000000PRO2";
const NODE_ROOT2 = posix.join("workflow", "projects", "stan-gws-2");

class FakeCentral implements CentralClient {
  records = new Map<string, { id: string; filename: string; status: string }>();
  bytes = new Map<string, Buffer>();
  nextId = 1;
  // Settable by a test to make putFileRaw (the background push after a
  // create, #266) resolve only once released -- proves the create response
  // does not wait for it.
  putDelay: Promise<void> | null = null;

  // Mirror-less create (#266's "no mirror on this device" fallback path):
  // same shape as the central server's own createFileRemote.
  async createFile(
    nodeId: string,
    args: { filename: string; section?: string; subpath?: string | null; content?: string },
  ) {
    if (nodeId !== NODE_ID) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    const section = args.section ?? "wip";
    const sub = args.subpath ? `${args.subpath}/` : "";
    const relPath = `${section}/${sub}${args.filename}`;
    const remotePath = posix.join(NODE_ROOT, relPath);
    if (this.records.has(remotePath)) {
      throw new CentralHttpError("exists", 409, "EXISTS");
    }
    const bytes = Buffer.from(args.content ?? "", "utf8");
    this.bytes.set(remotePath, bytes);
    const id = `F${this.nextId++}`;
    const status = section === "outputs" ? "output" : "wip";
    this.records.set(remotePath, { id, filename: args.filename, status });
    return {
      id,
      filename: args.filename,
      status,
      local_path: null,
      relative_path: relPath,
      mime_type: null,
    };
  }

  nodeRoot(nodeId: string): string {
    if (nodeId === NODE_ID) return NODE_ROOT;
    if (nodeId === NODE_ID2) return NODE_ROOT2;
    throw new CentralHttpError("not found", 404, "NOT_FOUND");
  }

  async syncInfo(nodeId: string): Promise<NodeSyncInfo> {
    const root = this.nodeRoot(nodeId);
    return {
      node: {
        id: nodeId,
        name: nodeId === NODE_ID ? "Stan GWS" : "Stan GWS 2",
        type: "project",
        sync_key: nodeId === NODE_ID ? "stan-gws" : "stan-gws-2",
        org_sync_key: "workflow",
      },
      remote_name: "test-fs",
      files: Array.from(this.records.entries())
        .filter(([remotePath]) => remotePath.startsWith(`${root}/`))
        .map(([remotePath, r]) => ({
        id: r.id,
        filename: r.filename,
        status: r.status,
        remote_path: remotePath,
        current_remote_hash: this.bytes.has(remotePath)
          ? sha(this.bytes.get(remotePath) as Buffer)
          : null,
        is_native_format: false,
        mime_type: null,
      })),
    };
  }

  async registerFile(nodeId: string, relPath: string) {
    const remotePath = posix.join(this.nodeRoot(nodeId), relPath);
    const existing = this.records.get(remotePath);
    if (existing) {
      return { id: existing.id, filename: existing.filename, remote_name: "test-fs", remote_path: remotePath };
    }
    const id = `F${this.nextId++}`;
    const filename = relPath.split("/").pop() as string;
    this.records.set(remotePath, { id, filename, status: "wip" });
    return { id, filename, remote_name: "test-fs", remote_path: remotePath };
  }

  async downloadFile(nodeId: string, relPath: string, destPath: string | null) {
    return downloadFromRaw(await this.getFileRaw(nodeId, relPath), destPath);
  }

  async getFileRaw(_nodeId: string, relPath: string) {
    const b = this.bytes.get(posix.join(NODE_ROOT, relPath));
    if (!b) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    return { bytes: b, version: sha(b), canonicalHash: sha(b) };
  }

  // Precondition-enforcing, same pattern as test/agent-tools.test.ts's
  // FakeCentral -- required so the resolve tests below actually exercise
  // force:true bypassing a stale-hash rejection, rather than a fake that
  // always accepts the write regardless of what precondition was sent.
  async putFileRaw(
    _nodeId: string,
    relPath: string,
    bytes: Buffer,
    opts?: { baseCanonicalHash?: string; ifAbsent?: boolean; force?: boolean },
  ) {
    if (this.putDelay) await this.putDelay;
    const remotePath = posix.join(NODE_ROOT, relPath);
    const cur = this.bytes.get(remotePath);
    if (opts?.ifAbsent && !opts.force && cur) {
      throw new CentralHttpError("exists", 409, "EXISTS");
    }
    if (opts?.baseCanonicalHash && !opts.force && cur && sha(cur) !== opts.baseCanonicalHash) {
      throw new CentralHttpError("changed", 409, "CONFLICT", sha(cur));
    }
    this.bytes.set(remotePath, Buffer.from(bytes));
    return { version: sha(bytes), canonicalHash: sha(bytes) };
  }

  async syncInfoBatch(nodeIds: string[]): Promise<NodeSyncInfo[]> {
    const out: NodeSyncInfo[] = [];
    for (const id of nodeIds) {
      try {
        out.push(await this.syncInfo(id));
      } catch {
        /* omitted, like the server */
      }
    }
    return out;
  }

  async registerFiles(nodeId: string, relPaths: string[]) {
    const out = [];
    for (const rel of relPaths) out.push(await this.registerFile(nodeId, rel));
    return out;
  }

  invalidateSyncInfo(_nodeId: string): void {
    /* fake has no cache */
  }

  async dataSources() {
    return [];
  }

  async nodeExists(nodeId: string) {
    return nodeId === NODE_ID || nodeId === NODE_ID2;
  }

  // Configurable per test: which neighbour ids central reports for a node.
  neighbours: string[] = [];
  async nodeOrganizationId(_nodeId: string): Promise<string | null> {
    return null;
  }

  async remoteSweep() {
    return { adopted: [], deleted_on_remote: [], errors: [], repaired: [], pending_repairs: [] };
  }

  // Record + remote rename (the central half of POST .../rename).
  renameCalls: Array<{ fileId: string; newRemotePath: string }> = [];
  async renameFile(nodeId: string, fileId: string, newFilename: string) {
    if (nodeId !== NODE_ID) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    const entry = [...this.records.entries()].find(([, r]) => r.id === fileId);
    if (!entry) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    const [oldRemotePath, r] = entry;
    const newRemotePath = posix.join(posix.dirname(oldRemotePath), newFilename);
    this.records.delete(oldRemotePath);
    this.records.set(newRemotePath, { ...r, filename: newFilename });
    const bytes = this.bytes.get(oldRemotePath);
    if (bytes) {
      this.bytes.delete(oldRemotePath);
      this.bytes.set(newRemotePath, bytes);
    }
    this.renameCalls.push({ fileId, newRemotePath });
    return {
      file_id: fileId,
      old_filename: r.filename,
      new_filename: newFilename,
      new_remote_path: newRemotePath,
      status: "ok",
    };
  }

  // Record + remote move (the central half of POST .../move, #278).
  moveCalls: Array<{ fileId: string; newRemotePath: string }> = [];
  async moveFileRecord(
    nodeId: string,
    fileId: string,
    body: {
      new_section?: string;
      new_subpath?: string | null;
      new_filename?: string;
      new_node_id?: string;
      confirmed: boolean;
    },
  ): Promise<Record<string, unknown>> {
    this.nodeRoot(nodeId);
    const entry = [...this.records.entries()].find(([, r]) => r.id === fileId);
    if (!entry) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    const [oldRemotePath, r] = entry;
    const targetNodeId = body.new_node_id ?? nodeId;
    const targetRoot = this.nodeRoot(targetNodeId);
    const rel = [body.new_section, body.new_subpath, body.new_filename ?? r.filename]
      .filter((x): x is string => typeof x === "string" && x.length > 0)
      .join("/");
    const newRemotePath = posix.join(targetRoot, rel);
    if (!body.confirmed) {
      return {
        requires_confirmation: true,
        preview: {
          file_id: fileId,
          filename: body.new_filename ?? r.filename,
          old_remote_path: oldRemotePath,
          new_remote_path: newRemotePath,
        },
        next_call: "move again with confirmed: true",
      };
    }
    this.records.delete(oldRemotePath);
    this.records.set(newRemotePath, { ...r, filename: body.new_filename ?? r.filename });
    const bytes = this.bytes.get(oldRemotePath);
    if (bytes) {
      this.bytes.delete(oldRemotePath);
      this.bytes.set(newRemotePath, bytes);
    }
    this.moveCalls.push({ fileId, newRemotePath });
    return {
      status: "ok",
      file_id: fileId,
      new_remote_name: "test-fs",
      new_remote_path: newRemotePath,
      new_local_path: null,
      moved_at: new Date().toISOString(),
      detail: { remote_done: true },
    };
  }

  // Record + remote deletion (the central half of DELETE /nodes/:id/files/:fileId).
  deleted: Array<{ fileId: string; remotePath: string }> = [];
  // When set, central reports the remote delete as failed: 200 with
  // status "repair_needed" and the record deliberately kept.
  deleteRepairNeeded = false;
  async deleteFileRecord(_nodeId: string, fileId: string) {
    const entry = [...this.records.entries()].find(([, r]) => r.id === fileId);
    if (!entry) throw new CentralHttpError("not found", 404, "NOT_FOUND");
    if (this.deleteRepairNeeded) {
      return {
        file_id: fileId,
        mode: "complete",
        status: "repair_needed",
        repair_hint: "Remote delete failed; DB row and local file kept intact.",
      };
    }
    const [remotePath] = entry;
    this.records.delete(remotePath);
    this.bytes.delete(remotePath);
    this.deleted.push({ fileId, remotePath });
    return { file_id: fileId, mode: "complete", deleted_at: new Date().toISOString(), status: "ok" };
  }
}

let workspace: string;
let mirrorRoot: string;
let originalEnv: string | undefined;
let originalToken: string | undefined;
let handle: HttpServerHandle;
let base: string;
let fake: FakeCentral;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "portuni-agentrouter-"));
  mirrorRoot = join(workspace, "workflow", "projects", "stan-gws");
  originalEnv = process.env.PORTUNI_WORKSPACE_ROOT;
  originalToken = process.env.PORTUNI_AUTH_TOKEN;
  process.env.PORTUNI_WORKSPACE_ROOT = workspace;
  // The desktop passes a per-launch token in production (#521).
  useTestBearer();
  resetLocalDbForTests();

  fake = new FakeCentral();
  handle = startHttpServer({
    port: 0,
    host: "127.0.0.1",
    registerSigint: false,
    router: createAgentRouter(fake),
    mountMcp: false,
  });
  if (!handle.server.listening) {
    await new Promise<void>((r) => handle.server.once("listening", r));
  }
  const addr = handle.server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  // Host allowlist derives from PORT; rebuild it for the OS-assigned port.
  process.env.PORT = String(addr.port);
  resetGateCachesForTesting();
});

afterEach(async () => {
  // Drain first: POST /nodes/:id/files answers before its own push lands,
  // so a push started by this test is still running here -- and everything
  // below (the workspace root env var, the temp directory itself) is what
  // it needs to finish. Leaving it to run into the next test's teardown is
  // what made the create tests flaky on a loaded runner.
  await awaitAllPendingPushes();
  await handle.shutdown();
  resetGateCachesForTesting();
  resetLocalDbForTests();
  if (originalEnv === undefined) delete process.env.PORTUNI_WORKSPACE_ROOT;
  else process.env.PORTUNI_WORKSPACE_ROOT = originalEnv;
  if (originalToken === undefined) delete process.env.PORTUNI_AUTH_TOKEN;
  else process.env.PORTUNI_AUTH_TOKEN = originalToken;
  await rm(workspace, { recursive: true, force: true });
});

describe("agent router over HTTP", () => {
  it("POST /nodes/:id/mirror creates the mirror (201) and is idempotent (200)", async () => {
    const r1 = await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    assert.equal(r1.status, 201);
    const b1 = (await r1.json()) as { local_path: string; created: boolean };
    assert.equal(b1.created, true);
    assert.equal(b1.local_path, mirrorRoot);

    const r2 = await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    assert.equal(r2.status, 200);
  });

  it("GET /nodes/:id/sync-status reports untracked files; POST /sync adopts them", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "a.md"), "hello agent");

    const st1 = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    assert.equal(st1.status, 200);
    const s1 = (await st1.json()) as { files: unknown[]; untracked: Array<{ filename: string }> };
    assert.equal(s1.untracked.length, 1);
    assert.equal(s1.untracked[0].filename, "a.md");

    const run = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    assert.equal(run.status, 200);
    const r = (await run.json()) as { adopted: unknown[]; errors: unknown[] };
    assert.equal(r.adopted.length, 1);
    assert.equal(r.errors.length, 0);
    // Bytes really landed on the fake central.
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/a.md"))?.toString(),
      "hello agent",
    );

    const st2 = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    const s2 = (await st2.json()) as {
      files: Array<{ sync_class: string }>;
      untracked: unknown[];
    };
    assert.equal(s2.untracked.length, 0);
    assert.equal(s2.files[0].sync_class, "clean");
  });

  it("GET /nodes/:id/sync-status carries each file's disk mtime; a file only on the remote has none (#704)", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const disk = new Date("2026-03-04T05:06:07.000Z");
    const loose = join(mirrorRoot, "wip", "a.md");
    await writeFile(loose, "hello agent");
    await utimes(loose, disk, disk);

    const s1 = (await (await authFetch(`${base}/nodes/${NODE_ID}/sync-status`)).json()) as {
      untracked: Array<{ filename: string; local_modified_at: string | null }>;
    };
    assert.equal(s1.untracked[0].local_modified_at, disk.toISOString());

    assert.equal((await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" })).status, 200);
    // Only on the remote: registered on central, never on this device.
    const remoteOnly = posix.join(NODE_ROOT, "wip/remote-only.md");
    fake.bytes.set(remoteOnly, Buffer.from("from elsewhere"));
    fake.records.set(remoteOnly, { id: "FREMOTE", filename: "remote-only.md", status: "wip" });

    const s2 = (await (await authFetch(`${base}/nodes/${NODE_ID}/sync-status`)).json()) as {
      files: Array<{ file_id: string; sync_class: string; local_modified_at: string | null }>;
    };
    const adopted = s2.files.find((f) => f.file_id !== "FREMOTE");
    assert.equal(adopted?.sync_class, "clean");
    assert.equal(adopted?.local_modified_at, disk.toISOString());
    const pull = s2.files.find((f) => f.file_id === "FREMOTE");
    assert.equal(pull?.sync_class, "pull");
    assert.equal(pull?.local_modified_at, null);
  });

  it("GET /sync/pending aggregates across mirrors", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "pending.md"), "x");
    const r = await authFetch(`${base}/sync/pending`);
    assert.equal(r.status, 200);
    const body = (await r.json()) as { total: number; nodes: Array<{ node_name: string }> };
    assert.equal(body.total, 1);
    assert.equal(body.nodes[0].node_name, "Stan GWS");
  });

  it("POST /sync/jobs, GET /sync/jobs/:id, GET /sync/jobs/current -- central-mode job runs syncRunCentral per node (#273)", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "job.md"), "central job");

    const start = await authFetch(`${base}/sync/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ node_ids: [NODE_ID] }),
    });
    assert.equal(start.status, 202);
    const job = (await start.json()) as { id: string; total: number; status: string };
    assert.equal(job.total, 1);

    const cur = await authFetch(`${base}/sync/jobs/current`);
    assert.equal(cur.status, 200);
    const curBody = (await cur.json()) as { job: { id: string } | null };
    assert.equal(curBody.job?.id, job.id);

    let finalStatus = "";
    for (let i = 0; i < 200; i++) {
      const r = await authFetch(`${base}/sync/jobs/${job.id}`);
      assert.equal(r.status, 200);
      const body = (await r.json()) as { status: string };
      finalStatus = body.status;
      if (finalStatus === "done") break;
      await new Promise((res) => setTimeout(res, 10));
    }
    assert.equal(finalStatus, "done");
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/job.md"))?.toString(),
      "central job",
      "the job actually ran syncRunCentral, not a no-op",
    );
  });

  it("GET /sync/jobs/:id for an unknown id is 404", async () => {
    const r = await authFetch(`${base}/sync/jobs/nonexistent`);
    assert.equal(r.status, 404);
  });

  it("unknown node maps to 404; graph routes answer 501 agent_mode", async () => {
    const r404 = await authFetch(`${base}/nodes/NOPE/sync-status`);
    assert.equal(r404.status, 404);

    const r501 = await authFetch(`${base}/graph`);
    assert.equal(r501.status, 501);
    const body = (await r501.json()) as { error: string };
    assert.equal(body.error, "agent_mode");
  });

  it("GET /nodes/:id/mirror returns the registered device mirror", async () => {
    await registerMirror(SOLO_USER, NODE_ID, mirrorRoot);
    const res = await authFetch(`${base}/nodes/${NODE_ID}/mirror`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      node_id: string;
      local_mirror: { local_path: string; registered_at: string } | null;
    };
    assert.equal(body.node_id, NODE_ID);
    assert.equal(body.local_mirror?.local_path, mirrorRoot);
    assert.equal(typeof body.local_mirror?.registered_at, "string");
  });

  it("GET /nodes/:id/mirror returns null local_mirror when unregistered", async () => {
    const res = await authFetch(`${base}/nodes/${NODE_ID}/mirror`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { node_id: string; local_mirror: unknown };
    assert.equal(body.node_id, NODE_ID);
    assert.equal(body.local_mirror, null);
  });

  // File content over the local mirror: the editor/preview must open files
  // that exist only on this device (registered or untracked, not yet pushed).
  it("GET /nodes/:id/file serves an unsynced local file from the mirror", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "draft.md"), "# jen lokálně");

    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/draft.md")}`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      content: string;
      version: string;
      filename: string;
      local_path: string | null;
    };
    assert.equal(body.content, "# jen lokálně");
    assert.equal(body.filename, "draft.md");
    assert.equal(body.local_path, join(mirrorRoot, "wip", "draft.md"));
    assert.equal(body.version, sha(Buffer.from("# jen lokálně")));
  });

  // The open-file poll asks for the version only (client traffic contract,
  // rule 5): the hash of the mirror copy, no content on the wire; central's
  // when the file is not on this device.
  it("GET /nodes/:id/file?version_only=1 answers the version without the content", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "draft.md"), "# jen lokálně");
    const local = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/draft.md")}&version_only=1`,
    );
    assert.equal(local.status, 200);
    assert.deepEqual(await local.json(), { version: sha(Buffer.from("# jen lokálně")) });

    fake.bytes.set(posix.join(NODE_ROOT, "wip/remote.md"), Buffer.from("remote body"));
    const remote = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/remote.md")}&version_only=1`,
    );
    assert.equal(remote.status, 200);
    assert.deepEqual(await remote.json(), { version: sha(Buffer.from("remote body")) });
  });

  it("GET /nodes/:id/file falls back to central when the file is not on disk", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    // Pull-pending: registered on central with bytes, absent locally.
    fake.bytes.set(posix.join(NODE_ROOT, "wip/remote.md"), Buffer.from("remote body"));

    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/remote.md")}`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { content: string; local_path: string | null };
    assert.equal(body.content, "remote body");
    assert.equal(body.local_path, null);
  });

  // The web HTML preview inlines its document's stylesheets, fonts and
  // images (apps/web/src/lib/html-preview-assets.ts); a font that is only on
  // this device must read from the mirror, as base64 (the text read refuses it).
  it("GET /nodes/:id/file?as=preview-asset reads a binary asset from the mirror", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0xff]);
    await mkdir(join(mirrorRoot, "wip", "fonts"), { recursive: true });
    await writeFile(join(mirrorRoot, "wip", "fonts", "a.woff2"), font);

    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/fonts/a.woff2")}&as=preview-asset`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { content_base64: string; version: string; mime_type: string };
    assert.deepEqual(Buffer.from(body.content_base64, "base64"), font);
    assert.equal(body.mime_type, "font/woff2");
    assert.equal(body.version, sha(font));
  });

  it("GET /nodes/:id/file?as=preview-asset falls back to central when the asset is not on disk", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    fake.bytes.set(posix.join(NODE_ROOT, "wip/img/a.png"), Buffer.from([0x89, 0x50, 0x00]));

    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/img/a.png")}&as=preview-asset`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { content_base64: string; mime_type: string };
    assert.deepEqual(Buffer.from(body.content_base64, "base64"), Buffer.from([0x89, 0x50, 0x00]));
    assert.equal(body.mime_type, "image/png");
  });

  it("GET /nodes/:id/file?as=preview-asset refuses a type outside the allowlist", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "app.js"), "alert(1)");
    for (const path of ["wip/app.js", "wip/.env", "wip/notes.md"]) {
      const res = await authFetch(
        `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent(path)}&as=preview-asset`,
      );
      assert.equal(res.status, 400, path);
      assert.equal(((await res.json()) as { code: string }).code, "INVALID_PATH", path);
    }
  });

  it("GET /nodes/:id/file?as=preview-asset refuses a path out of the mirror", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/../../outside.png")}&as=preview-asset`,
    );
    assert.equal(res.status, 400);
  });

  it("GET /nodes/:id/file is 404 when the file exists nowhere", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/missing.md")}`,
    );
    assert.equal(res.status, 404);
  });

  it("PUT /nodes/:id/file writes the local mirror and detects conflicts", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const abs = join(mirrorRoot, "wip", "edit.md");
    await writeFile(abs, "v1");
    const baseVersion = sha(Buffer.from("v1"));

    const ok = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/edit.md")}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "v2", baseVersion }),
      },
    );
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as { version: string };
    assert.equal(okBody.version, sha(Buffer.from("v2")));

    // Stale baseVersion -> 409 CONFLICT with the current version.
    const conflict = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/edit.md")}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "v3", baseVersion }),
      },
    );
    assert.equal(conflict.status, 409);
    const cBody = (await conflict.json()) as { code: string; currentVersion: string };
    assert.equal(cBody.code, "CONFLICT");
    assert.equal(cBody.currentVersion, sha(Buffer.from("v2")));
  });

  it("PUT /nodes/:id/file forwards to central when no device mirror exists", async () => {
    const res = await authFetch(
      `${base}/nodes/${NODE_ID}/file?path=${encodeURIComponent("wip/away.md")}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "central body" }),
      },
    );
    assert.equal(res.status, 200);
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/away.md"))?.toString(),
      "central body",
    );
  });
});

describe("POST /nodes/:id/files/:fileId/resolve (agent mode)", () => {
  async function seedConflict(filename: string): Promise<string> {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const abs = join(mirrorRoot, "wip", filename);
    await writeFile(abs, "v1");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    assert.equal(sync1.status, 200);
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    assert.equal(synced1.adopted.length, 1, `expected one adopted file, got ${JSON.stringify(synced1)}`);
    const fileId = synced1.adopted[0].file_id;

    // Both sides changed since the last push -- a real conflict. The
    // FakeCentral's baseCanonicalHash precondition now sees a stale
    // baseline, so an un-forced push/pull would be refused.
    fake.bytes.set(posix.join(NODE_ROOT, `wip/${filename}`), Buffer.from("remote"));
    await writeFile(abs, "local");
    return fileId;
  }

  it("keep_local force-pushes local bytes past a stale remote hash", async () => {
    const fileId = await seedConflict("a.md");

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "keep_local" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { file_id: string; action: string; status: string };
    assert.deepEqual(body, { file_id: fileId, action: "keep_local", status: "ok" });

    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/a.md"))?.toString(),
      "local",
      "remote must now carry the local version",
    );
    assert.equal(
      await readFile(join(mirrorRoot, "wip", "a.md"), "utf8"),
      "local",
      "local copy must be untouched",
    );
  });

  it("take_remote overwrites the local edit with the remote version", async () => {
    const fileId = await seedConflict("b.md");

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "take_remote" }),
    });
    assert.equal(r.status, 200);

    assert.equal(
      await readFile(join(mirrorRoot, "wip", "b.md"), "utf8"),
      "remote",
      "local copy must now carry the remote version",
    );
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/b.md"))?.toString(),
      "remote",
      "remote must be untouched",
    );
  });

  it("rejects an unknown action with 400", async () => {
    const fileId = await seedConflict("c.md");

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "nope" }),
    });
    assert.equal(r.status, 400);
  });

  it("404s for a file id not on any mirror this device has", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/NOPE/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "keep_local" }),
    });
    assert.equal(r.status, 404);
  });

  it("404s when the file belongs to a different node than the URL (IDOR)", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "h.md"), "v1");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    // findEntryByFileId fans out across every node this device has mirrored;
    // OTHER_NODE_ID is not where this file lives, so it must not resolve.
    const OTHER_NODE_ID = "N0000000000000000000OTHER";
    const r = await authFetch(`${base}/nodes/${OTHER_NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "keep_local" }),
    });
    assert.equal(r.status, 404);

    assert.equal(
      await readFile(join(mirrorRoot, "wip", "h.md"), "utf8"),
      "v1",
      "local copy must be untouched",
    );
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/h.md"))?.toString(),
      "v1",
      "remote copy must be untouched",
    );
  });

  it("restore over a dirty local copy returns 409 instead of clobbering it", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "i.md"), "v1");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    // Unpushed local edit -- pullFileCentral's dirty guard must refuse.
    await writeFile(join(mirrorRoot, "wip", "i.md"), "unpushed local edit");

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "restore" }),
    });
    assert.equal(r.status, 409);
    const body = (await r.json()) as { error: string };
    assert.match(body.error, /never pushed/);

    assert.equal(
      await readFile(join(mirrorRoot, "wip", "i.md"), "utf8"),
      "unpushed local edit",
      "local copy must be untouched",
    );
  });
});

describe("DELETE /nodes/:id/files/:fileId (agent mode, #254)", () => {
  it("removes the record, the remote object, AND the local mirror copy", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const abs = join(mirrorRoot, "wip", "gone.md");
    await writeFile(abs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;
    assert.ok(fake.bytes.has(posix.join(NODE_ROOT, "wip/gone.md")), "precondition: pushed to remote");

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { file_id: string; status: string };
    assert.equal(body.file_id, fileId);
    assert.equal(body.status, "ok");

    assert.deepEqual(fake.deleted, [{ fileId, remotePath: posix.join(NODE_ROOT, "wip/gone.md") }]);
    await assert.rejects(() => readFile(abs), "local mirror copy must be removed");
  });

  it("keeps the local copy and file_state when central answers repair_needed", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const abs = join(mirrorRoot, "wip", "kept.md");
    await writeFile(abs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;
    await writeFile(abs, "unsynced local edit");

    fake.deleteRepairNeeded = true;
    try {
      const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
        method: "DELETE",
      });
      assert.equal(r.status, 200);
      const body = (await r.json()) as { status: string };
      assert.equal(body.status, "repair_needed");
    } finally {
      fake.deleteRepairNeeded = false;
    }
    assert.equal(await readFile(abs, "utf8"), "unsynced local edit");
    const st = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    const s = (await st.json()) as { files: Array<{ local_path: string | null; sync_class: string }> };
    // Fast status trusts the cached hash (no watcher in this harness), so
    // only the record's survival is asserted here, not its classification.
    assert.ok(
      s.files.some((f) => f.local_path === abs),
      "file_state / record still tracked",
    );
  });

  // #275: file_state used to be deleted unconditionally after a best-effort
  // (swallowed) local rm, even when that rm actually failed -- destroying
  // the only proof (last_synced_hash) a later sync's tombstone cleanup
  // needs to recognize a leftover local copy as this exact confirmed
  // deletion rather than new content to re-adopt and push back.
  it("preserves file_state when the local removal itself fails, so the leftover copy is never resurrected", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const abs = join(mirrorRoot, "wip", "blocked.md");
    await writeFile(abs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    // Simulate the local removal failing: replace the mirrored file with a
    // directory at the same path. rm(path, {force:true}) (no recursive)
    // throws EISDIR for a directory, the same "something went wrong
    // locally" shape a permission error would produce.
    await rm(abs);
    await mkdir(abs);

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { status: string };
    assert.equal(body.status, "ok", "the remote + record deletion itself still succeeds");
    assert.deepEqual(fake.deleted, [{ fileId, remotePath: posix.join(NODE_ROOT, "wip/blocked.md") }]);

    const state = await getFileState(fileId);
    assert.ok(state, "file_state must survive a failed local removal");
    assert.ok(state.last_synced_hash, "synced baseline stays intact for a later tombstone match");
    // The full resurrection-prevention cycle (a later sync's tombstone
    // cleanup actually removing the leftover copy instead of re-adopting
    // it) is proven at the shared domain layer in
    // test/sync-pending-ops.test.ts -- FakeCentral here has no tombstone
    // concept to exercise that same second half through this REST route.
  });

  it("rejects a delete without confirmed=true", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "keep.md"), "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}`, { method: "DELETE" });
    assert.equal(r.status, 400);
    assert.equal(fake.deleted.length, 0);
    await readFile(join(mirrorRoot, "wip", "keep.md"), "utf8"); // still there
  });

  it("forwards to central's own delete when this device has no mirror for the node", async () => {
    // No POST .../mirror first: findEntryByFileId cannot see the file, but
    // the route is local-only for every node, so the record + remote half
    // must still happen on central exactly as a non-agent-mode delete would.
    const reg = await fake.registerFile(NODE_ID, "wip/remote-only.md");
    fake.bytes.set(posix.join(NODE_ROOT, "wip/remote-only.md"), Buffer.from("obsah"));

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${reg.id}?confirmed=true`, {
      method: "DELETE",
    });
    assert.equal(r.status, 200);
    assert.deepEqual(fake.deleted, [
      { fileId: reg.id, remotePath: posix.join(NODE_ROOT, "wip/remote-only.md") },
    ]);
  });

  it("404s when the file belongs to a different node than the URL (IDOR)", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await writeFile(join(mirrorRoot, "wip", "j.md"), "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const OTHER_NODE_ID = "N0000000000000000000OTHER";
    const r = await authFetch(`${base}/nodes/${OTHER_NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
    });
    assert.equal(r.status, 404);
    assert.equal(fake.deleted.length, 0);
    await readFile(join(mirrorRoot, "wip", "j.md"), "utf8"); // still there
  });
});

describe("POST /nodes/:id/files/:fileId/rename (agent mode)", () => {
  it("renames the central record AND the local mirror copy, leaving the file clean", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const oldAbs = join(mirrorRoot, "wip", "before.md");
    await writeFile(oldAbs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "after.md" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { status: string; new_filename: string };
    assert.equal(body.status, "ok");
    assert.equal(body.new_filename, "after.md");
    assert.deepEqual(fake.renameCalls, [{ fileId, newRemotePath: posix.join(NODE_ROOT, "wip/after.md") }]);
    await assert.rejects(() => readFile(oldAbs), "old local name must be gone");
    assert.equal(await readFile(join(mirrorRoot, "wip", "after.md"), "utf8"), "obsah");

    const st = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    const s = (await st.json()) as {
      files: Array<{ local_path: string | null; sync_class: string }>;
      untracked: unknown[];
    };
    assert.equal(s.untracked.length, 0, "no stray untracked copy under the old name");
    const row = s.files.find((f) => f.local_path === join(mirrorRoot, "wip", "after.md"));
    assert.ok(row, `renamed record resolves to the new local path: ${JSON.stringify(s)}`);
    assert.equal(row.sync_class, "clean");
  });

  it("waits for a create's in-flight background push before renaming", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    let releasePush: (() => void) | undefined;
    fake.putDelay = new Promise<void>((r) => {
      releasePush = r;
    });
    const created = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "draft.md", content: "v1" }),
    });
    const { id: fileId } = (await created.json()) as { id: string };
    let renameDone = false;
    const ren = authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "final.md" }),
    }).then((res) => {
      renameDone = true;
      return res;
    });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(renameDone, false, "rename must wait for the in-flight push");
    releasePush?.();
    fake.putDelay = null;
    const res = await ren;
    assert.equal(res.status, 200);
    assert.equal(fake.bytes.has(posix.join(NODE_ROOT, "wip/draft.md")), false, "no object left at the old path");
    assert.equal(fake.bytes.get(posix.join(NODE_ROOT, "wip/final.md"))?.toString("utf8"), "v1");
    assert.equal(await readFile(join(mirrorRoot, "wip", "final.md"), "utf8"), "v1");
  });

  it("reports repair_needed instead of a raw 500 when the local rename fails (#279 finding 13)", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const oldAbs = join(mirrorRoot, "wip", "old.md");
    await writeFile(oldAbs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    // Block the rename target with a non-empty directory, forcing a
    // non-ENOENT local rename failure (ENOTEMPTY/EISDIR) after central has
    // already committed the record + remote rename.
    await mkdir(join(mirrorRoot, "wip", "new.md", "child"), { recursive: true });

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "new.md" }),
    });
    assert.equal(r.status, 200, "never a raw 500 -- central already committed");
    const body = (await r.json()) as { status: string; repair_hint?: string };
    assert.equal(body.status, "repair_needed");
    assert.ok(body.repair_hint && body.repair_hint.length > 0);
    // The remote/record side is already committed on central.
    assert.deepEqual(fake.renameCalls, [
      { fileId, newRemotePath: posix.join(NODE_ROOT, "wip/new.md") },
    ]);
  });

  it("forwards to central's own rename when this device has no mirror for the node", async () => {
    const reg = await fake.registerFile(NODE_ID, "wip/remote-only.md");
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${reg.id}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "remote-renamed.md" }),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(fake.renameCalls, [
      { fileId: reg.id, newRemotePath: posix.join(NODE_ROOT, "wip/remote-renamed.md") },
    ]);
  });

  it("rejects a filename with a path separator", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/F1/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "../escape.md" }),
    });
    assert.equal(r.status, 400);
  });
});

describe("POST /nodes/:id/files/:fileId/move (agent mode, #278)", () => {
  it("same-node move relocates the record, remote object, and the local mirror copy", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const oldAbs = join(mirrorRoot, "wip", "a.md");
    await writeFile(oldAbs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_section: "outputs", confirmed: true }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { status: string; new_remote_path: string };
    assert.equal(body.status, "ok");
    assert.deepEqual(fake.moveCalls, [
      { fileId, newRemotePath: posix.join(NODE_ROOT, "outputs/a.md") },
    ]);
    await assert.rejects(() => readFile(oldAbs), "old local path must be gone");
    assert.equal(await readFile(join(mirrorRoot, "outputs", "a.md"), "utf8"), "obsah");

    const st = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    const s = (await st.json()) as {
      files: Array<{ local_path: string | null; sync_class: string }>;
      untracked: unknown[];
    };
    assert.equal(s.untracked.length, 0, "no stray untracked copy under the old path");
    const row = s.files.find((f) => f.local_path === join(mirrorRoot, "outputs", "a.md"));
    assert.ok(row, `moved record resolves to the new local path: ${JSON.stringify(s)}`);
    assert.equal(row.sync_class, "clean");
  });

  it("cross-node move relocates the local copy into the target node's own mirror", async () => {
    const src = await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const { local_path: srcMirrorRoot } = (await src.json()) as { local_path: string };
    const dst = await authFetch(`${base}/nodes/${NODE_ID2}/mirror`, { method: "POST" });
    const { local_path: dstMirrorRoot } = (await dst.json()) as { local_path: string };

    const oldAbs = join(srcMirrorRoot, "wip", "shared.md");
    await mkdir(join(srcMirrorRoot, "wip"), { recursive: true });
    await writeFile(oldAbs, "cross-node content");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_node_id: NODE_ID2, new_section: "wip", confirmed: true }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { status: string };
    assert.equal(body.status, "ok");
    assert.deepEqual(fake.moveCalls, [
      { fileId, newRemotePath: posix.join(NODE_ROOT2, "wip/shared.md") },
    ]);
    await assert.rejects(() => readFile(oldAbs), "gone from the source node's mirror");
    assert.equal(
      await readFile(join(dstMirrorRoot, "wip", "shared.md"), "utf8"),
      "cross-node content",
    );
  });

  it("waits for a create's in-flight background push before moving", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    let releasePush: (() => void) | undefined;
    fake.putDelay = new Promise<void>((r) => {
      releasePush = r;
    });
    const created = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "draft.md", content: "v1" }),
    });
    const { id: fileId } = (await created.json()) as { id: string };
    let moveDone = false;
    const mv = authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_section: "outputs", confirmed: true }),
    }).then((res) => {
      moveDone = true;
      return res;
    });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(moveDone, false, "move must wait for the in-flight push");
    releasePush?.();
    fake.putDelay = null;
    const res = await mv;
    assert.equal(res.status, 200);
    assert.equal(fake.bytes.has(posix.join(NODE_ROOT, "wip/draft.md")), false, "no object left at the old path");
    assert.equal(fake.bytes.get(posix.join(NODE_ROOT, "outputs/draft.md"))?.toString("utf8"), "v1");
    assert.equal(await readFile(join(mirrorRoot, "outputs", "draft.md"), "utf8"), "v1");
  });

  it("reports repair_needed when the target node has no local mirror on this device", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    // NODE_ID2 is known to central (fake.nodeExists) but never mirrored here.
    const oldAbs = join(mirrorRoot, "wip", "orphan.md");
    await writeFile(oldAbs, "stranded");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_node_id: NODE_ID2, new_section: "wip", confirmed: true }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { status: string; repair_hint?: string };
    assert.equal(body.status, "repair_needed");
    assert.ok(body.repair_hint && body.repair_hint.length > 0);
    // The record/remote side is already committed on central -- only the
    // local relocation is incomplete.
    assert.deepEqual(fake.moveCalls, [
      { fileId, newRemotePath: posix.join(NODE_ROOT2, "wip/orphan.md") },
    ]);
  });

  it("an unconfirmed move returns the preview without touching local disk", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const oldAbs = join(mirrorRoot, "wip", "a.md");
    await writeFile(oldAbs, "obsah");
    const sync1 = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    const synced1 = (await sync1.json()) as { adopted: Array<{ file_id: string }> };
    const fileId = synced1.adopted[0].file_id;

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_section: "outputs" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { requires_confirmation?: boolean };
    assert.equal(body.requires_confirmation, true);
    assert.deepEqual(fake.moveCalls, []);
    assert.equal(await readFile(oldAbs, "utf8"), "obsah", "nothing committed yet");
  });
});

describe("POST /nodes/:id/files (agent mode, #266)", () => {
  it("writes the file into the mirror and registers it, without waiting for the background push", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });

    let releasePush: (() => void) | undefined;
    fake.putDelay = new Promise<void>((r) => {
      releasePush = r;
    });

    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "new.md", content: "obsah" }),
    });
    assert.equal(r.status, 201);
    const body = (await r.json()) as {
      id: string;
      filename: string;
      status: string;
      local_path: string | null;
      relative_path: string | null;
      mime_type: string | null;
    };
    assert.equal(body.filename, "new.md");
    assert.equal(body.status, "wip");
    assert.equal(body.local_path, join(mirrorRoot, "wip", "new.md"));
    assert.equal(body.relative_path, "wip/new.md");

    // The response already came back (fetch resolved above) even though
    // fake.putDelay is still unresolved -- the background push has not
    // reached putFileRaw's precondition/byte-store step yet.
    assert.equal(
      fake.bytes.has(posix.join(NODE_ROOT, "wip/new.md")),
      false,
      "the push must not have landed yet -- the response must not have waited for it",
    );
    // But the record already exists (record-only register, no Drive call).
    assert.ok(fake.records.has(posix.join(NODE_ROOT, "wip/new.md")));
    assert.equal(
      await readFile(join(mirrorRoot, "wip", "new.md"), "utf8"),
      "obsah",
      "the file is already on disk",
    );

    releasePush?.();
    // The background push is fire-and-forget from the handler's point of
    // view, but it is tracked per path, so it can be awaited outright
    // rather than polled for against a deadline.
    await awaitAllPendingPushes();
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/new.md"))?.toString("utf8"),
      "obsah",
      "the background push eventually lands",
    );
  });

  it("a delete right after create waits for the background push instead of racing it", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    let releasePush: (() => void) | undefined;
    fake.putDelay = new Promise<void>((r) => {
      releasePush = r;
    });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "gone-fast.md", content: "v1" }),
    });
    assert.equal(r.status, 201);
    const { id: fileId } = (await r.json()) as { id: string };
    const remotePath = posix.join(NODE_ROOT, "wip/gone-fast.md");

    // Delete while the upload is still blocked: it must not resolve before
    // the push has landed, and the end state must be "deleted", not an
    // orphaned remote object recreated by a late put.
    let deleteDone = false;
    const del = authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
    }).then((res) => {
      deleteDone = true;
      return res;
    });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(deleteDone, false, "delete must wait for the in-flight push");
    releasePush?.();
    fake.putDelay = null;
    const res = await del;
    assert.equal(res.status, 200);
    assert.equal(fake.bytes.has(remotePath), false, "no orphaned remote object");
    assert.equal(fake.records.has(remotePath), false, "record gone");
    assert.ok(fake.deleted.some((d) => d.fileId === fileId));
  });

  it("an edit landing while the background push is in flight stays push, not clean", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    let releasePush: (() => void) | undefined;
    fake.putDelay = new Promise<void>((r) => {
      releasePush = r;
    });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "edited.md", content: "v1" }),
    });
    assert.equal(r.status, 201);
    const abs = join(mirrorRoot, "wip", "edited.md");
    // The push has read "v1" and is blocked on the upload; the editor saves
    // over it in the meantime (different size + newer mtime).
    await new Promise((res) => setTimeout(res, 20));
    await writeFile(abs, "v2 -- edited while the background push was in flight");
    releasePush?.();
    fake.putDelay = null;
    // The upload landing is not the end of the push: the baseline
    // (`last_synced_hash`) is written right after it, and until that write
    // lands the row still classifies as "no baseline", i.e. conflict.
    // Awaiting the tracked push covers both steps -- polling the upload
    // and then the classification against a 2s deadline used to read
    // "conflict" on a loaded CI runner, where the baseline write simply
    // had not happened yet.
    await awaitAllPendingPushes();
    assert.equal(fake.bytes.get(posix.join(NODE_ROOT, "wip/edited.md"))?.toString("utf8"), "v1");

    type StatusRow = { local_path: string | null; sync_class: string };
    const st = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    const status = (await st.json()) as { files: StatusRow[] };
    const row = status.files.find((f) => f.local_path?.endsWith("/wip/edited.md"));
    assert.ok(row, "record exists");
    assert.equal(row.sync_class, "push", "the mid-push edit must not be masked as clean");
  });

  it("routes section/subpath into the mirror layout", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "report.md", section: "outputs", subpath: "q3" }),
    });
    assert.equal(r.status, 201);
    const body = (await r.json()) as { status: string; relative_path: string | null };
    assert.equal(body.status, "output");
    assert.equal(body.relative_path, "outputs/q3/report.md");
    await readFile(join(mirrorRoot, "outputs", "q3", "report.md"), "utf8");
  });

  it("409s when the file already exists in the mirror", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    await mkdir(join(mirrorRoot, "wip"), { recursive: true });
    await writeFile(join(mirrorRoot, "wip", "dup.md"), "already here");
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "dup.md" }),
    });
    assert.equal(r.status, 409);
    assert.equal(await readFile(join(mirrorRoot, "wip", "dup.md"), "utf8"), "already here");
  });

  it("400s for an invalid filename", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "../escape.md" }),
    });
    assert.equal(r.status, 400);
  });

  it("falls back to central's mirror-less create when this device has no mirror for the node", async () => {
    // No POST .../mirror first -- getMirrorPath resolves null.
    const r = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "remote-only.md", content: "central bytes" }),
    });
    assert.equal(r.status, 201);
    const body = (await r.json()) as { local_path: string | null };
    assert.equal(body.local_path, null);
    // Central's own createFile ran synchronously (no mirror to defer to).
    assert.equal(
      fake.bytes.get(posix.join(NODE_ROOT, "wip/remote-only.md"))?.toString("utf8"),
      "central bytes",
    );
  });
});

// Showtime handoff on the agent front door: mint against central's node
// verdict, exchange answers with the local sidecar's MCP URL, the node name
// from sync-info and this device's mirror.
describe("agent-mode REST write gate (hardened posture)", () => {
  let originalSecret: string | undefined;
  before(() => {
    originalSecret = process.env.PORTUNI_WEBVIEW_PROXY_SECRET;
    process.env.PORTUNI_WEBVIEW_PROXY_SECRET = "test-webview-secret";
  });
  after(() => {
    if (originalSecret === undefined) delete process.env.PORTUNI_WEBVIEW_PROXY_SECRET;
    else process.env.PORTUNI_WEBVIEW_PROXY_SECRET = originalSecret;
  });

  it("refuses file lifecycle mutations without the webview-proxy marker, allows them with it", async () => {
    const proven = { "X-Portuni-Webview-Proxy": "test-webview-secret" };
    // Mirror create is gated too.
    const bare = await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    assert.equal(bare.status, 403);
    const ok = await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST", headers: proven });
    assert.ok(ok.status === 201 || ok.status === 200);

    const bareCreate = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "gated.md", content: "x" }),
    });
    assert.equal(bareCreate.status, 403);
    const body = (await bareCreate.json()) as { error: string };
    assert.equal(body.error, "write_refused");
    const created = await authFetch(`${base}/nodes/${NODE_ID}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...proven },
      body: JSON.stringify({ filename: "gated.md", content: "x" }),
    });
    assert.equal(created.status, 201);
    const { id: fileId } = (await created.json()) as { id: string };

    const bareRename = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename: "nope.md" }),
    });
    assert.equal(bareRename.status, 403);
    const bareResolve = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "keep_local" }),
    });
    assert.equal(bareResolve.status, 403);
    const barePut = await authFetch(`${base}/nodes/${NODE_ID}/file?path=wip/gated.md`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "y" }),
    });
    assert.equal(barePut.status, 403);
    const bareSync = await authFetch(`${base}/nodes/${NODE_ID}/sync`, { method: "POST" });
    assert.equal(bareSync.status, 403);
    const bareDelete = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
    });
    assert.equal(bareDelete.status, 403);
    assert.equal(fake.deleted.length, 0);
    // Reads stay open.
    const status = await authFetch(`${base}/nodes/${NODE_ID}/sync-status`);
    assert.equal(status.status, 200);
    const provenDelete = await authFetch(`${base}/nodes/${NODE_ID}/files/${fileId}?confirmed=true`, {
      method: "DELETE",
      headers: proven,
    });
    assert.equal(provenDelete.status, 200);
  });
});

describe("agent router: /runners (device-local registry, #319)", () => {
  it("serves the runner registry and provider instances from this device's sidecar, not central", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "portuni-agent-runners-"));
    const previousDataDir = process.env.PORTUNI_DATA_DIR;
    process.env.PORTUNI_DATA_DIR = dataDir;
    try {
      const runners = await authFetch(`${base}/runners`);
      assert.equal(runners.status, 200);
      assert.ok(Array.isArray(((await runners.json()) as { runners: unknown[] }).runners));

      const created = await authFetch(`${base}/runners/instances`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Práce", runner: "claude", env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } }),
      });
      assert.equal(created.status, 201);
      const instance = (await created.json()) as { id: string; env_keys: string[] };
      assert.deepEqual(instance.env_keys, ["CLAUDE_CONFIG_DIR"]);

      const setDefault = await authFetch(`${base}/runners/instances/${instance.id}/org-default`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ org_id: "org-1" }),
      });
      assert.equal(setDefault.status, 200);
      const cleared = await authFetch(`${base}/runners/org-defaults/org-1`, { method: "DELETE" });
      assert.equal(cleared.status, 200);

      const listed = await authFetch(`${base}/runners/instances`);
      const body = (await listed.json()) as { instances: { id: string; org_defaults: string[] }[] };
      assert.deepEqual(body.instances.find((i) => i.id === instance.id)?.org_defaults, []);

      const deleted = await authFetch(`${base}/runners/instances/${instance.id}`, { method: "DELETE" });
      assert.equal(deleted.status, 200);
    } finally {
      if (previousDataDir === undefined) delete process.env.PORTUNI_DATA_DIR;
      else process.env.PORTUNI_DATA_DIR = previousDataDir;
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("agent router: /auth/handoff", () => {
  const post = (path: string, body: unknown, token?: string) =>
    globalThis.fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it("mint -> exchange round trip carries the launch token, MCP URL, name and mirror", async () => {
    await authFetch(`${base}/nodes/${NODE_ID}/mirror`, { method: "POST" });
    const mint = await post("/auth/handoff", { node_id: NODE_ID }, TEST_BEARER);
    assert.equal(mint.status, 200);
    const { code } = (await mint.json()) as { code: string };

    const ex = await post("/auth/handoff/exchange", { code });
    assert.equal(ex.status, 200);
    const body = (await ex.json()) as Record<string, unknown>;
    assert.equal(body.token, TEST_BEARER);
    assert.equal(body.mcp_url, `${base}/mcp?home_node_id=${NODE_ID}`);
    assert.equal(body.home_node_id, NODE_ID);
    assert.equal(body.node_name, "Stan GWS");
    assert.equal(body.mirror, mirrorRoot);

    assert.equal((await post("/auth/handoff/exchange", { code })).status, 404, "single use");
  });

  it("mint 404s for a node central does not know, 401s without a bearer", async () => {
    assert.equal((await post("/auth/handoff", { node_id: "N0000000000000000000000000" }, TEST_BEARER)).status, 404);
    assert.equal((await post("/auth/handoff", { node_id: NODE_ID })).status, 401);
  });
});
