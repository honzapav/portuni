// deploy/release.sh end to end against a local git origin, with fakes for
// what the droplet provides: npm (and the esbuild it installs), systemctl,
// curl answering /health from the release `current` points at, the bundled
// verify and backup. The script is written for the droplet (GNU coreutils,
// flock), so the suite runs on Linux only (CI) and is skipped elsewhere.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RELEASE_SH = new URL("../deploy/release.sh", import.meta.url).pathname;
const linux =
  process.platform === "linux" && spawnSync("flock", ["-h"], { stdio: "ignore" }).status === 0;

let root: string;
let work: string; // working clone that pushes to origin
let deployRoot: string;
let fake: string;
let logs: string;

function sh(cmd: string, cwd: string): string {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
  return r.stdout.trim();
}

function exe(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
}

/** Commits a change to `file` on main of the origin; returns the SHA. */
function commit(file: string, message: string): string {
  mkdirSync(join(work, file, ".."), { recursive: true });
  writeFileSync(join(work, file), `${message}\n`);
  sh(`git add -A && git commit -qm "${message}" && git push -q origin HEAD:main`, work);
  return sh("git rev-parse HEAD", work);
}

function release(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("bash", [RELEASE_SH, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      DEPLOY_ROOT: deployRoot,
      SERVER_ENV: "/dev/null",
      DEPLOY_ENV: "/dev/null",
      TURSO_URL: "libsql://example.invalid",
      NODE: process.execPath,
      NPM: join(fake, "npm"),
      CURL: join(fake, "curl"),
      SYSTEMCTL: join(fake, "systemctl"),
      HEALTH_TRIES: "2",
      HEALTH_INTERVAL: "0",
      FAKE: fake,
      FAKE_LOGS: logs,
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const current = () => readFileSync(join(deployRoot, "current", "REVISION"), "utf8").trim();
const log = (name: string) => {
  const p = join(logs, name);
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : [];
};
const clearLogs = () => {
  rmSync(logs, { recursive: true, force: true });
  mkdirSync(logs);
};

describe("deploy/release.sh", { skip: linux ? false : "needs Linux (flock, GNU coreutils)" }, () => {
  let first: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "portuni-release-"));
    fake = join(root, "fake");
    logs = join(root, "logs");
    deployRoot = join(root, "opt");
    work = join(root, "work");
    for (const d of [fake, logs, deployRoot, work]) mkdirSync(d, { recursive: true });

    // npm ci installs the fake esbuild; npm run build makes dist/index.js.
    exe(
      join(fake, "npm"),
      `#!/usr/bin/env bash
echo "npm $* in $PWD" >> "$FAKE_LOGS/npm.log"
case $1 in
  ci) [[ -z \${FAKE_NPM_FAIL:-} ]] || exit 1
      mkdir -p node_modules/.bin && cp "$FAKE/esbuild" node_modules/.bin/esbuild ;;
  run) mkdir -p dist && echo 'console.log("server")' > dist/index.js ;;
esac
`,
    );
    // esbuild "bundles" verify and the backup into the fakes below.
    exe(
      join(fake, "esbuild"),
      `#!/usr/bin/env bash
for a in "$@"; do case $a in --outfile=*) out=\${a#--outfile=} ;; esac; done
case $out in
  *verify.mjs) cp "$FAKE/verify.mjs" "$out" ;;
  *backup-turso.mjs) cp "$FAKE/backup.mjs" "$out" ;;
esac
`,
    );
    writeFileSync(
      join(fake, "verify.mjs"),
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOGS + "/verify.log", process.argv.slice(2).join(" ") + "\\n");
const v = process.env.FAKE_VERIFY ?? "ok";
if (v === "ok") { console.log("verify: ok"); process.exit(0); }
if (v === "silent") process.exit(0);
if (v === "pending") { console.log("  wait  CI running"); console.log("verify: pending"); process.exit(10); }
console.log("  STOP  direct push"); console.log("verify: stop (direct push)"); process.exit(10);
`,
    );
    writeFileSync(
      join(fake, "backup.mjs"),
      `import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
const dir = process.argv[process.argv.indexOf("--out-dir") + 1];
appendFileSync(process.env.FAKE_LOGS + "/backup.log", "backup " + process.env.TURSO_URL + "\\n");
if (process.env.FAKE_BACKUP_FAIL) { console.error("Backup failed: the dump is not a usable backup"); process.exit(1); }
mkdirSync(dir, { recursive: true });
const p = dir + "/portuni-backup-" + process.hrtime.bigint() + ".sql";
writeFileSync(p, "dump");
console.log("backup ok: " + p);
`,
    );
    exe(
      join(fake, "systemctl"),
      `#!/usr/bin/env bash
echo "$* -> $(cat "$DEPLOY_ROOT/current/REVISION")" >> "$FAKE_LOGS/systemctl.log"
`,
    );
    // /health of the "restarted" server: the revision `current` points at,
    // unless that revision is the one set to crash.
    exe(
      join(fake, "curl"),
      `#!/usr/bin/env bash
rev=$(cat "$DEPLOY_ROOT/current/REVISION")
[[ $rev != "\${FAKE_BAD_REVISION:-}" ]] || exit 22
printf '{"status":"ok","revision":"%s"}' "$rev"
`,
    );

    sh("git init -q --bare -b main origin.git", root);
    sh("git init -q -b main . && git remote add origin ../origin.git", work);
    sh("git config user.email t@example.invalid && git config user.name t", work);
    for (const f of ["deploy/verify.ts", "deploy/release.sh", "scripts/backup-turso.ts", "package.json", "package-lock.json"]) {
      mkdirSync(join(work, f, ".."), { recursive: true });
      writeFileSync(join(work, f), "{}\n");
    }
    first = commit("apps/server/index.ts", "feat: first");
    sh(`git clone -q "${join(root, "origin.git")}" repo`, deployRoot);
  });

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("refuses the timer before the first deployment", () => {
    const r = release([]);
    assert.equal(r.code, 2);
    assert.match(r.out, /release.sh bootstrap <sha>/);
  });

  it("bootstrap: verify --first, backup, switch, restart, health", () => {
    clearLogs();
    const r = release(["bootstrap", first]);
    assert.equal(r.code, 0, r.out);
    assert.equal(current(), first);
    assert.deepEqual(log("verify.log"), [`--first --target ${first}`]);
    assert.deepEqual(log("backup.log"), ["backup libsql://example.invalid"]);
    assert.deepEqual(log("systemctl.log"), [`restart portuni.service -> ${first}`]);
    const rel = readlinkSync(join(deployRoot, "current"));
    assert.equal(readFileSync(join(rel, "revision.env"), "utf8"), `PORTUNI_REVISION=${first}\n`);
    assert.ok(existsSync(join(rel, "dist", "index.js")));
    assert.ok(existsSync(join(rel, "deploy", "release.sh")));
    assert.ok(log("npm.log").some((l) => l.startsWith("npm ci --omit=dev")));
    assert.equal(readdirSync(join(deployRoot, "backups")).length, 1);
    // No build directory or worktree is left behind.
    assert.deepEqual(readdirSync(deployRoot).filter((d) => d.startsWith("build.")), []);
    assert.equal(sh("git worktree list | wc -l", join(deployRoot, "repo")), "1");
  });

  it("bootstrap is refused once a release is deployed", () => {
    const r = release(["bootstrap", first]);
    assert.equal(r.code, 2);
    assert.match(r.out, /only for the first deployment/);
  });

  it("nothing to do when the tip of main is deployed", () => {
    clearLogs();
    assert.equal(release([]).code, 0);
    assert.deepEqual(log("verify.log"), []);
    assert.deepEqual(log("systemctl.log"), []);
  });

  it("a commit touching nothing the server runs is not deployed", () => {
    clearLogs();
    commit("docs/readme.md", "docs: words");
    const r = release([]);
    assert.equal(r.code, 0);
    assert.match(r.out, /changes nothing the server runs/);
    assert.equal(current(), first);
    assert.deepEqual(log("verify.log"), []);
  });

  let second: string;
  it("deploys a server change from the tip of main, verified against the deployed SHA", () => {
    clearLogs();
    second = commit("apps/server/api/x.ts", "feat: second");
    const r = release([]);
    assert.equal(r.code, 0, r.out);
    assert.equal(current(), second);
    assert.deepEqual(log("verify.log"), [`--deployed ${first} --target ${second}`]);
    assert.equal(log("backup.log").length, 1);
  });

  it("waits while CI of the target is pending, without remembering a stop", () => {
    clearLogs();
    const third = commit("apps/server/api/y.ts", "feat: third");
    const r = release([], { FAKE_VERIFY: "pending" });
    assert.equal(r.code, 10);
    assert.equal(current(), second);
    assert.equal(existsSync(join(deployRoot, "state", "stopped", third)), false);
    assert.deepEqual(log("backup.log"), []);
  });

  it("a verify stop waits, is reported once and not rechecked within the window", () => {
    clearLogs();
    const third = sh("git rev-parse HEAD", work);
    const a = release([], { FAKE_VERIFY: "stop" });
    assert.equal(a.code, 10);
    assert.ok(a.out.includes("stop: verify stopped:   STOP  direct push|verify: stop (direct push)"), a.out);
    const b = release([], { FAKE_VERIFY: "stop" });
    assert.equal(b.code, 10);
    assert.match(b.out, /next check after 1800s/);
    assert.equal(log("verify.log").length, 1);
    assert.equal(readFileSync(join(deployRoot, "state", "reported", third), "utf8").split("\n").filter(Boolean).length, 1);
    // A human deploys it once the cause is fixed: the manual run verifies again.
    const c = release([third]);
    assert.equal(c.code, 0, c.out);
    assert.equal(current(), third);
  });

  it("a verify that exits 0 without saying ok deploys nothing (fail closed)", () => {
    clearLogs();
    const before = current();
    commit("apps/server/api/v.ts", "feat: silent");
    const r = release([], { FAKE_VERIFY: "silent" });
    assert.equal(r.code, 2);
    assert.match(r.out, /verify exited 0 without "verify: ok"/);
    assert.equal(current(), before);
    assert.deepEqual(log("backup.log"), []);
  });

  it("a failed backup deploys nothing", () => {
    clearLogs();
    const before = current();
    commit("apps/server/api/z.ts", "feat: fourth");
    const r = release([], { FAKE_BACKUP_FAIL: "1" });
    assert.equal(r.code, 1);
    assert.match(r.out, /backup failed or did not pass its check; nothing deployed/);
    assert.equal(current(), before);
    assert.deepEqual(log("systemctl.log"), []);
  });

  it("a Postgres database stops the deploy: the Turso backup would not cover it", () => {
    clearLogs();
    const before = current();
    const r = release([], { PORTUNI_DATABASE_URL: "postgres://db.invalid/portuni" });
    assert.equal(r.code, 10);
    assert.equal(current(), before);
    assert.deepEqual(log("backup.log"), []);
  });

  it("a failed build deploys nothing", () => {
    clearLogs();
    const before = current();
    const target = commit("apps/server/api/w.ts", "feat: fifth");
    const r = release([], { FAKE_NPM_FAIL: "1" });
    assert.equal(r.code, 1);
    assert.match(r.out, /npm ci or build of [0-9a-f]{40} failed/);
    assert.equal(current(), before);
    assert.equal(existsSync(join(deployRoot, "releases", target)), false);
    assert.deepEqual(readdirSync(deployRoot).filter((d) => d.startsWith("build.")), []);
  });

  it("an unhealthy release goes back to the previous one and is not retried by the timer", () => {
    clearLogs();
    const before = current();
    const bad = sh("git rev-parse HEAD", work);
    const r = release([], { FAKE_BAD_REVISION: bad });
    assert.equal(r.code, 1);
    assert.match(r.out, /health of [0-9a-f]{40} failed; back to .*, healthy/);
    assert.equal(current(), before);
    assert.deepEqual(log("systemctl.log"), [
      `restart portuni.service -> ${bad}`,
      `restart portuni.service -> ${before}`,
    ]);
    assert.ok(existsSync(join(deployRoot, "state", "failed", bad)));
    clearLogs();
    const again = release([], { FAKE_BAD_REVISION: bad });
    assert.equal(again.code, 10);
    assert.match(again.out, /failed before/);
    assert.deepEqual(log("systemctl.log"), []);
  });

  it("leftovers of a killed run are cleaned before the next build", () => {
    mkdirSync(join(deployRoot, "build.stale1"));
    clearLogs();
    const target = commit("apps/server/api/u.ts", "feat: after a kill");
    const r = release([]);
    assert.equal(r.code, 0, r.out);
    assert.equal(current(), target);
    assert.deepEqual(readdirSync(deployRoot).filter((d) => d.startsWith("build.")), []);
  });

  it("refuses a target outside main", () => {
    sh("git checkout -q -b side && echo x > side.txt && git add -A && git commit -qm side && git push -q origin side", work);
    const side = sh("git rev-parse HEAD", work);
    sh("git checkout -q main", work);
    sh("git fetch -q origin side", join(deployRoot, "repo"));
    const r = release([side]);
    assert.equal(r.code, 10);
    assert.match(r.out, /is not in main/);
  });

  it("a first deployment that is not healthy leaves no `current` behind", () => {
    deployRoot = join(root, "opt-bad-bootstrap");
    mkdirSync(deployRoot);
    sh(`git clone -q "${join(root, "origin.git")}" repo`, deployRoot);
    const head = sh("git rev-parse HEAD", work);
    const r = release(["bootstrap", head], { FAKE_BAD_REVISION: head });
    assert.equal(r.code, 1);
    assert.match(r.out, /no previous release to go back to, current removed/);
    assert.equal(existsSync(join(deployRoot, "current")), false);
    const timer = release([]);
    assert.equal(timer.code, 2);
    assert.match(timer.out, /no release is deployed/);
  });
});
