## Gate

`scripts/agent-gate.sh`: server qa, web typecheck + build, `cargo test` + `cargo clippy -D warnings`, docs site build (the same checks `ci.yml` runs). Run it as one foreground Bash call with `timeout: 1800000`; never split it, never background it. The first `cargo` run in a fresh worktree takes about 10 minutes; later runs are incremental. `CARGO_BUILD_JOBS` is set in the container; leave it.

## Sync conflicts

Lockfiles are regenerated, never hand-edited: `npm install --package-lock-only` for `package-lock.json`, `cargo update -p <crate>` for the crates in conflict in `Cargo.lock`.

## Tests

- Server: `test/*.test.ts`, node test runner (`npm run qa`).
- Desktop: Rust unit tests in `apps/desktop`.
- Web: typecheck + build, and the Playwright suite in `apps/web/e2e/` (`npm run test:web`: Chromium against Vite and a throwaway personal-workspace backend). A fix of a web bug adds a Playwright test that reproduces it and fails without the fix. Tests wait for a state in the DOM, never for a fixed time.

## Workspaces

A team workspace (central server + sync agent) is the primary runtime; a personal workspace is the same server in a box for one person. Read `docs/architecture/data-modes.md` before a server, route, MCP tool or session-runtime change and go through its "Workspace checklist"; a route the desktop reaches on the device in a team workspace is added to `apps/server/shared/device-local-routes.json` together with `is_device_local_path` and `agent-router.ts`. The issue's "Workspace: osobní / týmový" section says what must work where; when it is missing, ask in a comment and treat both kinds of workspace as required.

## Documentation

`docs/` and the public docs site `sites/docs/` for any behaviour, tool or API change. release-please never touches `sites/docs/`, so a change shipped without a docs edit leaves the published site wrong.

## Repo rules

- Paths listed in `.github/CODEOWNERS` are sensitive (CI, deploy, release, versions, auth, Tauri capabilities, schema and migrations). A change there is allowed only when the issue asks for it, and the PR body names each sensitive file under what it needs from the reviewer.
- Never edit release-please files (`release-please-config.json`, `.release-please-manifest.json`, `CHANGELOG.md`) or the version in `package.json`, `apps/web/package.json`, `apps/desktop/tauri.conf.json`, `apps/desktop/Cargo.toml`.
- No secret in webview code, ever; the webview reaches the Rust host only through Tauri commands.
- UI strings come from the catalog (`apps/server/shared/i18n/locales/`, English default, Czech in `cs`); no UI text in code.
- macOS-only verification (signed `.app` builds, updater, Keychain, real Drive, desktop end-to-end) is not yours: implement what the container can verify, close the issue with the PR as usual, and open a follow-up issue labelled `human-only` with the verification steps; the PR body links it. An issue is left open only for a numbered item you did not implement, never for verification alone.
- Batch PR title: Conventional Commit covering the batch, e.g. `feat(web): create the local mirror from the node detail`; `pr-title.yml` rejects anything else.
