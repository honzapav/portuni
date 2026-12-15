// Deploy check (docs/deploy.md): may the target SHA of main replace the
// deployed one on the server? deploy/release.sh bundles this file into the
// release as deploy/verify.mjs and runs the copy of the release that is
// deployed now, so a new version of the check applies from the next
// deployment.
//
//   node deploy/verify.mjs --deployed <sha> --target <sha> [--repo <owner>/<name>]
//   node deploy/verify.mjs --first --target <sha>          first deployment
//
// Stops when
//   1. the target SHA is not in main;
//   2. a commit on the main line (first parents) between the deployed and the
//      target SHA is not the merge_commit_sha of a PR merged into main (a
//      direct push to main), or that line does not reach the deployed SHA.
//      Commits off the main line are the branch commits of a PR merged with a
//      merge commit: they came in through that PR. Skipped with --first, which
//      has no deployed SHA to compare with;
//   3. the newest run of workflow `CI` for event `push` on the target SHA did
//      not conclude `success` (a green run on the head SHA of the PR is not
//      enough: the push run tests the commit that is actually deployed).
//
// The repository is public, so the GitHub API answers without a token
// (60 requests an hour per IP). GITHUB_TOKEN, a read-only token, raises the
// limit; it is never required.
//
// Prints one line per commit and per check, then `verify: ok|pending|stop`.
// Exit 0 = may deploy, 10 = waits (`verify: pending` = CI on the target is
// still running or not started yet; `verify: stop` = needs a human or a new
// commit), 2 = error (network, API, usage).

import { isMainModule } from "./main-module.js";

/** GitHub REST API: GET of a path below the API root, the parsed JSON body. */
export type GithubGet = (path: string) => Promise<unknown>;

type Verdict = "ok" | "pending" | "stop";

interface VerifyInput {
  /** owner/name of the repository */
  repo: string;
  /** Deployed SHA; null on the first deployment (check 2 is skipped). */
  deployed: string | null;
  target: string;
  get: GithubGet;
  /** Current time; the age of the target commit decides "pending" vs "stop" when no push run exists yet. */
  now?: Date;
}

interface VerifyResult {
  verdict: Verdict;
  lines: string[];
}

/** Workflow whose push run on main the deploy reads (.github/workflows/ci.yml). */
const WORKFLOW_NAME = "CI";
/** How long after the commit a missing push run of CI still counts as "not started yet". */
export const PUSH_RUN_GRACE_MS = 15 * 60 * 1000;
export const DEFAULT_REPO = "honzapav/portuni";
const PAGE = 100;

interface CompareCommit {
  sha: string;
  commit: { message: string; committer?: { date?: string } };
  parents: { sha: string }[];
}
interface Compare {
  status: string;
  total_commits: number;
  commits: CompareCommit[];
}
interface Pull {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string | null;
  base: { ref: string };
}
interface Run {
  id: number;
  name: string;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  created_at: string;
}
interface Commit {
  sha: string;
  commit: { committer?: { date?: string } };
}

const SHA = /^[0-9a-f]{40}$/;
const short = (sha: string) => sha.slice(0, 7);
const title = (c: CompareCommit) => (c.commit.message.split("\n")[0] ?? "").slice(0, 72);

/** Check 2: every commit on the main line of deployed..target is the merge commit of a PR into main. */
async function checkRange(
  input: VerifyInput & { deployed: string },
  lines: string[],
  stops: string[],
): Promise<void> {
  const { repo, deployed, target, get } = input;
  const commits: CompareCommit[] = [];
  let range: Compare | undefined;
  for (let page = 1; ; page++) {
    range = (await get(
      `/repos/${repo}/compare/${deployed}...${target}?per_page=${PAGE}&page=${page}`,
    )) as Compare;
    commits.push(...range.commits);
    if (range.commits.length < PAGE || commits.length >= range.total_commits) break;
  }
  if (range.status !== "ahead") {
    stops.push("deployed SHA is not an ancestor of the target");
    lines.push(
      `  STOP  the deployed SHA is not an ancestor of the target (compare: ${range.status}); main was rewritten or the deployed release is not from main`,
    );
  }
  lines.push(`  commits between deployed and target: ${commits.length}`);
  // The main line: first parents from the target down to the deployed SHA.
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const mainLine = new Set<string>();
  let at: string | undefined = target;
  while (at !== undefined && !mainLine.has(at)) {
    const c = bySha.get(at);
    if (!c) break;
    mainLine.add(at);
    at = c.parents[0]?.sha;
  }
  if (range.status === "ahead" && at !== deployed) {
    stops.push("deployed SHA is not on the main line of the target");
    lines.push("  STOP  the first parents of the target do not lead to the deployed SHA");
  }
  for (const c of commits) {
    if (!mainLine.has(c.sha)) {
      lines.push(`  ok    ${short(c.sha)} branch commit of a merged PR: ${title(c)}`);
      continue;
    }
    const pulls = (await get(`/repos/${repo}/commits/${c.sha}/pulls`)) as Pull[];
    const pr = pulls.find(
      (p) => p.merged_at !== null && p.base.ref === "main" && p.merge_commit_sha === c.sha,
    );
    if (pr) {
      lines.push(`  ok    ${short(c.sha)} PR #${pr.number} ${title(c)}`);
    } else {
      stops.push(`direct push ${short(c.sha)}`);
      lines.push(
        `  STOP  ${short(c.sha)} is not the merge commit of a PR merged into main (direct push): ${title(c)}`,
      );
    }
  }
}

/** Check 3: the newest push run of CI on the target concluded success. Returns true = pending. */
async function checkCi(
  input: VerifyInput,
  now: Date,
  lines: string[],
  stops: string[],
): Promise<boolean> {
  const { repo, target, get } = input;
  const runs = (
    (await get(
      `/repos/${repo}/actions/runs?head_sha=${target}&event=push&branch=main&per_page=${PAGE}`,
    )) as { workflow_runs: Run[] }
  ).workflow_runs
    .filter((r) => r.name === WORKFLOW_NAME && r.event === "push" && r.head_sha === target)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const run = runs[0];
  if (!run) {
    const commit = (await get(`/repos/${repo}/commits/${target}`)) as Commit;
    const date = commit.commit.committer?.date;
    const age = date ? now.getTime() - Date.parse(date) : Number.POSITIVE_INFINITY;
    if (age < PUSH_RUN_GRACE_MS) {
      lines.push(
        `  wait  no push run of ${WORKFLOW_NAME} on ${short(target)} yet (commit is ${Math.round(age / 60000)} min old)`,
      );
      return true;
    }
    stops.push("no push run of CI");
    lines.push(
      `  STOP  no run of workflow ${WORKFLOW_NAME} for event push on ${short(target)}; a green run on the head SHA of the PR is not enough`,
    );
    return false;
  }
  const where = `${WORKFLOW_NAME} run ${run.id} (push)`;
  if (run.status !== "completed") {
    lines.push(`  wait  ${where} is ${run.status}`);
    return true;
  }
  if (run.conclusion === "success") {
    lines.push(`  ok    ${where}: success`);
  } else {
    stops.push(`CI ${run.conclusion ?? "no conclusion"}`);
    lines.push(`  STOP  ${where}: ${run.conclusion ?? "no conclusion"}`);
  }
  return false;
}

/** Runs the checks; throws on an API error or a malformed SHA (exit 2). */
export async function verify(input: VerifyInput): Promise<VerifyResult> {
  const { repo, deployed, target, get } = input;
  const now = input.now ?? new Date();
  if (!SHA.test(target)) throw new Error("--target must be a full 40-character SHA");
  if (deployed !== null && !SHA.test(deployed)) {
    throw new Error("--deployed must be a full 40-character SHA");
  }
  const lines: string[] = [];
  const stops: string[] = [];
  lines.push(
    `verify: ${repo} deployed ${deployed ? short(deployed) : "none (first deployment)"} -> target ${short(target)}`,
  );

  // 1. The target is in main: main is identical to it or ahead of it.
  const inMain = (await get(`/repos/${repo}/compare/main...${target}`)) as Compare;
  if (inMain.status !== "identical" && inMain.status !== "behind") {
    // Nothing else to check: a commit outside main is never deployed.
    lines.push(
      `  STOP  target ${short(target)} is not in main (compare main...target: ${inMain.status})`,
      "verify: stop (target not in main)",
    );
    return { verdict: "stop", lines };
  }
  lines.push(`  ok    target ${short(target)} is in main`);

  // 2. Every commit of the range came through a PR.
  if (deployed !== null) {
    await checkRange({ ...input, deployed }, lines, stops);
  } else {
    lines.push("  skip  first deployment: no range of commits to check");
  }

  // 3. CI of the push to main on the target is green.
  const pending = await checkCi(input, now, lines, stops);

  const verdict: Verdict = stops.length > 0 ? "stop" : pending ? "pending" : "ok";
  lines.push(verdict === "stop" ? `verify: stop (${stops.join("; ")})` : `verify: ${verdict}`);
  return { verdict, lines };
}

export const EXIT = { ok: 0, pending: 10, stop: 10, error: 2 } as const;

/** GET against the GitHub REST API, with a read-only token when one is given. */
export function githubGet(
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  api = "https://api.github.com",
): GithubGet {
  return async (path) => {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "portuni-deploy-verify",
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(`${api}${path}`, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status} for GET ${path}`);
    }
    const body: unknown = await res.json();
    return body;
  };
}

const USAGE =
  "usage: verify (--deployed <sha> | --first) --target <sha> [--repo <owner>/<name>]";

export function parseArgs(argv: string[]): {
  deployed: string | null;
  target: string;
  repo: string | undefined;
} {
  const out: Record<string, string> = {};
  let first = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--first") {
      first = true;
      continue;
    }
    const v = argv[i + 1];
    if (!k?.startsWith("--") || v === undefined || v.startsWith("--")) throw new Error(USAGE);
    out[k.slice(2)] = v;
    i++;
  }
  const { deployed, target, repo } = out;
  if (!target || first === (deployed !== undefined)) throw new Error(USAGE);
  return { deployed: first ? null : (deployed ?? null), target, repo };
}

/** CLI: returns the exit code. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  print: (line: string) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  try {
    const args = parseArgs(argv);
    const token = env.GITHUB_TOKEN?.trim() || undefined;
    const repo = args.repo ?? env.VERIFY_REPO ?? DEFAULT_REPO;
    const result = await verify({
      repo,
      deployed: args.deployed,
      target: args.target,
      get: githubGet(token, fetchImpl),
    });
    for (const l of result.lines) print(l);
    return EXIT[result.verdict];
  } catch (err) {
    print(`verify: error ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.error;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2), process.env, (l) =>
    process.stdout.write(`${l}\n`),
  );
}
