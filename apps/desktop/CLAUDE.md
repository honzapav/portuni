# Desktop shell

Mechanism and reasoning: `docs/architecture/desktop-shell.md`.

## Rules

- Windows are created at runtime (`ws:<id>`, `bootstrap`); every
  workspace-bound command resolves `ws_of(&window)`, never the active
  workspace. Every window is built with
  `.disable_drag_drop_handler()`: Tauri's handler blocks HTML drag and drop
  in the webview on macOS and Portuni handles no Finder drops. Every
  `config.json` mutation goes through `ConfigLock`
  (`with_config_mut`/`with_config_write_lock`) and emits `workspaces-changed`.
- Backend events are emitted per window with replay on window create.
  localStorage keys are `portuni:<ws_id>:<key>`; `theme` stays global.
- Quitting closes windows one at a time through the single close guard;
  `open_windows` is never rewritten mid-quit; sidecars die only on app exit;
  the single-instance plugin is registered first.
- The live channel's WebSocket is held in Rust (`sessions_ws.rs`), one per
  window, torn down on window destroy; the webview never holds a bearer.
- `PORTUNI_WEBVIEW_PROXY_SECRET` is always set by the packaged app and never
  written to disk or exported to a spawned agent; `guardAgentRestWrite`
  applies the same posture on every mutating agent-router route.
