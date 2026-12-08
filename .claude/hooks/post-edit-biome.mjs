#!/usr/bin/env node
// PostToolUse (Edit|Write|MultiEdit): Biome check --write on the edited file only.
// Remaining diagnostics go to stderr with exit 2, so Claude fixes them in the same turn.
// No-op when the repo has no local Biome, the file is outside the project, or Biome ignores it.
// Canonical copy: honzapav/sandcastle-harness templates/claude-hooks/. Keep repo copies identical.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const EXT = /\.(c|m)?(j|t)sx?$|\.json(c)?$|\.css$|\.graphql$/;

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const file = input.tool_input?.file_path;
if (!file || !EXT.test(file)) process.exit(0);
const abs = isAbsolute(file) ? file : join(root, file);
const rel = relative(root, abs);
if (rel.startsWith("..") || rel.startsWith("-") || !existsSync(abs)) process.exit(0);

const biome = join(root, "node_modules", ".bin", "biome");
if (!existsSync(biome)) process.exit(0);

const r = spawnSync(
  biome,
  ["check", "--write", "--no-errors-on-unmatched", "--files-ignore-unknown=true", "--colors=off", "--", rel],
  { cwd: root, encoding: "utf8", timeout: 30_000 },
);
if (r.status === 0 || r.error) process.exit(0);

const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-30).join("\n");
process.stderr.write(`Biome hlásí v ${rel} chyby, které nešly opravit automaticky:\n${out}\n`);
process.exit(2);
