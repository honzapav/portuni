# oxlint-anti-slop (vendored subset)

Two Oxlint JS-plugin rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop)
by Dillon Mulroy, MIT licensed (see `LICENSE`), copied unchanged at commit
`63dbb09f73438e550a6991dc6d778f979ffbf183`:

- `anti-slop/no-chained-type-assertions` – no `x as unknown as T` and similar chains.
- `anti-slop/no-widen-then-assert` – no widening a known value to `unknown`/`object`/`Record<string, unknown>` and asserting it back.

`.oxlintrc.json` loads the plugin through `jsPlugins`. Rule tests: `npm run test:lint-rules`.
