// A file row's "last modified" (#704). The status scan reports the on-disk
// mtime of tracked and untracked files; node detail reports the last push
// and who made it, except in a personal workspace, which has no remote. The
// row's own choice between the two is fileModifiedAt (apps/web/src/lib).
// The team workspace's sync agent is covered in test/agent-router.test.ts.

process.env.PORT = "14933";
process.env.HOST = "127.0.0.1";
useTestBearer();

import { authFetch, useTestBearer } from "./helpers/auth.js";
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { makeSharedDb, type SharedDb } from "./helpers/shared-db.js";
import { registerLocalFile } from "../apps/server/domain/sync/engine.js";
import { registerMirror } from "../apps/server/domain/sync/mirror-registry.js";
import { resetAdapterCacheForTests } from "../apps/server/domain/sync/adapter-cache.js";
import { resetLocalDbForTests } from "../apps/server/domain/sync/local-db.js";
import { setDbForTesting } from "../apps/server/infra/db.js";
import { resetGateCachesForTesting } from "../apps/server/http/middleware.js";
import { startHttpServer, type HttpServerHandle } from "../apps/server/http/server.js";
import { SOLO_USER } from "../apps/server/infra/schema.js";
import { loadNodeDetail } from "../apps/server/domain/queries/node-detail.js";
import { statusScanCentral } from "../apps/server/domain/sync/central/engine-central.js";
import type { CentralClient } from "../apps/server/domain/sync/central/client.js";
import { fileModifiedAt, toTreeFiles, type TreeFile } from "../apps/web/src/lib/file-tree.js";
import { parseServerTimestamp } from "../apps/web/src/lib/format.js";
import type {
  DetailFile,
  NodeDetail,
  SyncStatusFile,
  SyncStatusResponse,
} from "../apps/server/shared/api-types.js";

const DISK_TIME = new Date("2026-03-04T05:06:07.000Z");
const UNTRACKED_TIME = new Date("2026-02-01T10:00:00.000Z");
const PUSHED_AT = "2026-05-06T07:08:09.000Z";

let handle: HttpServerHandle;
let workspace: string;
let shared: SharedDb;
let base: string;
let originalWorkspaceRoot: string | undefined;

beforeEach(async () => {
  resetGateCachesForTesting();
  workspace = await mkdtemp(join(tmpdir(), "portuni-modified-at-"));
  originalWorkspaceRoot = process.env.PORTUNI_WORKSPACE_ROOT;
  process.env.PORTUNI_WORKSPACE_ROOT = workspace;
  resetLocalDbForTests();
  resetAdapterCacheForTests();
  shared = await makeSharedDb();
  setDbForTesting(shared.db);
  handle = startHttpServer({ port: 0, host: "127.0.0.1", registerSigint: false });
  if (!handle.server.listening) {
    await new Promise<void>((r) => handle.server.once("listening", r));
  }
  const port = (handle.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  process.env.PORT = String(port);
  resetGateCachesForTesting();
});

afterEach(async () => {
  await handle.shutdown();
  setDbForTesting(null);
  resetLocalDbForTests();
  resetAdapterCacheForTests();
  delete process.env.PORTUNI_AUTH_MODE;
  if (originalWorkspaceRoot === undefined) delete process.env.PORTUNI_WORKSPACE_ROOT;
  else process.env.PORTUNI_WORKSPACE_ROOT = originalWorkspaceRoot;
  await rm(workspace, { recursive: true, force: true });
});

// Two tracked files (one on disk with a known mtime, one gone from disk) and
// one untracked file, both marked as pushed by U1 ("A") so the personal
// workspace's suppression of push facts is visible.
async function seedMirror(): Promise<{ presentId: string; goneId: string }> {
  const mirrorRoot = join(workspace, "mirror");
  await registerMirror(SOLO_USER, shared.nodeId, mirrorRoot);
  const srcA = join(workspace, "present.md");
  const srcB = join(workspace, "gone.md");
  await writeFile(srcA, "here");
  await writeFile(srcB, "soon gone");
  const present = await registerLocalFile(shared.db, { userId: SOLO_USER, nodeId: shared.nodeId, localPath: srcA });
  const gone = await registerLocalFile(shared.db, { userId: SOLO_USER, nodeId: shared.nodeId, localPath: srcB });
  await utimes(present.local_path, DISK_TIME, DISK_TIME);
  await rm(gone.local_path);
  await mkdir(join(mirrorRoot, "wip"), { recursive: true });
  const loose = join(mirrorRoot, "wip", "loose.md");
  await writeFile(loose, "untracked");
  await utimes(loose, UNTRACKED_TIME, UNTRACKED_TIME);
  await shared.db.execute({
    sql: "UPDATE files SET last_pushed_at = ?, last_pushed_by = ? WHERE node_id = ?",
    args: [PUSHED_AT, "U1", shared.nodeId],
  });
  return { presentId: present.file_id, goneId: gone.file_id };
}

describe("personal workspace: GET /nodes/:id/sync-status carries the disk mtime", () => {
  it("a tracked file on disk has its mtime, a missing one null, an untracked one its mtime", async () => {
    const { presentId, goneId } = await seedMirror();
    const res = await authFetch(`${base}/nodes/${shared.nodeId}/sync-status`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as SyncStatusResponse;
    const byId = new Map(body.files.map((f) => [f.file_id, f]));
    assert.equal(byId.get(presentId)?.sync_class, "clean");
    assert.equal(byId.get(presentId)?.local_modified_at, DISK_TIME.toISOString());
    assert.equal(byId.get(goneId)?.sync_class, "deleted_local");
    assert.equal(byId.get(goneId)?.local_modified_at, null);
    assert.equal(body.untracked.length, 1);
    assert.equal(body.untracked[0].filename, "loose.md");
    assert.equal(body.untracked[0].local_modified_at, UNTRACKED_TIME.toISOString());
  });

  it("a second scan reports the same mtime from the hash cache, and a touched file its new one", async () => {
    const { presentId } = await seedMirror();
    const first = (await (await authFetch(`${base}/nodes/${shared.nodeId}/sync-status`)).json()) as SyncStatusResponse;
    const second = (await (await authFetch(`${base}/nodes/${shared.nodeId}/sync-status`)).json()) as SyncStatusResponse;
    const pick = (b: SyncStatusResponse) => b.files.find((f) => f.file_id === presentId)?.local_modified_at;
    assert.equal(pick(first), DISK_TIME.toISOString());
    assert.equal(pick(second), DISK_TIME.toISOString());
    const later = new Date("2026-04-01T00:00:00.000Z");
    const detail = (await (await authFetch(`${base}/nodes/${shared.nodeId}`)).json()) as NodeDetail;
    const path = detail.files.find((f) => f.id === presentId)?.local_path;
    assert.ok(path);
    await utimes(path, later, later);
    const third = (await (await authFetch(`${base}/nodes/${shared.nodeId}/sync-status`)).json()) as SyncStatusResponse;
    assert.equal(pick(third), later.toISOString());
  });

  it("node detail carries no push facts in a personal workspace", async () => {
    await seedMirror();
    const res = await authFetch(`${base}/nodes/${shared.nodeId}`);
    assert.equal(res.status, 200);
    const detail = (await res.json()) as NodeDetail;
    assert.equal(detail.files.length, 2);
    for (const f of detail.files) {
      assert.equal(f.last_pushed_at, null);
      assert.equal(f.last_pushed_by_name, null);
    }
  });
});

describe("central server: node detail carries the last push and the pusher's name", () => {
  it("pushed file -> time and name; never-pushed file -> nulls", async () => {
    const { presentId, goneId } = await seedMirror();
    await shared.db.execute({
      sql: "UPDATE files SET last_pushed_at = NULL, last_pushed_by = NULL WHERE id = ?",
      args: [goneId],
    });
    process.env.PORTUNI_AUTH_MODE = "google";
    const detail = await loadNodeDetail(shared.db, SOLO_USER, shared.nodeId, {
      userId: SOLO_USER,
      globalScope: "admin",
      groups: [],
      groupIds: [],
    });
    assert.ok(detail);
    const byId = new Map(detail.files.map((f) => [f.id, f]));
    // libSQL returns the stored ISO text, Postgres a TIMESTAMPTZ rendered as
    // "YYYY-MM-DD HH:MM:SS" (UTC): the instant is what must match.
    assert.equal(
      parseServerTimestamp(byId.get(presentId)?.last_pushed_at)?.getTime(),
      Date.parse(PUSHED_AT),
    );
    assert.equal(byId.get(presentId)?.last_pushed_by_name, "A");
    assert.equal(byId.get(goneId)?.last_pushed_at, null);
    assert.equal(byId.get(goneId)?.last_pushed_by_name, null);
  });
});

describe("team workspace device: a file the scan does not hash still has its disk time", () => {
  it("no remote routed yet (remote_error) and a native file both report the mtime", async () => {
    const mirrorRoot = join(workspace, "agent-mirror");
    await registerMirror(SOLO_USER, shared.nodeId, mirrorRoot);
    const nodeRoot = "workflow/projects/stan-gws";
    await mkdir(join(mirrorRoot, "wip"), { recursive: true });
    for (const name of ["plain.md", "deck.gslides"]) {
      const p = join(mirrorRoot, "wip", name);
      await writeFile(p, "x");
      await utimes(p, DISK_TIME, DISK_TIME);
    }
    const file = (id: string, filename: string, native: boolean) => ({
      id,
      filename,
      status: "wip",
      remote_path: `${nodeRoot}/wip/${filename}`,
      current_remote_hash: null,
      is_native_format: native,
      mime_type: null,
    });
    const result = await statusScanCentral({} as CentralClient, {
      userId: SOLO_USER,
      nodeId: shared.nodeId,
      includeDiscovery: false,
      preloadedInfo: {
        node: { id: shared.nodeId, name: "Stan GWS", type: "project", sync_key: "stan-gws", org_sync_key: "workflow" },
        remote_name: null,
        files: [file("F-PLAIN", "plain.md", false), file("F-NATIVE", "deck.gslides", true)],
      },
    });
    assert.equal(result.remote_error[0]?.file_id, "F-PLAIN");
    assert.equal(result.remote_error[0]?.local_modified_at, DISK_TIME.toISOString());
    assert.equal(result.native[0]?.file_id, "F-NATIVE");
    assert.equal(result.native[0]?.local_modified_at, DISK_TIME.toISOString());
  });
});

describe("fileModifiedAt: what the file row shows", () => {
  const file = (over: Partial<TreeFile>): TreeFile => ({
    relative_path: "wip/a.md",
    filename: "a.md",
    mime_type: null,
    fileId: "F1",
    local_path: null,
    ...over,
  });

  it("the disk time wins over the push time", () => {
    const f = file({ local_modified_at: DISK_TIME.toISOString(), last_pushed_at: PUSHED_AT });
    assert.equal(fileModifiedAt(f, "central"), DISK_TIME.toISOString());
    assert.equal(fileModifiedAt(f, "local"), DISK_TIME.toISOString());
  });

  it("not on this device: the push time stands in, in a team workspace only", () => {
    const f = file({ local_modified_at: null, last_pushed_at: PUSHED_AT, disk_known: true });
    assert.equal(fileModifiedAt(f, "central"), PUSHED_AT);
    assert.equal(fileModifiedAt(f, "local"), null);
  });

  it("no scan has reported the file yet: nothing, not the push time", () => {
    const f = file({ local_modified_at: null, last_pushed_at: PUSHED_AT });
    assert.equal(fileModifiedAt(f, "central"), null);
    assert.equal(fileModifiedAt({ ...f, disk_known: false }, "central"), null);
  });

  it("neither: nothing is shown", () => {
    assert.equal(fileModifiedAt(file({}), "central"), null);
    assert.equal(fileModifiedAt(file({ local_modified_at: null, last_pushed_at: null }), "central"), null);
  });

  it("an untracked file shows its disk time", () => {
    const f = file({ fileId: null, local_modified_at: UNTRACKED_TIME.toISOString() });
    assert.equal(fileModifiedAt(f, "local"), UNTRACKED_TIME.toISOString());
    assert.equal(fileModifiedAt(f, "central"), UNTRACKED_TIME.toISOString());
  });
});

describe("toTreeFiles + fileModifiedAt: the push time stands in only once a scan says the file is not here", () => {
  const detail = (over: Partial<DetailFile> = {}): DetailFile =>
    ({
      id: "F1",
      filename: "a.md",
      mime_type: null,
      relative_path: "wip/a.md",
      local_path: null,
      last_pushed_at: PUSHED_AT,
      last_pushed_by_name: "A",
      ...over,
    }) as DetailFile;
  const status = (local_modified_at: string | null): Map<string, SyncStatusFile> =>
    new Map([["F1", { file_id: "F1", local_modified_at } as SyncStatusFile]]);
  const disk = DISK_TIME.toISOString();
  // Expected values from issue #704 item 2: disk time; else, when the file
  // is not on this device, the push time (team workspace only); else none.
  // "Not on this device" is only known from a scan that reported the file.
  const cases: Array<{
    name: string;
    status: Map<string, SyncStatusFile>;
    file?: Partial<DetailFile>;
    central: string | null;
    local: string | null;
  }> = [
    { name: "status not loaded yet (empty map)", status: new Map(), central: null, local: null },
    {
      name: "status for another file only (this one not reported)",
      status: new Map([["F2", { file_id: "F2", local_modified_at: disk } as SyncStatusFile]]),
      central: null,
      local: null,
    },
    { name: "scan: on disk", status: status(disk), central: disk, local: disk },
    { name: "scan: not on this device", status: status(null), central: PUSHED_AT, local: null },
    {
      name: "scan: not on this device, never pushed",
      status: status(null),
      file: { last_pushed_at: null, last_pushed_by_name: null },
      central: null,
      local: null,
    },
    {
      name: "status not loaded, never pushed",
      status: new Map(),
      file: { last_pushed_at: null, last_pushed_by_name: null },
      central: null,
      local: null,
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const [row] = toTreeFiles([detail(c.file)], [], c.status, null);
      assert.ok(row);
      assert.equal(fileModifiedAt(row, "central"), c.central);
      assert.equal(fileModifiedAt(row, "local"), c.local);
    });
  }

  it("an untracked file shows its disk time with no status entry at all", () => {
    const [row] = toTreeFiles(
      [],
      [
        {
          relative_path: "wip/u.md",
          filename: "u.md",
          local_path: "/m/wip/u.md",
          mime_type: null,
          local_modified_at: UNTRACKED_TIME.toISOString(),
        },
      ],
      new Map(),
      null,
    );
    assert.ok(row);
    assert.equal(fileModifiedAt(row, "central"), UNTRACKED_TIME.toISOString());
    assert.equal(fileModifiedAt(row, "local"), UNTRACKED_TIME.toISOString());
  });
});
