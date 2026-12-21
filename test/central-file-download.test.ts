// A team workspace's file download end to end: central's
// GET /nodes/:id/file?encoding=raw handler on a real socket, read by the
// sync agent's HTTP CentralClient. The file goes through as a byte stream
// (no base64, no JSON envelope), its hash in the response headers or
// computed by the agent, and lands in the destination only whole.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { makeSharedDb, type SharedDb } from "./helpers/shared-db.js";
import { useRemoteCapableEnv } from "./helpers/remote-capable-env.js";
import { setDbForTesting } from "../apps/server/infra/db.js";
import { resetLocalDbForTests } from "../apps/server/domain/sync/local-db.js";
import {
  resetAdapterCacheForTests,
  setAdapterForTests,
} from "../apps/server/domain/sync/adapter-cache.js";
import { registerFileRecordRemote, getNodeSyncInfo } from "../apps/server/domain/sync/sync-remote-api.js";
import { handleGetFileContent } from "../apps/server/api/files.js";
import {
  createHttpCentralClient,
  CentralHttpError,
  CentralUnreachableError,
} from "../apps/server/domain/sync/central/client.js";
import type { FileAdapter, FileRef } from "../apps/server/domain/sync/types.js";
import type { RequestIdentity } from "../apps/server/auth/request-identity.js";

useRemoteCapableEnv();

const IDENTITY: RequestIdentity = {
  userId: "U1",
  email: "a@b",
  name: "A",
  globalScope: "admin",
  groups: [],
  groupIds: [],
  via: "google",
};

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

let shared: SharedDb;
let server: Server;
let baseUrl: string;
let workspace: string;
let originalRoot: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "portuni-download-"));
  originalRoot = process.env.PORTUNI_WORKSPACE_ROOT;
  process.env.PORTUNI_WORKSPACE_ROOT = await mkdtemp(join(tmpdir(), "portuni-download-ws-"));
  resetLocalDbForTests();
  resetAdapterCacheForTests();
  shared = await makeSharedDb();
  setDbForTesting(shared.db);
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://central");
    const nodeId = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    void handleGetFileContent(req, res, IDENTITY, nodeId, url);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  setDbForTesting(null);
  resetLocalDbForTests();
  resetAdapterCacheForTests();
  await rm(workspace, { recursive: true, force: true });
  await rm(process.env.PORTUNI_WORKSPACE_ROOT!, { recursive: true, force: true });
  if (originalRoot === undefined) delete process.env.PORTUNI_WORKSPACE_ROOT;
  else process.env.PORTUNI_WORKSPACE_ROOT = originalRoot;
  await rm(shared.remoteRoot, { recursive: true, force: true });
});

function client() {
  return createHttpCentralClient({ baseUrl, token: "t", requestTimeoutMs: 5_000 });
}

async function remotePathOf(relPath: string): Promise<string> {
  await registerFileRecordRemote(shared.db, { userId: "U1", nodeId: shared.nodeId, relPath });
  const info = await getNodeSyncInfo(shared.db, shared.nodeId);
  const rec = info.files.find((f) => f.filename === relPath.split("/").pop());
  return rec!.remote_path as string;
}

// An fs-like adapter whose getStream hands the file out in small chunks,
// counting reads; get() is never expected to be called.
function streamingAdapter(
  files: Map<string, Buffer>,
  opts: { chunk: number; failAfter?: number; hash?: (b: Buffer) => string | null },
): FileAdapter & { gets: number; streams: number } {
  const a = {
    gets: 0,
    streams: 0,
    async put(): Promise<FileRef> {
      throw new Error("not used");
    },
    async get(path: string) {
      a.gets += 1;
      const b = files.get(path);
      if (!b) throw new Error("missing");
      return b;
    },
    async getStream(path: string) {
      a.streams += 1;
      const b = files.get(path);
      if (!b) throw new Error("missing");
      async function* body(): AsyncIterable<Uint8Array> {
        for (let i = 0; i < b!.length; i += opts.chunk) {
          if (opts.failAfter !== undefined && i >= opts.failAfter) throw new Error("remote dropped the stream");
          yield b!.subarray(i, i + opts.chunk);
        }
      }
      return { body: body(), size: b.length };
    },
    async stat(path: string): Promise<FileRef | null> {
      const b = files.get(path);
      if (!b) return null;
      return {
        path,
        size: b.length,
        hash: opts.hash ? opts.hash(b) : null,
        modified_at: new Date(),
        is_native_format: false,
      };
    },
    async list() {
      return [];
    },
    delete: async () => undefined,
    rename: async () => undefined,
    async url() {
      return "";
    },
  };
  return a;
}

describe("GET /nodes/:id/file?encoding=raw + CentralClient.downloadFile", () => {
  it("streams a multi-megabyte file from the routed remote into the destination", async () => {
    const rp = await remotePathOf("wip/big.bin");
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
    await mkdir(dirname(join(shared.remoteRoot, rp)), { recursive: true });
    await writeFile(join(shared.remoteRoot, rp), bytes);

    const dest = join(workspace, "big.bin");
    const r = await client().downloadFile(shared.nodeId, "wip/big.bin", dest);
    assert.equal(r.size, bytes.length);
    assert.equal(r.version, sha(bytes));
    // No hash from the fs stat: the canonical hash is the sha256 of the bytes.
    assert.equal(r.canonicalHash, sha(bytes));
    assert.deepEqual(await readFile(dest), bytes);
    // central backfilled the hash it computed while streaming.
    const row = await shared.db.execute({
      sql: "SELECT current_remote_hash FROM files WHERE remote_path = ?",
      args: [rp],
    });
    assert.equal(row.rows[0].current_remote_hash, sha(bytes));

    // getFileRaw (for reads that need the bytes) rides the same stream.
    const raw = await client().getFileRaw(shared.nodeId, "wip/big.bin");
    assert.deepEqual(raw.bytes, bytes);
    assert.equal(raw.version, sha(bytes));
  });

  it("passes the adapter's stream through and takes the canonical hash from the remote's stat", async () => {
    const rp = await remotePathOf("wip/drive.bin");
    const bytes = Buffer.from("drive bytes ".repeat(50_000));
    const adapter = streamingAdapter(new Map([[rp, bytes]]), { chunk: 64 * 1024, hash: md5 });
    setAdapterForTests("test-fs", adapter);

    const r = await client().downloadFile(shared.nodeId, "wip/drive.bin", null);
    assert.equal(r.canonicalHash, md5(bytes));
    assert.equal(r.version, sha(bytes));
    assert.equal(r.size, bytes.length);
    assert.equal(adapter.gets, 0, "central never read the whole file");
    assert.ok(adapter.streams >= 1);
  });

  it("a tracked record (fast path) gets its canonical hash computed by the agent with the record's algorithm", async () => {
    const rp = await remotePathOf("wip/tracked.bin");
    const bytes = Buffer.from("tracked content");
    await shared.db.execute({
      sql: "UPDATE files SET current_remote_hash = ? WHERE remote_path = ?",
      args: ["0".repeat(32), rp],
    });
    setAdapterForTests("test-fs", streamingAdapter(new Map([[rp, bytes]]), { chunk: 4 }));
    const r = await client().downloadFile(shared.nodeId, "wip/tracked.bin", null);
    assert.equal(r.canonicalHash, md5(bytes), "the stale stored hash only names the algorithm");
  });

  it("a stream that breaks halfway leaves no destination file behind", async () => {
    const rp = await remotePathOf("wip/broken.bin");
    const bytes = Buffer.alloc(512 * 1024, 7);
    setAdapterForTests(
      "test-fs",
      streamingAdapter(new Map([[rp, bytes]]), { chunk: 64 * 1024, failAfter: 256 * 1024, hash: () => null }),
    );
    const dest = join(workspace, "broken.bin");
    await assert.rejects(
      () => client().downloadFile(shared.nodeId, "wip/broken.bin", dest),
      (e: unknown) => e instanceof CentralUnreachableError,
    );
    assert.deepEqual(await readdir(workspace), []);
  });

  it("a missing object is central's NOT_FOUND, before any byte", async () => {
    await remotePathOf("wip/missing.bin");
    const dest = join(workspace, "missing.bin");
    await assert.rejects(
      () => client().downloadFile(shared.nodeId, "wip/missing.bin", dest),
      (e: unknown) => e instanceof CentralHttpError && e.status === 404 && e.code === "NOT_FOUND",
    );
    assert.deepEqual(await readdir(workspace), []);
  });
});
