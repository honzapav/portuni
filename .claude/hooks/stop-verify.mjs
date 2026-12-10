#!/usr/bin/env node
// Stop hook: before the turn ends, run the repo's quick check when the working tree has changes.
// The command comes from the committed .claude/hooks/verify.json ({"command": "..."}) or the
// committed package.json script "verify:quick". Failure -> last 30 lines to stderr, exit 2, so Claude keeps fixing.
// Skips when stop_hook_active is set (second stop in a row), when CLAUDE_STOP_VERIFY=off
// (loops whose prompt already runs the gate set it in sandboxEnv), and when nothing changed.
// Canonical copy: honzapav/sandcastle-harness templates/claude-hooks/. Keep repo copies identical.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {}
if (input.stop_hook_active || process.env.CLAUDE_STOP_VERIFY === "off") process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
  cwd: root,
  encoding: "utf8",
});
if (status.status !== 0 || status.stdout.trim() === "") process.exit(0);

// The command line is read from the committed version (HEAD), so an uncommitted edit cannot
// change what runs. The check itself still runs the repo's tests and tools outside Claude's
// permission layer and sandbox, with the same trust as the gate in CI or a loop.
const committed = (path) => {
  const r = spawnSync("git", ["show", `HEAD:${path}`], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout : undefined;
};
let command;
try {
  command = JSON.parse(committed(".claude/hooks/verify.json") ?? "{}").command;
} catch {}
if (!command) {
  // Run the committed script body itself: `npm run` would read the working-tree package.json.
  try {
    command = JSON.parse(committed("package.json") ?? "{}").scripts?.["verify:quick"];
  } catch {}
}
if (!command) process.exit(0);

const env = { ...process.env, PATH: `${join(root, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}` };
const r = spawnSync("/bin/sh", ["-c", command], { cwd: root, env, encoding: "utf8", timeout: 300_000 });
if (r.status === 0) process.exit(0);

const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-30).join("\n");
const why = r.error ? `nedoběhla (${r.error.message})` : `skončila kódem ${r.status}`;
process.stderr.write(`Rychlá kontrola \`${command}\` ${why}. Oprav to, než skončíš:\n${out}\n`);
process.exit(2);
