# Web

Mechanism and reasoning: `docs/architecture/task-surface-web.md`.

## Rules

- A fact about a thread lives in the session store (`lib/session-store.ts`,
  one record per session id, read through `useSessionStore` and the
  selectors); a component or map that copies it is a bug.
- A UI action requests only what it needs; a change elsewhere arrives on
  the live channel (`session_state` for threads, `node_changed` for nodes
  and files -- every server write publishes into `infra/change-feed.ts`,
  a new write site that bypasses `writeAudit` publishes on its own);
  shared data is one resource per window (`lib/resources.ts`); a mutation
  writes its answer into state (`NodeChange`); polls are 60 s fallbacks
  for what is on screen and pause after a `429`. A change to a surface's
  traffic comes with a policy test (`lib/poll-policy.ts`,
  `lib/session-refresh-policy.ts`). Contract:
  `docs/superpowers/specs/2026-11-05-client-traffic-contract.md`.
- One `SessionsClient` for the app's lifetime, created lazily in `useState`;
  `SessionChat` is lazy-loaded. Compare the main chunk size when adding
  dependencies to it.
- Colours are defined once in Portuni's palette; shadcn tokens bridge to it in
  `index.css`, `@custom-variant dark` targets `[data-theme="dark"]`. No `ai`
  package; local types mirror `CanonicalEvent`.
- Pure helpers live in `apps/web/src/lib/*.ts` and are tested from the
  server's `node:test` runner. Client-side access echoes are UX only; the
  server is the gate.
- No UI text in code: every string a user reads is a catalog key
  (English default, Czech per account); the gate fails on a JSX literal
  and on Czech diacritics outside comments and `locales/`. Rules for
  messages: `docs/superpowers/specs/2026-09-25-localization-design.md`.
- UI text comes from the shared catalog `apps/server/shared/i18n/`
  (`createI18n()`, one `i18next` copy in the root `node_modules`); the web
  boots its language before `createRoot`, the server reads only
  `getFixedT(locale, ns)`. Terms per `glossary.md`; `npm run i18n:check`
  is in the gate. Boot and namespaces: `task-surface-web.md`.
