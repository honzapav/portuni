// deploy/verify.ts: may a commit of main replace the deployed one? Each case
// is a map "GET <path>" -> response body shaped like the GitHub REST API
// (compare, commits/{sha}/pulls, actions/runs, commits/{sha}); a request the
// case does not list fails the test, so the requests themselves are part of
// the contract.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { isMainModule } from "../deploy/main-module.js";
import {
  DEFAULT_REPO,
  EXIT,
  type GithubGet,
  githubGet,
  main,
  PUSH_RUN_GRACE_MS,
  parseArgs,
  verify,
} from "../deploy/verify.js";

const REPO = DEFAULT_REPO;
const A = "a".repeat(39) + "1"; // deployed
const B = "b".repeat(39) + "2"; // merged through PR #10
const C = "c".repeat(39) + "3"; // target, merged through PR #11
const MERGED_AT = "2026-12-01T10:00:00Z";
const LATER = new Date(Date.parse(MERGED_AT) + 24 * 3600 * 1000);

type Fixture = Record<string, unknown>;

function getter(fx: Fixture, seen: string[] = []): GithubGet {
  return async (path) => {
    seen.push(path);
    const key = `GET ${path}`;
    if (!(key in fx)) throw new Error(`unrecorded request ${key}`);
    return structuredClone(fx[key]);
  };
}

const commit = (sha: string, message: string, parents: string[] = []) => ({
  sha,
  commit: { message, committer: { date: MERGED_AT } },
  parents: parents.map((p) => ({ sha: p })),
});
const pull = (n: number, sha: string, base = "main") => ({
  number: n,
  merged_at: MERGED_AT,
  merge_commit_sha: sha,
  base: { ref: base },
});
const run = (over: Record<string, unknown> = {}) => ({
  id: 900,
  name: "CI",
  event: "push",
  status: "completed",
  conclusion: "success",
  head_sha: C,
  created_at: "2026-12-01T10:01:00Z",
  ...over,
});

const IN_MAIN = `GET /repos/${REPO}/compare/main...${C}`;
const RANGE = `GET /repos/${REPO}/compare/${A}...${C}?per_page=100&page=1`;
const PULLS_B = `GET /repos/${REPO}/commits/${B}/pulls`;
const PULLS_C = `GET /repos/${REPO}/commits/${C}/pulls`;
const RUNS = `GET /repos/${REPO}/actions/runs?head_sha=${C}&event=push&branch=main&per_page=100`;
const COMMIT_C = `GET /repos/${REPO}/commits/${C}`;

function okFixture(): Fixture {
  return {
    [IN_MAIN]: { status: "identical", total_commits: 0, commits: [] },
    [RANGE]: {
      status: "ahead",
      total_commits: 2,
      commits: [commit(B, "fix: one (#10)", [A]), commit(C, "feat: two (#11)\n\nbody", [B])],
    },
    [PULLS_B]: [pull(10, B)],
    [PULLS_C]: [pull(11, C)],
    [RUNS]: { workflow_runs: [run()] },
  };
}

async function check(fx: Fixture, over: { deployed?: string | null; now?: Date } = {}) {
  return verify({
    repo: REPO,
    deployed: over.deployed === undefined ? A : over.deployed,
    target: C,
    get: getter(fx),
    now: over.now ?? LATER,
  });
}

describe("verify", () => {
  it("passes PR merge commits with a green push run of CI", async () => {
    const r = await check(okFixture());
    assert.equal(r.verdict, "ok");
    assert.ok(r.lines.includes("  ok    bbbbbbb PR #10 fix: one (#10)"));
    assert.ok(r.lines.includes("  ok    ccccccc PR #11 feat: two (#11)"));
    assert.ok(r.lines.includes("  ok    CI run 900 (push): success"));
    assert.equal(r.lines.at(-1), "verify: ok");
  });

  it("accepts a target behind main (main moved on since)", async () => {
    const fx = okFixture();
    fx[IN_MAIN] = { status: "behind", total_commits: 0, commits: [] };
    assert.equal((await check(fx)).verdict, "ok");
  });

  it("stops on a target outside main without asking anything else", async () => {
    const seen: string[] = [];
    const r = await verify({
      repo: REPO,
      deployed: A,
      target: C,
      get: getter({ [IN_MAIN]: { status: "diverged", total_commits: 1, commits: [] } }, seen),
      now: LATER,
    });
    assert.equal(r.verdict, "stop");
    assert.equal(r.lines.at(-1), "verify: stop (target not in main)");
    assert.deepEqual(seen, [IN_MAIN.slice(4)]);
  });

  // Each row: what is wrong with the PR of commit B -> it counts as a direct push.
  const directPushRows: Array<[string, unknown[]]> = [
    ["no PR at all", []],
    ["PR not merged", [{ ...pull(10, B), merged_at: null }]],
    ["PR merged into another branch", [pull(10, B, "release")]],
    ["B is only a commit of the PR, not its merge commit", [pull(10, "d".repeat(40))]],
  ];
  for (const [name, pulls] of directPushRows) {
    it(`stops on a direct push: ${name}`, async () => {
      const fx = okFixture();
      fx[PULLS_B] = pulls;
      const r = await check(fx);
      assert.equal(r.verdict, "stop");
      assert.ok(
        r.lines.includes(
          "  STOP  bbbbbbb is not the merge commit of a PR merged into main (direct push): fix: one (#10)",
        ),
      );
      assert.equal(r.lines.at(-1), "verify: stop (direct push bbbbbbb)");
    });
  }

  // A PR merged with a merge commit: main has the merge commit, its branch
  // commits hang off the second parent.
  const D = "d".repeat(39) + "4";
  const E = "e".repeat(39) + "5";
  function mergeFixture(commits: unknown[]): Fixture {
    const fx = okFixture();
    delete fx[PULLS_B];
    fx[RANGE] = { status: "ahead", total_commits: commits.length, commits };
    return fx;
  }

  it("accepts the branch commits of a PR merged with a merge commit", async () => {
    const r = await check(
      mergeFixture([
        commit(D, "ci: first", [A]),
        commit(E, "ci: second", [D]),
        commit(C, "Merge pull request #11 from x/y", [A, E]),
      ]),
    );
    assert.equal(r.verdict, "ok", r.lines.join("\n"));
    assert.ok(r.lines.includes("  ok    ddddddd branch commit of a merged PR: ci: first"));
    assert.ok(r.lines.includes("  ok    ccccccc PR #11 Merge pull request #11 from x/y"));
  });

  it("stops on a direct push below a PR merged with a merge commit", async () => {
    const fx = mergeFixture([
      commit(B, "fix: pushed", [A]),
      commit(D, "ci: first", [B]),
      commit(C, "Merge pull request #11 from x/y", [B, D]),
    ]);
    fx[PULLS_B] = [];
    const r = await check(fx);
    assert.equal(r.lines.at(-1), "verify: stop (direct push bbbbbbb)");
  });

  it("stops on a merge commit pushed to main by hand", async () => {
    const fx = mergeFixture([commit(D, "ci: first", [A]), commit(C, "Merge branch x", [A, D])]);
    fx[PULLS_C] = [];
    const r = await check(fx);
    assert.equal(r.lines.at(-1), "verify: stop (direct push ccccccc)");
  });

  it("stops when the main line of the target does not reach the deployed SHA", async () => {
    // The deployed commit is on the second parent: main was replaced by a branch.
    const root = "f".repeat(40);
    const fx = mergeFixture([commit(D, "ci: first", [root]), commit(C, "Merge main into x", [D, A])]);
    fx[`GET /repos/${REPO}/commits/${D}/pulls`] = [pull(12, D)];
    const r = await check(fx);
    assert.equal(r.lines.at(-1), "verify: stop (deployed SHA is not on the main line of the target)");
  });

  it("stops when the deployed SHA is not an ancestor of the target", async () => {
    const fx = okFixture();
    (fx[RANGE] as { status: string }).status = "diverged";
    const r = await check(fx);
    assert.equal(r.verdict, "stop");
    assert.match(r.lines.at(-1) ?? "", /deployed SHA is not an ancestor/);
  });

  it("reads every page of a long range", async () => {
    const fx = okFixture();
    const shas = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(40, "e"));
    shas[100] = C;
    fx[RANGE] = {
      status: "ahead",
      total_commits: 101,
      commits: shas.slice(0, 100).map((s, i) => commit(s, "chore: x", [shas[i - 1] ?? A])),
    };
    fx[`GET /repos/${REPO}/compare/${A}...${C}?per_page=100&page=2`] = {
      status: "ahead",
      total_commits: 101,
      commits: [commit(C, "feat: two (#11)", [shas[99] ?? ""])],
    };
    shas.slice(0, 100).forEach((s, i) => {
      fx[`GET /repos/${REPO}/commits/${s}/pulls`] = [pull(100 + i, s)];
    });
    const r = await check(fx);
    assert.equal(r.verdict, "ok");
    assert.ok(r.lines.includes("  commits between deployed and target: 101"));
  });

  // Each row: the push runs of CI on the target -> verdict and the CI line.
  const ciRows: Array<[string, unknown[], "ok" | "pending" | "stop", string]> = [
    ["red run", [run({ conclusion: "failure" })], "stop", "  STOP  CI run 900 (push): failure"],
    ["cancelled run", [run({ conclusion: "cancelled" })], "stop", "  STOP  CI run 900 (push): cancelled"],
    ["running", [run({ status: "in_progress", conclusion: null })], "pending", "  wait  CI run 900 (push) is in_progress"],
    ["queued", [run({ status: "queued", conclusion: null })], "pending", "  wait  CI run 900 (push) is queued"],
    [
      "the newest run decides (a rerun went red)",
      [run(), run({ id: 901, conclusion: "failure", created_at: "2026-12-01T11:00:00Z" })],
      "stop",
      "  STOP  CI run 901 (push): failure",
    ],
    [
      "the newest run decides (a rerun went green)",
      [run({ conclusion: "failure" }), run({ id: 901, created_at: "2026-12-01T11:00:00Z" })],
      "ok",
      "  ok    CI run 901 (push): success",
    ],
    [
      "another workflow's green run does not count",
      [run({ name: "Release" }), run({ id: 901, conclusion: "failure" })],
      "stop",
      "  STOP  CI run 901 (push): failure",
    ],
  ];
  for (const [name, runs, verdict, line] of ciRows) {
    it(`CI on the target: ${name}`, async () => {
      const fx = okFixture();
      fx[RUNS] = { workflow_runs: runs };
      const r = await check(fx);
      assert.equal(r.verdict, verdict);
      assert.ok(r.lines.includes(line), r.lines.join("\n"));
    });
  }

  it("does not accept a green run on the head SHA of the PR", async () => {
    const fx = okFixture();
    fx[RUNS] = { workflow_runs: [run({ event: "pull_request" }), run({ head_sha: B })] };
    fx[COMMIT_C] = commit(C, "feat: two (#11)");
    const r = await check(fx);
    assert.equal(r.verdict, "stop");
    assert.ok(r.lines.some((l) => l.startsWith("  STOP  no run of workflow CI for event push")));
  });

  it("waits while the push run has not started shortly after the merge", async () => {
    const fx = okFixture();
    fx[RUNS] = { workflow_runs: [] };
    fx[COMMIT_C] = commit(C, "feat: two (#11)");
    const r = await check(fx, { now: new Date(Date.parse(MERGED_AT) + PUSH_RUN_GRACE_MS - 60_000) });
    assert.equal(r.verdict, "pending");
    assert.equal(r.lines.at(-1), "verify: pending");
  });

  it("a stop wins over a pending CI", async () => {
    const fx = okFixture();
    fx[PULLS_B] = [];
    fx[RUNS] = { workflow_runs: [run({ status: "in_progress", conclusion: null })] };
    assert.equal((await check(fx)).verdict, "stop");
  });

  it("first deployment: no range, only main and CI", async () => {
    const fx = okFixture();
    delete fx[RANGE];
    delete fx[PULLS_B];
    delete fx[PULLS_C];
    const r = await check(fx, { deployed: null });
    assert.equal(r.verdict, "ok");
    assert.ok(r.lines.includes("  skip  first deployment: no range of commits to check"));
  });

  it("needs full SHAs", async () => {
    await assert.rejects(
      verify({ repo: REPO, deployed: A, target: "ccccccc", get: getter({}) }),
      /full 40-character SHA/,
    );
    await assert.rejects(
      verify({ repo: REPO, deployed: "aaaaaaa", target: C, get: getter({}) }),
      /full 40-character SHA/,
    );
  });
});

describe("parseArgs", () => {
  it("reads deployed and target, or first and target", () => {
    assert.deepEqual(parseArgs(["--deployed", A, "--target", C]), {
      deployed: A,
      target: C,
      repo: undefined,
    });
    assert.deepEqual(parseArgs(["--first", "--target", C, "--repo", "o/r"]), {
      deployed: null,
      target: C,
      repo: "o/r",
    });
  });

  const bad: string[][] = [
    [],
    ["--target", C],
    ["--deployed", A],
    ["--first", "--deployed", A, "--target", C],
    ["--deployed", "--target", C],
    ["deployed", A, "--target", C],
  ];
  for (const argv of bad) {
    it(`refuses ${JSON.stringify(argv)}`, () => {
      assert.throws(() => parseArgs(argv), /usage: verify/);
    });
  }
});

describe("main and githubGet", () => {
  const noop = (_line: string): void => undefined;
  function fakeFetch(fx: Fixture, auth: Array<string | null>): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      auth.push(headers.authorization ?? null);
      const path = String(url).replace("https://api.github.com", "");
      const key = `GET ${path}`;
      if (!(key in fx)) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(fx[key]), { status: 200 });
    });
  }

  it("works without a token (public repository) and exits 0", async () => {
    const auth: Array<string | null> = [];
    const out: string[] = [];
    const code = await main(
      ["--deployed", A, "--target", C],
      {},
      (l) => out.push(l),
      fakeFetch(okFixture(), auth),
    );
    assert.equal(code, EXIT.ok);
    assert.equal(out.at(-1), "verify: ok");
    assert.ok(auth.length > 0 && auth.every((a) => a === null));
  });

  it("sends a read-only token when one is set", async () => {
    const auth: Array<string | null> = [];
    await main(["--deployed", A, "--target", C], { GITHUB_TOKEN: "t0k" }, noop, fakeFetch(okFixture(), auth));
    assert.ok(auth.every((a) => a === "Bearer t0k"));
  });

  it("exits 2 on an API error and 10 on a stop", async () => {
    const out: string[] = [];
    const fx = okFixture();
    delete fx[RUNS];
    assert.equal(await main(["--deployed", A, "--target", C], {}, (l) => out.push(l), fakeFetch(fx, [])), EXIT.error);
    assert.match(out.at(-1) ?? "", /^verify: error GitHub API 404 for GET \/repos\/.+\/actions\/runs/);
    const stop = okFixture();
    stop[PULLS_B] = [];
    assert.equal(await main(["--deployed", A, "--target", C], {}, noop, fakeFetch(stop, [])), 10);
  });

  it("githubGet throws on a non-2xx answer", async () => {
    const get = githubGet(undefined, fakeFetch({}, []));
    await assert.rejects(get("/repos/x/y"), /GitHub API 404 for GET \/repos\/x\/y/);
  });
});

// release.sh runs the bundle as current/deploy/verify.mjs, `current` being a
// symlink to releases/<sha>. Node resolves the symlink for import.meta.url,
// so an entry check against argv[1] as written skipped main() and exited 0:
// every deployment would have passed unchecked.
describe("the bundled verify through a symlink", () => {
  it("runs its checks (bundle built like release.sh builds it)", () => {
    const dir = mkdtempSync(join(tmpdir(), "portuni-verify-bundle-"));
    try {
      const rel = join(dir, "releases", "abc");
      mkdirSync(join(rel, "deploy"), { recursive: true });
      buildSync({
        entryPoints: [new URL("../deploy/verify.ts", import.meta.url).pathname],
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        outfile: join(rel, "deploy", "verify.mjs"),
        logLevel: "silent",
      });
      symlinkSync(rel, join(dir, "current"));
      const r = spawnSync(
        process.execPath,
        [join(dir, "current", "deploy", "verify.mjs"), "--first", "--target", "abc"],
        { encoding: "utf8" },
      );
      assert.equal(r.stdout.trim(), "verify: error --target must be a full 40-character SHA");
      assert.equal(r.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isMainModule compares real paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "portuni-main-module-"));
    try {
      mkdirSync(join(dir, "real"));
      const file = join(dir, "real", "x.mjs");
      writeFileSync(file, "");
      symlinkSync(join(dir, "real"), join(dir, "link"));
      const url = pathToFileURL(file).href;
      assert.equal(isMainModule(url, join(dir, "link", "x.mjs")), true);
      assert.equal(isMainModule(url, file), true);
      assert.equal(isMainModule(url, join(dir, "real", "other.mjs")), false);
      assert.equal(isMainModule(url, undefined), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
