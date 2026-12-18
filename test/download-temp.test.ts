// Leftover download temp files of a team-workspace pull: which ones the
// sweep before the next pull removes and which it must leave alone.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readdir, symlink, utimes } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  downloadTempPath,
  releaseDownloadTempPath,
  sweepStaleDownloadTemps,
  sweepMirrorDownloadTempsOnce,
  STALE_AFTER_MS,
} from "../apps/server/domain/sync/central/download-temp.js";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
// A pid that named a process which has exited: the OS says so, not this code.
const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;
const LIVE_OTHER_PID = process.ppid;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "portuni-dl-sweep-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Row = { name: string; kind?: "file" | "dir" | "symlink"; ageMs?: number; removed: boolean };
const DAY_PLUS = STALE_AFTER_MS + 60 * 60 * 1000;

const rows: Array<[string, Row]> = [
  ["own pid, not in flight", { name: `.portuni-dl-${process.pid}-${UUID}.tmp`, removed: true }],
  ["dead pid, just written", { name: `.portuni-dl-${DEAD_PID}-${UUID}.tmp`, removed: true }],
  ["live other pid, just written", { name: `.portuni-dl-${LIVE_OTHER_PID}-${UUID}.tmp`, removed: false }],
  ["live other pid, older than any download", { name: `.portuni-dl-${LIVE_OTHER_PID}-${UUID}.tmp`, ageMs: DAY_PLUS, removed: true }],
  ["user dotfile with the prefix", { name: ".portuni-dl-notes.tmp", ageMs: DAY_PLUS, removed: false }],
  ["no leading dot", { name: `portuni-dl-${DEAD_PID}-${UUID}.tmp`, removed: false }],
  ["other suffix", { name: `.portuni-dl-${DEAD_PID}-${UUID}.tmp.bak`, removed: false }],
  ["uppercase uuid", { name: `.portuni-dl-${DEAD_PID}-${UUID.toUpperCase()}.tmp`, removed: false }],
  ["pid 0", { name: `.portuni-dl-0-${UUID}.tmp`, removed: false }],
  ["directory with the name", { name: `.portuni-dl-${DEAD_PID}-${UUID}.tmp`, kind: "dir", removed: false }],
  ["symlink with the name", { name: `.portuni-dl-${DEAD_PID}-${UUID}.tmp`, kind: "symlink", removed: false }],
  ["the mirrored file itself", { name: "report.pdf", ageMs: DAY_PLUS, removed: false }],
];

describe("sweepStaleDownloadTemps", () => {
  for (const [label, row] of rows) {
    it(`${label} -> ${row.removed ? "removed" : "kept"}`, async () => {
      const p = join(dir, row.name);
      const kind = row.kind ?? "file";
      if (kind === "file") await writeFile(p, "partial");
      else if (kind === "dir") await mkdir(p);
      else {
        await writeFile(join(dir, "target"), "keep");
        await symlink(join(dir, "target"), p);
      }
      if (row.ageMs) {
        const t = new Date(Date.now() - row.ageMs);
        await utimes(p, t, t);
      }
      await sweepStaleDownloadTemps(dir);
      assert.equal((await readdir(dir)).includes(row.name), !row.removed);
    });
  }

  it("keeps a temp file a pull of this process still has open, then removes it once released", async () => {
    const p = downloadTempPath(dir);
    await writeFile(p, "half");
    assert.deepEqual(await sweepStaleDownloadTemps(dir), []);
    assert.deepEqual(await readdir(dir), [basename(p)]);
    releaseDownloadTempPath(p);
    assert.deepEqual(await sweepStaleDownloadTemps(dir), [basename(p)]);
    assert.deepEqual(await readdir(dir), []);
  });

  it("keeps an open temp file reached through another path to the same directory", async () => {
    await mkdir(join(dir, "Docs"));
    await symlink(join(dir, "Docs"), join(dir, "alias"));
    const p = downloadTempPath(join(dir, "Docs"));
    await writeFile(p, "half");
    assert.deepEqual(await sweepStaleDownloadTemps(join(dir, "alias")), []);
    assert.deepEqual(await readdir(join(dir, "Docs")), [basename(p)]);
    releaseDownloadTempPath(p);
  });

  it("a missing directory is not an error", async () => {
    assert.deepEqual(await sweepStaleDownloadTemps(join(dir, "nope")), []);
  });
});

describe("sweepMirrorDownloadTempsOnce", () => {
  it("removes leftovers in nested and dot folders, skips .git, and walks a mirror once", async () => {
    const leftover = `.portuni-dl-${DEAD_PID}-${UUID}.tmp`;
    await mkdir(join(dir, "outputs", "deep"), { recursive: true });
    await mkdir(join(dir, ".git"));
    await writeFile(join(dir, leftover), "x");
    await writeFile(join(dir, "outputs", "deep", leftover), "x");
    await writeFile(join(dir, ".git", leftover), "x");
    await mkdir(join(dir, ".assets"));
    await writeFile(join(dir, ".assets", leftover), "x");
    const removed = await sweepMirrorDownloadTempsOnce(dir);
    assert.deepEqual(
      removed.sort(),
      [join(dir, leftover), join(dir, "outputs", "deep", leftover), join(dir, ".assets", leftover)].sort(),
    );
    assert.deepEqual(await readdir(join(dir, ".git")), [leftover]);
    await writeFile(join(dir, leftover), "x");
    assert.deepEqual(await sweepMirrorDownloadTempsOnce(dir), []);
  });
});
