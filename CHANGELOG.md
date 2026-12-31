# Changelog

## [0.34.1](https://github.com/honzapav/portuni/compare/v0.34.0...v0.34.1) (2026-12-31)


### Bug Fixes

* **deps:** bump ws to 8.23.4 to patch four DoS advisories ([#762](https://github.com/honzapav/portuni/issues/762)) ([bb34cb2](https://github.com/honzapav/portuni/commit/bb34cb29eb7ee983148abc18cc00fcbecc11f085))

## [0.34.0](https://github.com/honzapav/portuni/compare/v0.33.0...v0.34.0) (2026-12-23)


### Features

* **runner,web:** / menu of CLI commands and skills in the composer ([#729](https://github.com/honzapav/portuni/issues/729)) ([445870b](https://github.com/honzapav/portuni/commit/445870bcf595c1e20cac0389bc654aaa5486b08b))
* **runner,web:** context breakdown and plan limits behind the context ring ([#731](https://github.com/honzapav/portuni/issues/731)) ([a982735](https://github.com/honzapav/portuni/commit/a982735ff7ea51b6a22f198e24f7b1e77b423593))
* **runner,web:** the thread's MCP server panel -- state, reconnect, turn off, sign in ([#734](https://github.com/honzapav/portuni/issues/734)) ([8de84ba](https://github.com/honzapav/portuni/commit/8de84bae57f39b146552d022e42c28387503c5d5))
* **web,sync:** file row shows when it was last modified and who uploaded it ([#733](https://github.com/honzapav/portuni/issues/733)) ([313cb7b](https://github.com/honzapav/portuni/commit/313cb7b79ff32528e05b32de26b2e3a4af569dd1))


### Bug Fixes

* **db-import:** leave generated columns out of the import INSERT ([#724](https://github.com/honzapav/portuni/issues/724)) ([1dca8a2](https://github.com/honzapav/portuni/commit/1dca8a24ff43370a8a6b65412dc761733b7db024))
* **deps:** bump vite and semver in site lockfiles ([#700](https://github.com/honzapav/portuni/issues/700)) ([c2f0bcb](https://github.com/honzapav/portuni/commit/c2f0bcb33355babbd6b93cd2eb79764face68c3e))
* **deps:** bump vite to 8.4.2 (GHSA-p4f5-76q4-ffq7) ([#699](https://github.com/honzapav/portuni/issues/699)) ([d302af4](https://github.com/honzapav/portuni/commit/d302af42c4517026e04bbed1b8fd50dd29323051))
* **deps:** bump vite to 8.4.2 in apps/web and sites/docs (GHSA-p4f5-76q4-ffq7) ([d302af4](https://github.com/honzapav/portuni/commit/d302af42c4517026e04bbed1b8fd50dd29323051))
* **deps:** patch domutils and postcss-selector-parser advisories ([#751](https://github.com/honzapav/portuni/issues/751)) ([f1222b8](https://github.com/honzapav/portuni/commit/f1222b8c4993fe0ed6582ca10c52161634134884))
* **runner:** take an MCP switch back out of a profile created behind a symlink ([#746](https://github.com/honzapav/portuni/issues/746)) ([6156b9f](https://github.com/honzapav/portuni/commit/6156b9f5305840e5f308b4291dd26ba85ecd9292))
* **sandcastle:** obraz loopu na Debianu trixie (glibc 2.41) ([#744](https://github.com/honzapav/portuni/issues/744)) ([8bd7b75](https://github.com/honzapav/portuni/commit/8bd7b753efd47792b3db74fef2e102e6b42629c8))
* **sandcastle:** obraz loopu na Debianu trixie kvůli glibc pro opendal ([8bd7b75](https://github.com/honzapav/portuni/commit/8bd7b753efd47792b3db74fef2e102e6b42629c8))
* **server:** deploy check accepts PRs merged with a merge commit ([#696](https://github.com/honzapav/portuni/issues/696)) ([19f2522](https://github.com/honzapav/portuni/commit/19f25227a94f27380a31c9eaf5e920cd433b32d2))
* **sync:** large files download from central as a stream in a team workspace ([#722](https://github.com/honzapav/portuni/issues/722)) ([fd17e5c](https://github.com/honzapav/portuni/commit/fd17e5c2aad1cd56f015c540b032d7e01483a7cc))
* **web:** a file's relative time catches up when the window is shown again ([#739](https://github.com/honzapav/portuni/issues/739)) ([82d93ae](https://github.com/honzapav/portuni/commit/82d93ae3225043178323c902b899c574e796f88a))
* **web:** the chat activity's open state is the thread's and is remembered ([#720](https://github.com/honzapav/portuni/issues/720)) ([0d4fdb8](https://github.com/honzapav/portuni/commit/0d4fdb84c0ab97b2658a7e3df7ae62a62beb24bf))

## [0.33.0](https://github.com/honzapav/portuni/compare/v0.32.4...v0.33.0) (2026-12-11)


### Features

* **deploy:** deploy the server by pull from the droplet ([#675](https://github.com/honzapav/portuni/issues/675)) ([97b5d85](https://github.com/honzapav/portuni/commit/97b5d8524466da05d07e9cc10bff352a5754a51c))


### Bug Fixes

* **deps:** bump glob to 14.0.6 (GHSA-qxr8-q827-836c) ([#669](https://github.com/honzapav/portuni/issues/669)) ([e08caee](https://github.com/honzapav/portuni/commit/e08caee56b646a504db9cc1c54095035f5e3037d))
* **deps:** bump ws, terser, cookie and override minimatch in apps/web ([#671](https://github.com/honzapav/portuni/issues/671)) ([caca1aa](https://github.com/honzapav/portuni/commit/caca1aa44da6ab67abfe8db4fbf86bbb999e0d99))
* **deps:** override css-what to 8.1.0 in sites ([#690](https://github.com/honzapav/portuni/issues/690)) ([4286805](https://github.com/honzapav/portuni/commit/4286805b70d4072c41b6be4b72dd7bb149026712))

## [0.32.4](https://github.com/honzapav/portuni/compare/v0.32.3...v0.32.4) (2026-11-27)


### Bug Fixes

* **sync:** stream large file pushes to central and upload them to Drive in resumable chunks ([#665](https://github.com/honzapav/portuni/issues/665)) ([bf8dee8](https://github.com/honzapav/portuni/commit/bf8dee829fab4dcde3b7efdc67f9a1ea1f5970bc))

## [0.32.3](https://github.com/honzapav/portuni/compare/v0.32.2...v0.32.3) (2026-11-14)


### Bug Fixes

* **ci,runner,web:** run tests with --no-wasm-code-gc; claude detection survives an update and a runner-less draft finds its runner ([#648](https://github.com/honzapav/portuni/issues/648)) ([b68687a](https://github.com/honzapav/portuni/commit/b68687a998148bf979c71fea0821399bf8b63c23))

## [0.32.2](https://github.com/honzapav/portuni/compare/v0.32.1...v0.32.2) (2026-11-14)


### Bug Fixes

* **deps:** bump astro to 7.4.7 in sites ([#658](https://github.com/honzapav/portuni/issues/658)) ([f68fb02](https://github.com/honzapav/portuni/commit/f68fb029cd85bb339bc294ccdb08fee4cd436085))
* **mcp:** no confirmation dialog through a claude.ai connector ([#652](https://github.com/honzapav/portuni/issues/652)) ([8ef7013](https://github.com/honzapav/portuni/commit/8ef7013dfd6075e0584342d179be5baa5e85fa6b))

## [0.32.1](https://github.com/honzapav/portuni/compare/v0.32.0...v0.32.1) (2026-11-05)


### Bug Fixes

* **ci:** the release build runs on macos-15, macos-14 was retired ([#650](https://github.com/honzapav/portuni/issues/650)) ([5019604](https://github.com/honzapav/portuni/commit/50196044e5f1f44000a9bf7491be53d3aa15cfb8))

## [0.32.0](https://github.com/honzapav/portuni/compare/v0.31.0...v0.32.0) (2026-11-05)


### Features

* **web,server,desktop:** the client traffic contract — UI actions, shared data, mutations, batch routes and a change feed ([#649](https://github.com/honzapav/portuni/issues/649)) ([448b4ac](https://github.com/honzapav/portuni/commit/448b4ac978969026f7b5568ad5a9882cce617309))


### Bug Fixes

* **server:** teammates can delete, rename and create files ([#646](https://github.com/honzapav/portuni/issues/646)) ([1c47002](https://github.com/honzapav/portuni/commit/1c470023bd000460299db96917abbb644b91a461))

## [0.31.0](https://github.com/honzapav/portuni/compare/v0.30.2...v0.31.0) (2026-11-04)


### Features

* portuni_delete_files for batch delete and path_prefix in portuni_list_files ([#638](https://github.com/honzapav/portuni/issues/638)) ([be1cb0e](https://github.com/honzapav/portuni/commit/be1cb0e1e19707819ba1b001edd96762c695bc31))

## [0.30.2](https://github.com/honzapav/portuni/compare/v0.30.1...v0.30.2) (2026-11-04)


### Bug Fixes

* **mcp:** seed scope for sessions bound to a pre-created row ([#639](https://github.com/honzapav/portuni/issues/639)) ([9383415](https://github.com/honzapav/portuni/commit/93834153022424ba6f851c1dfa3a9e5bc2a6d4e7))

## [0.30.1](https://github.com/honzapav/portuni/compare/v0.30.0...v0.30.1) (2026-11-04)


### Bug Fixes

* **deps:** bump tauri-plugin-updater to 2.14.1 to drop vulnerable zip 4.6.1 ([8a072b4](https://github.com/honzapav/portuni/commit/8a072b4ef16dbe51eb527eb4ab85de1bc1a817d9))
* **deps:** bump tauri-plugin-updater to drop vulnerable zip 4.6.1 ([#631](https://github.com/honzapav/portuni/issues/631)) ([8a072b4](https://github.com/honzapav/portuni/commit/8a072b4ef16dbe51eb527eb4ab85de1bc1a817d9))
* **deps:** patch ip-address and http-cache-semantics lockfile advisories ([#623](https://github.com/honzapav/portuni/issues/623)) ([598397e](https://github.com/honzapav/portuni/commit/598397e13b4adbc609286724178c4403074b6112))
* **deps:** patch undici, qs, fast-uri, rustls and more for open security alerts ([598397e](https://github.com/honzapav/portuni/commit/598397e13b4adbc609286724178c4403074b6112))
* **web,agent,desktop:** startup reads survive a slow sidecar, the sync agent waits out central's rate limit and drops mirrors central does not know, one silent refresh per workspace ([#636](https://github.com/honzapav/portuni/issues/636)) ([4119532](https://github.com/honzapav/portuni/commit/4119532d4de8ee2fd819577ed81e79a0cb2b56d6))
* **web:** keep markdown table columns readable in preview ([#637](https://github.com/honzapav/portuni/issues/637)) ([eaa2aae](https://github.com/honzapav/portuni/commit/eaa2aae99a39e28c6697b7c6ab53990c03f36aea))

## [0.30.0](https://github.com/honzapav/portuni/compare/v0.29.0...v0.30.0) (2026-10-11)


### Features

* **runner,web,mcp:** composer defaults read managed settings and the organization's effort; the sync agent's call to central outlasts a scope dialog ([#611](https://github.com/honzapav/portuni/issues/611)) ([0425d33](https://github.com/honzapav/portuni/commit/0425d33833b9edfd5cd0efd38d7f46aa44a6a82f))


### Bug Fixes

* **desktop:** HTML preview loads relative stylesheets, fonts and images from the document's folder ([2d00ecd](https://github.com/honzapav/portuni/commit/2d00ecdd9a9f4a2885ff4426158e4a7f43fcc118))
* Esc stops the agent's turn when the focus is outside the composer ([#606](https://github.com/honzapav/portuni/issues/606)) ([6895376](https://github.com/honzapav/portuni/commit/689537682ab9970a89bd7f931a0da295a0c009c6))
* HTML preview loads relative stylesheets, fonts and images from the document's folder ([#613](https://github.com/honzapav/portuni/issues/613)) ([2d00ecd](https://github.com/honzapav/portuni/commit/2d00ecdd9a9f4a2885ff4426158e4a7f43fcc118))
* **web:** HTML preview loads relative stylesheets, fonts and images from the document's folder ([#614](https://github.com/honzapav/portuni/issues/614)) ([2d739f8](https://github.com/honzapav/portuni/commit/2d739f8e8577e9f19ba306466daa552f07cf7ab2))

## [0.29.0](https://github.com/honzapav/portuni/compare/v0.28.0...v0.29.0) (2026-10-10)


### Features

* **mcp:** portuni_update_event edits an event in place ([#607](https://github.com/honzapav/portuni/issues/607)) ([7cdb8e9](https://github.com/honzapav/portuni/commit/7cdb8e994c47093bc5de7c2bc5f6fd1b9db4f0b1))
* **runner,web:** the composer names the default model and effort before the first run ([#596](https://github.com/honzapav/portuni/issues/596)) ([7f2180f](https://github.com/honzapav/portuni/commit/7f2180ff2947e54fb96dd0ab4e884688413dbaba))


### Bug Fixes

* **deps:** patch rustls, katex and postcss-selector-parser advisories ([#605](https://github.com/honzapav/portuni/issues/605)) ([7c7d7f4](https://github.com/honzapav/portuni/commit/7c7d7f481014c06a35640fe1c5bcfe1c1636e27d))

## [0.28.0](https://github.com/honzapav/portuni/compare/v0.27.0...v0.28.0) (2026-10-06)


### Features

* **runner,web:** a subagent's tool calls show nested under the Task call ([#595](https://github.com/honzapav/portuni/issues/595)) ([883a07d](https://github.com/honzapav/portuni/commit/883a07d53111334166dad2916fb4c0152c15a128))
* **web:** input questions use the AI Elements question form ([#594](https://github.com/honzapav/portuni/issues/594)) ([#599](https://github.com/honzapav/portuni/issues/599)) ([561383c](https://github.com/honzapav/portuni/commit/561383cbb81a85646420004872761360de157546))


### Bug Fixes

* **web:** the activity group header collapses and expands a live group ([#593](https://github.com/honzapav/portuni/issues/593)) ([fab6d6f](https://github.com/honzapav/portuni/commit/fab6d6f6829240a52af5b099c7ce9530c38d756e))

## [0.27.0](https://github.com/honzapav/portuni/compare/v0.26.0...v0.27.0) (2026-10-05)


### Features

* **desktop,web,server:** on-device UI trail and end-to-end request id ([#591](https://github.com/honzapav/portuni/issues/591)) ([3443839](https://github.com/honzapav/portuni/commit/344383989905b6145500253077ec565575db3556))

## [0.26.0](https://github.com/honzapav/portuni/compare/v0.25.1...v0.26.0) (2026-10-05)


### Features

* **runner,web,server,desktop:** a stable device id; a personal workspace hides everything about syncing; the live channel never fails silently ([#580](https://github.com/honzapav/portuni/issues/580)) ([5c44324](https://github.com/honzapav/portuni/commit/5c443242695fe4edbc5f99380581ef6c1b043b50))
* **runner,web:** Pokračovat v nové session on a closed or archived thread ([#577](https://github.com/honzapav/portuni/issues/577)) ([2748232](https://github.com/honzapav/portuni/commit/27482321cd68717b4647b5ee91c12ad56c471758))


### Bug Fixes

* **desktop:** login shell PATH probe as interactive, so nvm's PATH hook applies ([#570](https://github.com/honzapav/portuni/issues/570)) ([13c2732](https://github.com/honzapav/portuni/commit/13c27325bdd69f078bbd8dd6238017269deb380d))
* **desktop:** resolve login shell PATH as interactive, so nvm's PATH hook applies ([13c2732](https://github.com/honzapav/portuni/commit/13c27325bdd69f078bbd8dd6238017269deb380d))
* **runner:** keep the full transcript and tell the user when a resume falls back to a handoff ([#571](https://github.com/honzapav/portuni/issues/571)) ([e6c5b81](https://github.com/honzapav/portuni/commit/e6c5b814a4a93128e15be8dfb1a4b5a2232fda9f))
* **web:** chat links open via the Tauri opener, not Streamdown's window.open ([#572](https://github.com/honzapav/portuni/issues/572)) ([75fc3da](https://github.com/honzapav/portuni/commit/75fc3da129bd399264c61aef480aa3e2f0f057ad))
* **web:** preserve Shift+Enter line breaks in chat prompt ([#568](https://github.com/honzapav/portuni/issues/568)) ([fe4a457](https://github.com/honzapav/portuni/commit/fe4a4573b277d36ad5357c370aeb2a4fecd6737e))
* **web:** style the chat confirmation panel like a proper card ([#569](https://github.com/honzapav/portuni/issues/569)) ([86aa6b7](https://github.com/honzapav/portuni/commit/86aa6b7f5991cecde94e4d70e7d82e14b1b3342c))

## [0.25.1](https://github.com/honzapav/portuni/compare/v0.25.0...v0.25.1) (2026-09-28)


### Bug Fixes

* **web:** Práce badge counts open tasks, not open nodes ([#526](https://github.com/honzapav/portuni/issues/526)) ([116b836](https://github.com/honzapav/portuni/commit/116b836019cb95ef666d060b09ca35da806a0a5a))

## [0.25.0](https://github.com/honzapav/portuni/compare/v0.24.0...v0.25.0) (2026-09-26)


### Features

* **server:** central migration – sessions without brief/handoff_inline, session_events dropped ([#520](https://github.com/honzapav/portuni/issues/520)) ([0d4390b](https://github.com/honzapav/portuni/commit/0d4390ba57fbd969189e1322d04a7ba05b50f212)), closes [#462](https://github.com/honzapav/portuni/issues/462)
* **web,server,runner,desktop:** localization – English default, Czech per account ([#545](https://github.com/honzapav/portuni/issues/545)) ([b754fc2](https://github.com/honzapav/portuni/commit/b754fc2df8a02b004afc23e1817f7871f88524c5))


### Bug Fixes

* **runner,server,web:** the chat never loses work – run lifecycle, questions, thread state, handoff on demand, closed threads reopen ([#523](https://github.com/honzapav/portuni/issues/523)) ([2cdc4c9](https://github.com/honzapav/portuni/commit/2cdc4c99452272715fc70d614f6048a0f0411656))
* **server,web:** localization review – runner refusal on every path, local event days, full lint ([#556](https://github.com/honzapav/portuni/issues/556)) ([9814f90](https://github.com/honzapav/portuni/commit/9814f9050d7c2dcadd5e31f8237ee4fa5ae1fad1))

## [0.24.0](https://github.com/honzapav/portuni/compare/v0.23.1...v0.24.0) (2026-09-24)


### Features

* **runner,server,web:** the chat never loses work – run lifecycle, questions, thread state, handoff on demand ([#510](https://github.com/honzapav/portuni/issues/510)) ([3581004](https://github.com/honzapav/portuni/commit/35810040c1b1e3597eff360d30729b59cbacc75c))


### Bug Fixes

* **runner:** no suspend mid-work – Esc stops the turn, idle skips a working agent ([#486](https://github.com/honzapav/portuni/issues/486)) ([6a1e352](https://github.com/honzapav/portuni/commit/6a1e352a0c430a97373b1c74a819acadd49d89a5))
* **web:** a runner thread stays in Práce once its agent connects to MCP ([#524](https://github.com/honzapav/portuni/issues/524)) ([2287348](https://github.com/honzapav/portuni/commit/22873485cdd8599903d1436a3fdec86180bb6db3))

## [0.23.1](https://github.com/honzapav/portuni/compare/v0.23.0...v0.23.1) (2026-09-23)


### Bug Fixes

* **server,web:** live channel sends snapshots and replays in batches, not one frame per item ([#481](https://github.com/honzapav/portuni/issues/481)) ([80663c5](https://github.com/honzapav/portuni/commit/80663c5f70f22edf7b29590277b2eca6fc4fe18a))

## [0.23.0](https://github.com/honzapav/portuni/compare/v0.22.0...v0.23.0) (2026-09-23)


### Features

* **runner,server,web:** the central server holds the session record, the device holds the content; Předat and Navázat na handoff ([#478](https://github.com/honzapav/portuni/issues/478)) ([5d0ba84](https://github.com/honzapav/portuni/commit/5d0ba8405ffb78c42ea89ebc168bc1e2c3fe5988))
* **web,desktop:** files organize – drag and drop, folders, plan apply ([#450](https://github.com/honzapav/portuni/issues/450)) ([d6857af](https://github.com/honzapav/portuni/commit/d6857afe7a6762a8cd3cf3beca281891b92dd1e2))


### Bug Fixes

* **runner,web:** MCP confirmation dialogs reach the chat, and Ne refuses ([#473](https://github.com/honzapav/portuni/issues/473)) ([fae7513](https://github.com/honzapav/portuni/commit/fae7513aa9795805537ed0b8bb69f0f027038226))
* **web,runner:** chat surface quirks and a resume that keeps the conversation ([#469](https://github.com/honzapav/portuni/issues/469)) ([dc97d14](https://github.com/honzapav/portuni/commit/dc97d1407b17d76be54f2a360783c45359c125c5))
* **web,runner:** draft picker sticks, default CLAUDE_CONFIG_DIR logs in, turn end clears the working row ([#453](https://github.com/honzapav/portuni/issues/453)) ([d078f36](https://github.com/honzapav/portuni/commit/d078f364a4859b488ef22e5e628925a0cc6988e5))
* **web:** a run waiting for its first message is idle, not "Přemýšlím…" ([cc5fcee](https://github.com/honzapav/portuni/commit/cc5fceed35f44e03585ce2d56ccd0384909ad1fb))
* **web:** a run waiting for its first message is idle, not Přemýšlím ([#454](https://github.com/honzapav/portuni/issues/454)) ([cc5fcee](https://github.com/honzapav/portuni/commit/cc5fceed35f44e03585ce2d56ccd0384909ad1fb))
* **web:** no focus outline on the command palette input ([#441](https://github.com/honzapav/portuni/issues/441)) ([0cb5948](https://github.com/honzapav/portuni/commit/0cb59486c368ec0e6ec1f9fcb70a9c0907962a26))

## [0.22.0](https://github.com/honzapav/portuni/compare/v0.21.0...v0.22.0) (2026-09-21)


### Features

* **web,server,desktop:** session actions reach the live channel; icon actions in Relace and the chat header; suspend ends dangling runs ([#439](https://github.com/honzapav/portuni/issues/439)) ([0468c7a](https://github.com/honzapav/portuni/commit/0468c7a1cf933449d303e93529933d8907d3d476))

## [0.21.0](https://github.com/honzapav/portuni/compare/v0.20.0...v0.21.0) (2026-09-21)


### Features

* **web:** task surface v2 – thread column, activity rows, context ring, runner picker, Přehled, DM Sans ([#437](https://github.com/honzapav/portuni/issues/437)) ([d72b492](https://github.com/honzapav/portuni/commit/d72b492e668a3ec94afefc2f4dc1ae153ca351f9))


### Bug Fixes

* **sync:** find a Drive file whose name is the other Unicode form of its path ([#436](https://github.com/honzapav/portuni/issues/436)) ([3f3d339](https://github.com/honzapav/portuni/commit/3f3d339dca8ccf2bd67e563c0949d770cb8083e0))

## [0.20.0](https://github.com/honzapav/portuni/compare/v0.19.0...v0.20.0) (2026-09-21)


### Features

* **runner,web,desktop,server,docs:** the host that ran a session; model change reaching a live run in a team workspace; the sync agent's suspend fallback; open threads stay mounted in Práce; team and personal workspace in the UI and the device-local identifiers ([#431](https://github.com/honzapav/portuni/issues/431)) ([4a76d8c](https://github.com/honzapav/portuni/commit/4a76d8c31d864bc554a99edcd24fe5ddc0018ef5))


### Bug Fixes

* **mcp:** remove the legacy per-mirror .vibe/config.toml the retired writer left behind ([#423](https://github.com/honzapav/portuni/issues/423)) ([1005398](https://github.com/honzapav/portuni/commit/100539846509ceb427e709ace42f1b2c3ed93f2b))
* **web:** "Nový úkol" opens the fresh thread, not the one already shown ([#433](https://github.com/honzapav/portuni/issues/433)) ([16f7d7c](https://github.com/honzapav/portuni/commit/16f7d7c3fac21bf79dbc33a2e89015909694f7b5))
* **web:** move remote-watch indicator from sidebar to status footer ([5614347](https://github.com/honzapav/portuni/commit/56143476d41a55d76ca0a4d6e06276a62427b590))
* **web:** move remote-watch indicator to status footer ([#432](https://github.com/honzapav/portuni/issues/432)) ([5614347](https://github.com/honzapav/portuni/commit/56143476d41a55d76ca0a4d6e06276a62427b590))

## [0.19.0](https://github.com/honzapav/portuni/compare/v0.18.1...v0.19.0) (2026-09-21)


### Features

* **sync,web,docs:** Drive change-feed correlation by file id, persistent folder cache, watcher backoff, residual pull accounting ([#421](https://github.com/honzapav/portuni/issues/421)) ([518acb4](https://github.com/honzapav/portuni/commit/518acb478ae00a64927555209bd20ec62ec7c0a1))
* **sync,web,runner,mcp:** Drive change feed and the remote watcher on central; Práce sidebar threads and highlight; org default instance, provider limits, post-redesign layout, connector store fail-fast ([#415](https://github.com/honzapav/portuni/issues/415)) ([da65d6c](https://github.com/honzapav/portuni/commit/da65d6cf222fa5ebb1f083c2a4953a47fecb8efe))


### Bug Fixes

* **runner:** reap orphaned runs in central mode too ([#398](https://github.com/honzapav/portuni/issues/398)) ([355f5a3](https://github.com/honzapav/portuni/commit/355f5a3eac97680d1c5eb297e55377a2a7c92893))

## [0.18.1](https://github.com/honzapav/portuni/compare/v0.18.0...v0.18.1) (2026-09-17)


### Bug Fixes

* **runner,server:** create draft threads in central mode too ([#395](https://github.com/honzapav/portuni/issues/395)) ([9746754](https://github.com/honzapav/portuni/commit/97467548beb21738e8621ab6ad8b917f90c307e9))

## [0.18.0](https://github.com/honzapav/portuni/compare/v0.17.0...v0.18.0) (2026-09-16)


### Features

* **web,runner,server:** the task canvas, thread lifecycle, model and effort ([#389](https://github.com/honzapav/portuni/issues/389)) ([97b9da1](https://github.com/honzapav/portuni/commit/97b9da1c2e94bae0dbc46d962e5b048198c75284))


### Bug Fixes

* **desktop,web:** sidecar TMPDIR race and dialog footer overflow ([#388](https://github.com/honzapav/portuni/issues/388)) ([121acdc](https://github.com/honzapav/portuni/commit/121acdcbe5b99f234b44c0f97809b398eca53864))

## [0.17.0](https://github.com/honzapav/portuni/compare/v0.16.1...v0.17.0) (2026-09-16)


### Features

* **runner,web:** stream thinking, not just the finished reasoning block ([#382](https://github.com/honzapav/portuni/issues/382)) ([56a4966](https://github.com/honzapav/portuni/commit/56a4966d2dbdf404570626e1dc86d82e1d034072))
* **web:** chat in the centre, node detail in the right aside, "+" starts a task ([#385](https://github.com/honzapav/portuni/issues/385)) ([5a49da9](https://github.com/honzapav/portuni/commit/5a49da96b4455d7b551a1630a2e093397b86e782))
* **web:** emit reasoning events; rebuild task chat on AI Elements ([#377](https://github.com/honzapav/portuni/issues/377)) ([d3b39c1](https://github.com/honzapav/portuni/commit/d3b39c1b4391cb6ef4e528e9890591f797a459ba))
* **web:** rebuild the shell on shadcn/ui with higher contrast and a unified sidebar ([#386](https://github.com/honzapav/portuni/issues/386)) ([10997d1](https://github.com/honzapav/portuni/commit/10997d19b24f0abe0d7af0b87935d53190ad48c5))


### Bug Fixes

* **desktop,runner:** pass USER to the sidecar and the Claude child ([#367](https://github.com/honzapav/portuni/issues/367)) ([b728db5](https://github.com/honzapav/portuni/commit/b728db59835e9d8b5b9b805deb4abb587cb5005a))
* **web:** a task started in Graf opens its thread in Práce ([fc98754](https://github.com/honzapav/portuni/commit/fc98754c4db7abfb63b653ec1de1505f3c92e2fb))
* **web:** a task's composer draft stays with that task ([24051eb](https://github.com/honzapav/portuni/commit/24051eb635ab8b144977b1b09ff85da7416843a5))
* **web:** comment the deliberately empty catch so lint:strict passes ([15f69b3](https://github.com/honzapav/portuni/commit/15f69b3e4e4ea7e52afb276534df2f03712a9dad))
* **web:** the live channel's resubscribe no longer rejects into nowhere ([#381](https://github.com/honzapav/portuni/issues/381)) ([426662a](https://github.com/honzapav/portuni/commit/426662ab312431a77c3fc43c04c5a008d5cfe21b))

## [0.16.1](https://github.com/honzapav/portuni/compare/v0.16.0...v0.16.1) (2026-09-14)


### Bug Fixes

* **infra:** backup-turso builds its own raw libsql client instead of getDb() ([#363](https://github.com/honzapav/portuni/issues/363)) ([f827b79](https://github.com/honzapav/portuni/commit/f827b79f620eb91d888695300067046e0c05a11d))
* **runner:** find claude from a GUI-launched app, and hand its path to the SDK ([#365](https://github.com/honzapav/portuni/issues/365)) ([61fe6d5](https://github.com/honzapav/portuni/commit/61fe6d5187f0a82af81df89db1154a496fa34bc2))

## [0.16.0](https://github.com/honzapav/portuni/compare/v0.15.0...v0.16.0) (2026-09-14)


### Features

* runner phase 1-3 (task infra, Postgres cutover, live-channel bridge) ([1a66cc6](https://github.com/honzapav/portuni/commit/1a66cc686cafde644b8245c699b21a6f2beb7403))


### Bug Fixes

* **mcp:** connector-created nodes stay writable across reconnects; status discovers remote files on unmirrored nodes ([#351](https://github.com/honzapav/portuni/issues/351)) ([babba8f](https://github.com/honzapav/portuni/commit/babba8f1ae6b0061557b56fe38cd2a1198840041))
* **web:** open a node's source link once in the desktop app, not twice ([#350](https://github.com/honzapav/portuni/issues/350)) ([d3ab97d](https://github.com/honzapav/portuni/commit/d3ab97dcb7df46cb714e4d1a2f0a4025b661d884))
* **web:** reload the desktop HTML preview when the file changes on disk ([#357](https://github.com/honzapav/portuni/issues/357)) ([2b01c7d](https://github.com/honzapav/portuni/commit/2b01c7da3533e24972598cb10098cac58912cd5f))

## [0.15.0](https://github.com/honzapav/portuni/compare/v0.14.0...v0.15.0) (2026-09-13)


### Features

* new Showtime presentation from a node ([#353](https://github.com/honzapav/portuni/issues/353)) ([39e44dc](https://github.com/honzapav/portuni/commit/39e44dcb26c27ac0c66f106fe852ec9838fa183a))
* **runner:** server storage/runtime, web Runnery settings; fix(sessions): suspend not close ([#349](https://github.com/honzapav/portuni/issues/349)) ([d3eee4d](https://github.com/honzapav/portuni/commit/d3eee4d5e74346457fd9bc44536b0388b4945d97))

## [0.14.0](https://github.com/honzapav/portuni/compare/v0.13.10...v0.14.0) (2026-09-12)


### Features

* **sync:** one collaboration mode — local-only remotes, retire Drive OAuth, local engine as file tracker ([#316](https://github.com/honzapav/portuni/issues/316)) ([d0049b7](https://github.com/honzapav/portuni/commit/d0049b77f3767754b94676cfe6354d440a6c9409))


### Bug Fixes

* **schema:** create idx_sessions_terminal after migrations, not in the DDL replay ([3d9144a](https://github.com/honzapav/portuni/commit/3d9144a9d896937062960df837b3f4fea6c8b3a7))
* **schema:** create idx_sessions_terminal after migrations, not in the DDL replay ([48a989c](https://github.com/honzapav/portuni/commit/48a989cae200af2e6871fa379fd79bf649a08832))
* **schema:** rebuild sessions in one script, not statement by statement ([64f6d97](https://github.com/honzapav/portuni/commit/64f6d971e4b13dd2939d013d859bb1e8ed8702f5))
* **schema:** rebuild sessions in one script, not statement by statement ([ceaf6a7](https://github.com/honzapav/portuni/commit/ceaf6a783109a45ab4b6605d5ac7b9738220b46f))
* **sync:** stop the session projection relinking itself in a loop ([#327](https://github.com/honzapav/portuni/issues/327)) ([aea3408](https://github.com/honzapav/portuni/commit/aea3408e6e097622fd4f883facb3d799e4b8be3d))
* **web:** let a run start when only remote_missing files are left ([e70342d](https://github.com/honzapav/portuni/commit/e70342def810e02250d8e40f1f49f36f3b876cee))
* **web:** let a run start when only remote_missing files are left ([7723714](https://github.com/honzapav/portuni/commit/77237141655638e1c06471cb039de8f6a80fdba3))
* **web:** stop the sync outcome line from freezing live counts ([a84983d](https://github.com/honzapav/portuni/commit/a84983d9a2ffa0d332d2fada3db7e116211a0fd2))
* **web:** stop the sync outcome line from freezing live counts ([a641647](https://github.com/honzapav/portuni/commit/a641647968558c35642b75ff19f03066e90040c9))

## [0.13.10](https://github.com/honzapav/portuni/compare/v0.13.9...v0.13.10) (2026-09-11)


### Bug Fixes

* **desktop:** back off when central is unreachable, and rotate sidecar logs ([2b14c22](https://github.com/honzapav/portuni/commit/2b14c2284c6f1f9f72d86d54136920cea2d5552f))
* **sync:** a missing remote hash means unknown, not absent ([b3618d7](https://github.com/honzapav/portuni/commit/b3618d7f2da666d89e4269d2a6d9e0d817f22ddc))
* **sync:** a missing remote hash means unknown, not absent ([9b3f5a6](https://github.com/honzapav/portuni/commit/9b3f5a68631c834f4abdb80f046b9439479c810a))

## [0.13.9](https://github.com/honzapav/portuni/compare/v0.13.8...v0.13.9) (2026-09-09)


### Bug Fixes

* **web:** show a file row action while it runs ([e3d8631](https://github.com/honzapav/portuni/commit/e3d8631648d150eaf0fcdd1f7258598fea1f27d1))
* **web:** show a file row action while it runs ([f936120](https://github.com/honzapav/portuni/commit/f936120e7e90178465b7a37d0367a9a4b45719f0))

## [0.13.8](https://github.com/honzapav/portuni/compare/v0.13.7...v0.13.8) (2026-09-09)


### Bug Fixes

* **web:** stop the unsynced overview promising work it will not do, and lay it out so nothing wraps ([1f3bc9c](https://github.com/honzapav/portuni/commit/1f3bc9c99f066f2850cde088c0855ea67809483f))
* **web:** unsynced overview layout and honest row actions, plus two release-hygiene fixes ([2c56a79](https://github.com/honzapav/portuni/commit/2c56a795ca611a3941eac523440f72841aade841))

## [0.13.7](https://github.com/honzapav/portuni/compare/v0.13.6...v0.13.7) (2026-09-09)


### Bug Fixes

* **mcp:** address confirmation dialogs to the user, not the agent ([8f2c83e](https://github.com/honzapav/portuni/commit/8f2c83edf8a07bb3c37c560b25dca91ac5c99606))
* **web:** call the update scheduler's timers with window as the receiver ([#286](https://github.com/honzapav/portuni/issues/286)) ([f2b4500](https://github.com/honzapav/portuni/commit/f2b45004c6a2677355474b104f1755f4885ab0ff))

## [0.13.6](https://github.com/honzapav/portuni/compare/v0.13.5...v0.13.6) (2026-09-09)


### Bug Fixes

* **desktop,web:** update-check schedule starts on mount, not solely on backend-ready ([92e8f00](https://github.com/honzapav/portuni/commit/92e8f00f7edb85e10c71181fe626066c54c1bb8e))
* **desktop:** wait for the shell's line editor before injecting the terminal pre-command ([#284](https://github.com/honzapav/portuni/issues/284)) ([333c87f](https://github.com/honzapav/portuni/commit/333c87f6440592c919c95125e78e4c55250a3bc6)), closes [#283](https://github.com/honzapav/portuni/issues/283)
* **mcp,sessions:** create session rows on handshake completion, not connection setup ([d41cb15](https://github.com/honzapav/portuni/commit/d41cb15e3608b4f861fe3622fde3318fc9db810a))
* **sync,desktop:** destination-safety on renameFile, route file move to the sync agent ([2962169](https://github.com/honzapav/portuni/commit/2962169e84af38b941637fe4a5ac6638cdd8c54a))
* **sync:** a repaired pending delete no longer resurrects the file ([66af5a9](https://github.com/honzapav/portuni/commit/66af5a90691807f41f3c494f85bbf2b5a0c5ad96))
* **sync:** background sync jobs, actionable/decisions split, central hash self-healing, per-mirror watcher chains ([819fb35](https://github.com/honzapav/portuni/commit/819fb35bde1d6dd18331160287e79b3bf8819d9c))
* **sync:** central mode never refreshes a stale current_remote_hash ([b54ae6c](https://github.com/honzapav/portuni/commit/b54ae6cd485ebdd401b6c3c133cb3816f3a5f193))
* **sync:** finish an interrupted cross-remote move, pull inside the path lock ([c0325fd](https://github.com/honzapav/portuni/commit/c0325fd434951f2fcdc6701937e449d9a76c0a6b))
* **sync:** make renameFileRemote durable/destination-safe, normalize local after-step failures to repair_needed, idempotent delete retry ([2f4c3da](https://github.com/honzapav/portuni/commit/2f4c3da4a16bf08ecb736c6fc0d30fcb7d057284))
* **sync:** rename_folder/move_file retry-safety, destination collision merge, portuni_status filters ([f86abfe](https://github.com/honzapav/portuni/commit/f86abfe1e478542977cdd349450bbd4cb4ea6472))
* **sync:** rename_folder/move_file retry-safety, destination merge, portuni_status filters ([50bd367](https://github.com/honzapav/portuni/commit/50bd3673eb951f217aade836b290e6aaa9a49e1a))
* **sync:** serialize push/pull per path, rehash central sync-run's mid-push edits ([413702b](https://github.com/honzapav/portuni/commit/413702b4d929ebff0d5b456556e1ce31426a7e6d))
* **sync:** watcher never falsely reports unregistered, deleted_local entries carry the right class, local-only create no longer fails after writing bytes ([e5c6629](https://github.com/honzapav/portuni/commit/e5c662904f2747f0ac24024f46cee22922c137fb))

## [0.13.5](https://github.com/honzapav/portuni/compare/v0.13.4...v0.13.5) (2026-09-08)


### Bug Fixes

* **desktop:** route conflict resolve to the local sync agent in central mode ([84cb815](https://github.com/honzapav/portuni/commit/84cb815278fd113a3c2e30f4596cd9be8bdfe633)), closes [#264](https://github.com/honzapav/portuni/issues/264)
* **mcp,sync:** key agent-mode projection by spawn id, forward mirror-less delete, guard spill path ([36506b0](https://github.com/honzapav/portuni/commit/36506b0260eaf500acb228af35a6b14a9dc9979f))
* **mcp:** embed portuni:// resource bodies at build time instead of reading them at runtime ([0d52bdf](https://github.com/honzapav/portuni/commit/0d52bdf0f9348c525ddb6f58eed816e41da43937)), closes [#255](https://github.com/honzapav/portuni/issues/255)
* **scope:** emit only Edit(...) file permission rules in the mirror settings ([51700f8](https://github.com/honzapav/portuni/commit/51700f8ac9916625b4b264f8a9351dc74df2aeac))
* **scope:** emit only Edit(...) file permission rules in the mirror settings ([8f67f35](https://github.com/honzapav/portuni/commit/8f67f353ce5d760db0b14991fd980be4d45bc76b))
* **scope:** project every non-home node onto disk, add read_file as_path spill ([7824a6d](https://github.com/honzapav/portuni/commit/7824a6d9edb31c31a3990df966684895c82ebf7a)), closes [#252](https://github.com/honzapav/portuni/issues/252)
* **sync,desktop:** route file rename to the sync agent in central mode and rename the mirror copy ([4f7ff98](https://github.com/honzapav/portuni/commit/4f7ff98fb075a8fdde37fd1bbdfcc7cd292824c6))
* **sync,mcp:** gate agent-mode REST writes, serialize a create's upload with delete/resolve, scope shared projection cleanup ([3c79040](https://github.com/honzapav/portuni/commit/3c7904091408b8739d25233555195e2bea2e7fc9))
* **sync,mcp:** keep the local copy on repair_needed, drop stale shared projections, enrich the real get_context shape ([c25d458](https://github.com/honzapav/portuni/commit/c25d45829b38dc310484e7debf07a64801e36922))
* **sync,mcp:** re-register a paired move only after a confirmed delete, key projections by target, keep a reconnected spawn's projection ([e07a4c5](https://github.com/honzapav/portuni/commit/e07a4c55a0048430fc7d0a4c02b43a5157ffeaa9))
* **sync,mcp:** validate spawn id as a path key, keep a mid-push edit unsynced, relink a moved directory ([13f6763](https://github.com/honzapav/portuni/commit/13f6763491bdc6ca76c3a2327a1a62c113f25269))
* **sync,scope,mcp,desktop,web:** disk projection, mv/create/delete/resolve routing, resource embedding, contextual file-op feedback ([38d69d0](https://github.com/honzapav/portuni/commit/38d69d06f4ad4ff1d1a1b470f62c4e117f992aca))
* **sync:** create a file device-side in central mode, without waiting on the Drive upload ([67f13b1](https://github.com/honzapav/portuni/commit/67f13b13fc4fae8b05f1c26fd763388897e5f1bf)), closes [#266](https://github.com/honzapav/portuni/issues/266)
* **sync:** deleting a file removes the local mirror copy in every data mode ([cacdbf3](https://github.com/honzapav/portuni/commit/cacdbf3c3b4b44e8202a7677b1da4099645357a6)), closes [#254](https://github.com/honzapav/portuni/issues/254)
* **sync:** pair a directory mv as a move instead of losing it to duplicate records ([d0261fa](https://github.com/honzapav/portuni/commit/d0261fa4227f5c0390d01f7a37d14d92c94f6729)), closes [#253](https://github.com/honzapav/portuni/issues/253)
* **web,sync:** keep sync-run errors visible per file, hash untracked files only on slow central scans ([5fb9bfc](https://github.com/honzapav/portuni/commit/5fb9bfcae1ff76cc49e7cb912fdad50b59572f9e))
* **web:** clear a synced node from the sync overview immediately ([106b617](https://github.com/honzapav/portuni/commit/106b617267c9e370cc92f51f5b20346f1c937625))
* **web:** clear a synced node from the sync overview immediately ([d2c2097](https://github.com/honzapav/portuni/commit/d2c2097f9b220916fddd1e2cff5f20434e6fe69b))
* **web:** don't overlay the graph loader on views without a graph ([#262](https://github.com/honzapav/portuni/issues/262)) ([2170ed3](https://github.com/honzapav/portuni/commit/2170ed37fd8770aa6bcafa164a10d0beb0c79c0d))
* **web:** show sync/action feedback contextually instead of a detached box ([bc2028f](https://github.com/honzapav/portuni/commit/bc2028fe7c21e39aa370be69230a1471873f876e)), closes [#267](https://github.com/honzapav/portuni/issues/267)

## [0.13.4](https://github.com/honzapav/portuni/compare/v0.13.3...v0.13.4) (2026-09-05)


### Bug Fixes

* **release:** promote through both flags, and check the gate holds ([4eac1e7](https://github.com/honzapav/portuni/commit/4eac1e7ab43625ab1b7a57d703e8f642a31ce261))
* **release:** promote through both flags, and check the gate holds ([41fac32](https://github.com/honzapav/portuni/commit/41fac32ed9f25885c82104ace5b8c52399181735))

## [0.13.3](https://github.com/honzapav/portuni/compare/v0.13.2...v0.13.3) (2026-09-04)


### Bug Fixes

* **schema:** keep idx_audit_file_node_ts out of the DDL replay ([66b0eb0](https://github.com/honzapav/portuni/commit/66b0eb0f8cb44a1d8d4d1ba3336480337cf9e3b8))
* **schema:** keep idx_audit_file_node_ts out of the DDL replay ([db420db](https://github.com/honzapav/portuni/commit/db420dbcc959cefdbbdc74dcb32e5af48d3e821a))

## [0.13.2](https://github.com/honzapav/portuni/compare/v0.13.1...v0.13.2) (2026-09-04)


### Bug Fixes

* **web:** keep the API client free of React imports ([9d74421](https://github.com/honzapav/portuni/commit/9d744212ef94063554cc8d9e17a8a3c0757622a9))


### Performance Improvements

* **desktop:** share one reqwest client across the proxy paths ([9f481e0](https://github.com/honzapav/portuni/commit/9f481e02084b54e486e0ee5822639de85aa5c001))
* **mcp:** drop the per-mirror existence query from get_context ([cdfb61e](https://github.com/honzapav/portuni/commit/cdfb61e666c62ded48cf7ae830db366b8065eed8))
* **mcp:** stop re-reading the same node row on the guarded read path ([bc83f78](https://github.com/honzapav/portuni/commit/bc83f7854c12e6474f7b48a36bc3383f2e61e81b))
* measured wins across server, sync, desktop and web ([970ab8c](https://github.com/honzapav/portuni/commit/970ab8c41f60be42e93d5ad8dfaa5d63102328e5))
* **server:** load node detail in two query waves instead of eight ([8c84b64](https://github.com/honzapav/portuni/commit/8c84b649498680712e921316070f0551671861e9))
* **server:** take a schema-version fast path on warm boot ([29eb2f6](https://github.com/honzapav/portuni/commit/29eb2f67275deb686c1a1ebca8fe1e8fd9b8a890))
* stop repeating work that cannot change the answer ([7c956de](https://github.com/honzapav/portuni/commit/7c956dea841867cc7feea7c2b446804850a01c45))
* **sync:** batch file_state and remote_stat lookups in statusScan ([9914031](https://github.com/honzapav/portuni/commit/9914031b63a8d9835cdc158befbd711f4eee36a8))
* **sync:** index the node id every tombstone lookup filters on ([b787705](https://github.com/honzapav/portuni/commit/b78770570b82c202c2b1bc81efc0cff1f27cb6ac))
* **sync:** list the remote once per node instead of stat-ing every file ([a4593dd](https://github.com/honzapav/portuni/commit/a4593dd787b55120f268ba20135cb71bb485a005))
* **sync:** make POST /sync/info-batch set-based instead of a 5N loop ([59ebfe1](https://github.com/honzapav/portuni/commit/59ebfe1c33cbc71e209ceec63e90693148f4568f))
* **web:** lazy-load the terminal, editor and markdown stacks ([d82a4ae](https://github.com/honzapav/portuni/commit/d82a4ae16ee62a1a8111588e09be922001ab00a5))
* **web:** self-host Inter and drop the Google Fonts link ([d66bbba](https://github.com/honzapav/portuni/commit/d66bbba3f65fdb407fd71a1d34be9c400c93c21a))

## [0.13.1](https://github.com/honzapav/portuni/compare/v0.13.0...v0.13.1) (2026-09-03)


### Bug Fixes

* **desktop:** copy to clipboard through a native command ([203e90c](https://github.com/honzapav/portuni/commit/203e90c23ccab7e1f437ff5780b715ebe1cd59d2))

## [0.13.0](https://github.com/honzapav/portuni/compare/v0.12.0...v0.13.0) (2026-09-03)


### Features

* **desktop:** hand the node context to Showtime (handoff code, deep link) ([eac5ef5](https://github.com/honzapav/portuni/commit/eac5ef5574950517499d7e3a2e0ef6ccb2ed9ea0))
* **desktop:** hand the node context to Showtime (handoff code, deep link) ([138692e](https://github.com/honzapav/portuni/commit/138692ef12776bf2ed6f0a76870a6c773306a320)), closes [#237](https://github.com/honzapav/portuni/issues/237)
* **desktop:** multi-window phases 0-2 (terminal correlation, Cmd+Q fix, window identity, per-window routing, config lock, restore, switcher) ([16586ba](https://github.com/honzapav/portuni/commit/16586ba115876bfc8b464a4e33009bff441c9ef0))
* **web:** preview Showtime decks from the bundled preview.html ([d599216](https://github.com/honzapav/portuni/commit/d599216fd6897e384fa7e53b4e03f5d4f6b9830e))
* **web:** preview Showtime decks from the bundled preview.html ([c900c48](https://github.com/honzapav/portuni/commit/c900c489816c59fbac889cbb34067f1366e3363f))


### Bug Fixes

* **scope:** round 4 REST write-gate follow-ups ([#212](https://github.com/honzapav/portuni/issues/212), [#213](https://github.com/honzapav/portuni/issues/213)) ([9343004](https://github.com/honzapav/portuni/commit/9343004a069415201a5cbfea44470834b7b67325))
* **web:** read the window label without importing @tauri-apps/api ([f59b8dc](https://github.com/honzapav/portuni/commit/f59b8dce734c106e43a3e9e5b49bfbb171e104e9))

## [0.12.0](https://github.com/honzapav/portuni/compare/v0.11.0...v0.12.0) (2026-09-02)


### Features

* **scope:** scope model v2, persistent sessions, spawn UX, overview ([88c6efe](https://github.com/honzapav/portuni/commit/88c6efe47b173d6cd2cd70f40deca84ae347607f))


### Bug Fixes

* **mcp:** access checks for unguarded write tools ([5f99b00](https://github.com/honzapav/portuni/commit/5f99b009005e97a2a84f9ede0499b08f67f76741))

## [0.11.0](https://github.com/honzapav/portuni/compare/v0.10.0...v0.11.0) (2026-08-31)


### Features

* **auth:** oauth connectors for chat clients ([25ebf43](https://github.com/honzapav/portuni/commit/25ebf4354a62a3cb2aa03dd445e766f3b7129e0e))

## [0.10.0](https://github.com/honzapav/portuni/compare/v0.9.0...v0.10.0) (2026-08-31)


### Features

* **web:** create the local mirror from the node detail ([728dab2](https://github.com/honzapav/portuni/commit/728dab2a23d1f66336beb0366c9f4cbcf2f720a2))
* **web:** mirror from the node header, folder state, terminal scrolling, recent-nodes picker ([d3866ff](https://github.com/honzapav/portuni/commit/d3866ff12aadcd532a1a660a875560b9efbdf4fb))


### Bug Fixes

* **sandcastle:** per-project tmux socket, verify server tokens match the Keychain ([5aa55d4](https://github.com/honzapav/portuni/commit/5aa55d4908f9ba6a83b0291f110bda1840b74940))
* **sandcastle:** per-project tmux socket, verify server tokens match the Keychain ([f11792d](https://github.com/honzapav/portuni/commit/f11792d99e31a5bb1be69c48142464c5c20693a2))
* **sandcastle:** read the tokens from the Keychain inside the tmux command ([62f5f05](https://github.com/honzapav/portuni/commit/62f5f054d69bd687541683af213e883714de134d))
* **sandcastle:** read the tokens from the Keychain inside the tmux command ([92d4612](https://github.com/honzapav/portuni/commit/92d46120bad4e87ddf0e793467b99813ccc4cceb))
* **sandcastle:** tracking issues order the backlog, never bound it ([088c355](https://github.com/honzapav/portuni/commit/088c35564282315fc317989c504853af4d01f218))
* **sandcastle:** tracking issues order the backlog, never bound it ([781b9fb](https://github.com/honzapav/portuni/commit/781b9fbb0060c25fec6755fd77fd6bd9940a3454))

## [0.9.0](https://github.com/honzapav/portuni/compare/v0.8.0...v0.9.0) (2026-08-30)


### ⚠ BREAKING CHANGES

* **auth:** everyday editing is write, placement is manage, infrastructure is admin

### Features

* **auth:** everyday editing is write, placement is manage, infrastructure is admin ([a269fbe](https://github.com/honzapav/portuni/commit/a269fbeaab434503e830797eb6689347f641913d))
* **auth:** in-app access requests for request-mode nodes ([bff35e6](https://github.com/honzapav/portuni/commit/bff35e68a4f0fe8b330c1727ba4b7ef38233fd96))
* **mcp:** Drive-direct portuni_read_file fallback and portuni_search_files ([927d65c](https://github.com/honzapav/portuni/commit/927d65cdffbac8d285c17f0098a39b6cd9baa41f))
* **web:** download-folder action and local front door in MCP settings ([6645270](https://github.com/honzapav/portuni/commit/6645270a3d5c9b5bb48227944b6a9e18f257edfe))
* **web:** show the download-folder action on nodes without a local mirror ([b7a3695](https://github.com/honzapav/portuni/commit/b7a369525021a1af950f74b4635897b4027c3dbe))


### Bug Fixes

* **desktop:** get_mcp_token hands out the local front-door token in central mode too ([e491600](https://github.com/honzapav/portuni/commit/e491600d52a513abd1b51a37f0d2751a2ad6c4b0))
* **release:** gate the rollout on promoting the pre-release ([#147](https://github.com/honzapav/portuni/issues/147)) ([f3514cd](https://github.com/honzapav/portuni/commit/f3514cdbe82c334b0fdc10325ea790cb9377e7d9))
* **sync:** make portuni_snapshot work without a local mirror ([71539e7](https://github.com/honzapav/portuni/commit/71539e73b1e49bcc9105d82b183725a1d43bbb93))
* **web:** add macOS download link and fix collapsed space on portuni.com ([bccc302](https://github.com/honzapav/portuni/commit/bccc302ba51c7177c2e6318e5d42f4f20e2b936e))
* **web:** silence the pre-login sync banner by catching LocalOnlyError by instance ([5540d29](https://github.com/honzapav/portuni/commit/5540d290836737fafa8637a2613fa078439b62d7))

## [0.8.0](https://github.com/honzapav/portuni/compare/v0.7.0...v0.8.0) (2026-08-29)


### Features

* **api:** resolve endpoint for conflicts and locally deleted files ([fa1f56f](https://github.com/honzapav/portuni/commit/fa1f56fd68391680706c8cbaeaeaffa9492e016d))
* **auth:** let any authenticated user create nodes ([f952df8](https://github.com/honzapav/portuni/commit/f952df83b1c236dd45f09c98f3a504f06f194a6b))
* **desktop:** auto-update ([#144](https://github.com/honzapav/portuni/issues/144)) ([c67203d](https://github.com/honzapav/portuni/commit/c67203d86ff117a9e6cb5a1b82e5cf1069dcf28d))
* **sync:** central remote-sweep endpoint, agent sync run calls it first ([597a36f](https://github.com/honzapav/portuni/commit/597a36fc6afaa670fc965b83302825b4da08a59c))
* **sync:** file mutations are pending ops, retried by the sync run until complete ([e51f342](https://github.com/honzapav/portuni/commit/e51f342bb9f163b13184936166b98d869c9232ac))
* **sync:** moves and renames leave tombstones so stale copies are cleaned up, not pushed back ([f54cdaf](https://github.com/honzapav/portuni/commit/f54cdaf7730e09390ba1225be4410b11ca9c94d1))
* **sync:** remote sweep reconciles deletions and new files on the remote ([a24e574](https://github.com/honzapav/portuni/commit/a24e57470c5c1edd3ee476e4cc35e8fbdd055f3d))
* **sync:** replace the orphan class with pull / remote_missing / remote_error ([ad2831e](https://github.com/honzapav/portuni/commit/ad2831e8ba3dd619f0e266a574c2508464cb9129))
* **sync:** sync run sweeps the remote before scanning ([2fca122](https://github.com/honzapav/portuni/commit/2fca1226fb191aff1479b50a4b82a8a49610a050))
* **web:** disable create-node buttons below the required scope ([368c357](https://github.com/honzapav/portuni/commit/368c3573bd90b11ca30e72a1451594271d72e158))
* **web:** resolve buttons for conflicts and locally deleted files ([65f4212](https://github.com/honzapav/portuni/commit/65f4212dba62c7833c12d64ca854a95be7631855))


### Bug Fixes

* **api:** 409 for an impossible keep_local; correct sweep adoption depth in docs ([90f1d53](https://github.com/honzapav/portuni/commit/90f1d53894af98739c629cf4546d1ee2361aa6d3))
* **api:** close resolve endpoint IDOR, map dirty-pull to 409, fix hash refresh at the source ([e0d4047](https://github.com/honzapav/portuni/commit/e0d4047ff9740f17b52faae8cbd1568cc3bfca9a))
* **mcp:** report the device's local step for proxied moves ([b8cd75e](https://github.com/honzapav/portuni/commit/b8cd75e5e471ad5a6b0aee9c261c36d53bdecc07))
* **sandcastle:** check the global tmux environment, not the session one ([#143](https://github.com/honzapav/portuni/issues/143)) ([12dbee9](https://github.com/honzapav/portuni/commit/12dbee9e069d6b36b709ead55f38870a3183e5a2))
* **sandcastle:** homebrew on PATH for ssh sessions (tmux, docker) ([#139](https://github.com/honzapav/portuni/issues/139)) ([8ffd7b3](https://github.com/honzapav/portuni/commit/8ffd7b395c7abfd5d1110c60dcf0eebe02a9e7b4))
* **sandcastle:** start the loop on its own tmux socket ([#142](https://github.com/honzapav/portuni/issues/142)) ([a069a63](https://github.com/honzapav/portuni/commit/a069a63fb33df2f3bc7f2e6850be18f179847a04))
* **sandcastle:** tell the agent to run commands in the foreground ([#145](https://github.com/honzapav/portuni/issues/145)) ([75e513f](https://github.com/honzapav/portuni/commit/75e513fea5bf087c63a465b0e4f3f69c51df38bb))
* **sync:** a pending delete verifies the target object before removing it ([453c0a1](https://github.com/honzapav/portuni/commit/453c0a139bca0bf76484dd3b5d11e8109daf2f8e))
* **sync:** a rejected central sweep no longer kills the teammate sync run ([eefcc88](https://github.com/honzapav/portuni/commit/eefcc8876ba3142f5a3b74e3a9d74cdf0dddd22e))
* **sync:** bound tombstone lookups by candidate set / time, not row count ([6d6e6a4](https://github.com/honzapav/portuni/commit/6d6e6a4bb97d1d584a42f1c8c70674144d7cd775))
* **sync:** dedupe moveFile tombstone detail, correct stale doc comments ([b5eda45](https://github.com/honzapav/portuni/commit/b5eda458a36eba96e450b6243cc6f5027d8c67ab))
* **sync:** Drive stat honours trash and revalidates the path cache ([0b184ad](https://github.com/honzapav/portuni/commit/0b184ada51b00da423aa8ce39f728844d17cf8bb))
* **sync:** guard pending-op retry against stale/ambiguous record state ([08dcc42](https://github.com/honzapav/portuni/commit/08dcc42af56297e6cf7007a80e3188080dd4b6fc))
* **sync:** one Drive folder per path, move from the file's real parents ([ae8926f](https://github.com/honzapav/portuni/commit/ae8926f7494b4a73105419f751cab75fe7168c6c))
* **sync:** OpenDAL stat distinguishes NotFound from a failure ([6c05698](https://github.com/honzapav/portuni/commit/6c056985beaab42f0bc498bee7c6486aadb4ab9a))
* **sync:** skip hash backfill for native-format adopted remote files ([24f7547](https://github.com/honzapav/portuni/commit/24f7547d1c23e5ffba5350967ec9e37273574181))
* **sync:** sweep lists only the three sections; central tombstones dedupe per (path, file) ([fe0fad0](https://github.com/honzapav/portuni/commit/fe0fad02dfd3cb54211c45215f22a421f674c9cd))


### Performance Improvements

* **auth:** resolve node ACL chains in one batched query ([ab12da4](https://github.com/honzapav/portuni/commit/ab12da463c687448e096c90cc9eff1b394eccb2b))

## [0.7.0](https://github.com/honzapav/portuni/compare/v0.6.0...v0.7.0) (2026-07-20)


### Features

* **web:** autosave the sharing tab ([e1b1f47](https://github.com/honzapav/portuni/commit/e1b1f47341af0343fd3f4054ecbca968316b3e70))


### Bug Fixes

* **api:** write ISO updated_at when saving node access ([9f65abe](https://github.com/honzapav/portuni/commit/9f65abe338dd1c0e620d0ad8bb1999e5127e4e42))

## [0.6.0](https://github.com/honzapav/portuni/compare/v0.5.0...v0.6.0) (2026-07-19)


### Features

* **auth:** public /auth/desktop-config endpoint serving the desktop OAuth client ([2be1f8f](https://github.com/honzapav/portuni/commit/2be1f8fbf807e2cace9047fd3680df5d38890e31))
* **desktop:** setup_central command — join a central server from just its URL ([2cd8c0c](https://github.com/honzapav/portuni/commit/2cd8c0c5829fad104fe0d6daf50c41d5427f5942))
* **web:** onboarding wizard joins a team via server URL instead of Turso credentials ([b389354](https://github.com/honzapav/portuni/commit/b389354b818a7fd17a1d59b34c08f52b227fb5e1))
* **web:** post-login first-steps screen points to the terminal-creates-mirror flow ([3bf0250](https://github.com/honzapav/portuni/commit/3bf02504fc41020658484e22d9f97379191407c6))


### Bug Fixes

* **desktop:** bound setup_central fetch with a 15 s timeout ([33deb8c](https://github.com/honzapav/portuni/commit/33deb8cba47a2496af511f09ccfc5095410a69b3))
* **desktop:** route Cmd+Q through the unsynced-files quit guard ([80b6c51](https://github.com/honzapav/portuni/commit/80b6c516bfe264dfdf8d638827959fac17589cda))

## [0.5.0](https://github.com/honzapav/portuni/compare/v0.4.0...v0.5.0) (2026-07-19)


### Features

* **sync:** expose per-node delete tombstones in sync-info ([fb3a00e](https://github.com/honzapav/portuni/commit/fb3a00e53029399934b4412368af856a9728f661))
* **sync:** propagate on-disk moves and deletions in central mode ([0b4b768](https://github.com/honzapav/portuni/commit/0b4b7683acad46fefb4d754ebf5a00240c7f2db5))
* **sync:** tombstone reconciliation stops deleted files resurrecting (GH [#79](https://github.com/honzapav/portuni/issues/79)) ([1ef3f09](https://github.com/honzapav/portuni/commit/1ef3f090f6ae90e313d66051dd211838ac4f0881))


### Bug Fixes

* **desktop:** route /sync/pending to the local sync agent in central mode ([8e6a176](https://github.com/honzapav/portuni/commit/8e6a17669df2882a04b8b3c02c7ff00e70a503cc))
* **desktop:** ship portuni-guard.sh in the app bundle so tier-3 hooks materialize ([e7bf132](https://github.com/honzapav/portuni/commit/e7bf1321c77ee3f945951549d47e324cd8baa205))
* **scope:** point the soft hint at real neighbour paths, not retired staging ([f95b04b](https://github.com/honzapav/portuni/commit/f95b04b368141dedf174c2b292c922beb5afc81c))
* **sync:** apply the local disk step after proxied delete/move/rename in agent mode ([46003bc](https://github.com/honzapav/portuni/commit/46003bcbfdaf119de06f3e0a7f1a0c7dfd0bbe83)), closes [#78](https://github.com/honzapav/portuni/issues/78)
* **sync:** complete delete/move/rename propagation between disk and record ([c1c3473](https://github.com/honzapav/portuni/commit/c1c3473f56014168e2092e6c0bf911ee4ceff878))
* **sync:** detect on-disk moves by inode in the watcher instead of the dead move phase ([8aef4c1](https://github.com/honzapav/portuni/commit/8aef4c1c9af70c1c302e775ada16b8ecd3ee5c6c))
* **sync:** keep the event loop alive in hung-request timeout tests ([b6f50be](https://github.com/honzapav/portuni/commit/b6f50bec4f0d4a163026a93484aa0e399bb04b5c))
* **sync:** review fixes — hash-algorithm-aware tombstone match, rename_folder gate, UI cleanup line ([f20ad78](https://github.com/honzapav/portuni/commit/f20ad784b31deb75ef99c418b76ab027928f8de5))
* **sync:** stop losing watcher registrations on hung central requests ([15b1088](https://github.com/honzapav/portuni/commit/15b10881976ab9487c1c0d7e3aa4b6780ab22580)), closes [#80](https://github.com/honzapav/portuni/issues/80)
* **sync:** watch and backfill mirrors registered after the watcher starts ([17b5610](https://github.com/honzapav/portuni/commit/17b561031b7d0f5294dbc3e980ea685d778aedc9))
* **web:** float the file-changed banner over the editor so it cannot be missed ([2de2eb8](https://github.com/honzapav/portuni/commit/2de2eb8fa6a21c3663c302a061ceace6004cca6a))

## [0.4.0](https://github.com/honzapav/portuni/compare/v0.3.0...v0.4.0) (2026-07-10)


### Features

* **web:** enable terminals in central mode (drop stale Phase B gate) ([e2e494a](https://github.com/honzapav/portuni/commit/e2e494aebdbd323c53e8e775d526c39e9882fa49))


### Bug Fixes

* **sync:** agent-mode portuni_store copies in outside sources and routes by status ([6f9b77f](https://github.com/honzapav/portuni/commit/6f9b77f8b68bb9d7fd25845fbb61271fe0396ee4))
* **sync:** serve file content from the device mirror in central mode ([5dada5d](https://github.com/honzapav/portuni/commit/5dada5dc00e34d602caea8be7e252b1fb29c2a04))
* **web:** drop the 'fáze B' jargon from the local-only error message ([ac19009](https://github.com/honzapav/portuni/commit/ac1900920263696f2e68907a5f7bdff64177f5a1))
* **web:** hydrate local_mirror in the node-detail poll too (central mode) ([ec7f89e](https://github.com/honzapav/portuni/commit/ec7f89efe5be6e3761a621a60b9240f466e3d0ae))
* **web:** OpenCode preset opens the interactive TUI ([0e83f76](https://github.com/honzapav/portuni/commit/0e83f769ab73a6ff3618bc2ac61a1298c5976519))
* **web:** overlay local_mirror in fetchNode itself (all detail paths) ([c7b7890](https://github.com/honzapav/portuni/commit/c7b7890b62671619d4b70f4d51128da896a9ffd2))

## [0.3.0](https://github.com/honzapav/portuni/compare/v0.2.0...v0.3.0) (2026-07-06)


### Features

* **scope:** add portuni_read_file content tool for ad-hoc nodes ([3bf9a12](https://github.com/honzapav/portuni/commit/3bf9a1253ade14c6bd1cccf9bf36e89394ab432f))
* **scope:** grant depth-1 neighbour real mirrors in central mode ([c8317f0](https://github.com/honzapav/portuni/commit/c8317f0c1e879525d2af4e7b5e4532ce53eaea91))
* **scope:** grant depth-1 neighbour real mirrors in the sandbox profile ([d8f5ef1](https://github.com/honzapav/portuni/commit/d8f5ef13ab2e3cd3217efd702d61767ca0b1d3b6))
* **scope:** return real neighbour paths from central-mode read tools ([89dc287](https://github.com/honzapav/portuni/commit/89dc287d087421b735e9f42294accfe595a30253))
* **scope:** seatbelt can grant read on in-scope real mirror roots ([3feb246](https://github.com/honzapav/portuni/commit/3feb246d5f613e88ec7d91ddbb902d00bcb8cece))
* **scope:** serve real mirror paths for the spawn set, skip staging them ([ab05c8d](https://github.com/honzapav/portuni/commit/ab05c8d8a21c8d16f4841301e28d9e5e20dd07ab))


### Bug Fixes

* **mcp:** derive home-node file local_paths in central-mode get_node ([488ddfc](https://github.com/honzapav/portuni/commit/488ddfcac7af2e2296c47360bedcfe9dac24f469))
* **mcp:** fill home-node local_path in central-mode get_context ([8ddb44a](https://github.com/honzapav/portuni/commit/8ddb44a4d6123c456808fc038c5f78c57367bb33))
* **scope:** sweep stale ad-hoc staged copies once per session ([6121bd9](https://github.com/honzapav/portuni/commit/6121bd93d4d817b4616554eda6bfe453087d3d6b))
* **security:** enforce scope on central-mode portuni_read_file ([3246878](https://github.com/honzapav/portuni/commit/3246878d3cd5cb4a0f4fcb7c2adaa97ba7f051bd))
* **sync:** overlay device local_mirror on node reads in central mode ([3edaca6](https://github.com/honzapav/portuni/commit/3edaca604d2b5113bf7852d1baca8a0a8854ae5c))
* **web:** disable 'Všichni' on inherited-restricted nodes; type NodeAccessResponse.visibility ([847acc3](https://github.com/honzapav/portuni/commit/847acc3531a8ad02185a9624f97864cb92ed16b7))
* **web:** overlay device local_mirror in central-mode node detail ([61f236c](https://github.com/honzapav/portuni/commit/61f236c4e40c5bb04a33d94b2330d4049e47bfdf))
* **web:** recover file relative paths in central mode from sync-status ([89c8ba5](https://github.com/honzapav/portuni/commit/89c8ba5c39c911ff697ba79ba525fda1f1b74db3))

## [0.2.0](https://github.com/honzapav/portuni/compare/v0.1.0...v0.2.0) (2026-07-05)


### Features

* **access:** PUT /nodes/:id/access owns visibility+entries+mode atomically ([56c2c98](https://github.com/honzapav/portuni/commit/56c2c98a04c3ef919a9507eca31da1e6c51f2bfe))
* **agent:** device-local MCP tool handlers over engine-central ([a307908](https://github.com/honzapav/portuni/commit/a307908e746a6f76c5e3c48585ed5a815beaa62d))
* **agent:** e2e MCP leg + data-modes docs for the local front door ([f19a25c](https://github.com/honzapav/portuni/commit/f19a25c475fe1cc593bbd3f97a323fb52aa30128))
* **agent:** MCP front door — local tools intercepted, rest proxied to central ([f61b1e3](https://github.com/honzapav/portuni/commit/f61b1e39f0dfd9190e881b9abce795971a2beeb3))
* **agent:** mount MCP front door on the agent sidecar ([b44b596](https://github.com/honzapav/portuni/commit/b44b596945ab4656f4d10454c7b1ed207757c4e8))
* **agent:** per-mirror MCP configs target the local front door in agent mode ([a48c2a4](https://github.com/honzapav/portuni/commit/a48c2a4bfb0444273c79c380ffd21553fd981cf4))
* **api:** /sync/drive/* REST endpoints for Drive connect flow ([b407cfb](https://github.com/honzapav/portuni/commit/b407cfb20fd96af095220f94b974f98340209ce2))
* **desktop:** google_drive_connect command — OAuth with Drive scope, token straight to sidecar ([f30f0f3](https://github.com/honzapav/portuni/commit/f30f0f3b617619dc86136425b5b9b74055be2223))
* **mcp:** self-guiding routing errors + setup-drive-remote prompt ([35f996c](https://github.com/honzapav/portuni/commit/35f996cb3ad33673a2661f9ddce4f3bc0026965f))
* **sync:** domain remote-service with Drive connect/target/status/test/disconnect ([9c0b210](https://github.com/honzapav/portuni/commit/9c0b210ff1f407bb044cf5dd13dabfa3c64c799f))
* **sync:** drive adapter supports user OAuth refresh-token mode ([d4b7c9b](https://github.com/honzapav/portuni/commit/d4b7c9b844784a4399da8df7e9e4a4f10e81b7e3))
* **sync:** refresh-token auth module for Drive user OAuth ([fdcb344](https://github.com/honzapav/portuni/commit/fdcb344e39d1476ec4208d099c6f2ffea868089f))
* **sync:** relax Drive config for user OAuth, extend DeviceToken ([115c78a](https://github.com/honzapav/portuni/commit/115c78aec30a851331c365f2886a690294292d73))
* **web:** local-only banner in node files pane when Drive is not connected ([71d326b](https://github.com/honzapav/portuni/commit/71d326ba863b424cb4350afadf4174aa049cd9a9))
* **web:** Nastavení → Synchronizace — Drive connect UI ([9a4e7a5](https://github.com/honzapav/portuni/commit/9a4e7a5982c22fbef5838f0dc762d233838460fb))
* **web:** unified Sdílení tab — 3-mode access selector, drop header visibility dropdown ([215f2da](https://github.com/honzapav/portuni/commit/215f2da8985f1dd1bfea7a473a14aaef53e5bc56))


### Bug Fixes

* **access:** enforce visibility=private on the graph (creator + admins only) ([e2ef53f](https://github.com/honzapav/portuni/commit/e2ef53fcb8a67fc9f427b593b6f123ca8a5b178e))
* **agent:** close orphaned upstream client on uninitialized sessions; test home_node_id forwarding ([a1ec759](https://github.com/honzapav/portuni/commit/a1ec759a4812f8e1d6146f01059f09bb097a089b))
* **agent:** honor include_discovery, fail loudly on unsupported store args, note ignored adopt paths ([23d1ced](https://github.com/honzapav/portuni/commit/23d1ced29c6dd68ebbf14b0504e3e41628161863))
* **api:** /sync/drive/target returns 409 not_connected consistent with targets ([0eeb446](https://github.com/honzapav/portuni/commit/0eeb446e5f9426efa6387d84d74500a8c8e63dc0))
* **backup:** keep Turso token out of argv (curl -H @- via stdin) ([0b268dd](https://github.com/honzapav/portuni/commit/0b268dd513ea6ff1251be12164d61e4931698c33))
* **desktop:** agent-mode terminals carry the local MCP token ([3113063](https://github.com/honzapav/portuni/commit/3113063f6c3e46cc0d69e206bb36367bbfe35e8c))
* **desktop:** global MCP config targets local front door in central mode ([bd7bd13](https://github.com/honzapav/portuni/commit/bd7bd13eff27711d1172fcb26d64e15b22074162))
* **docs,e2e:** correct proxied-mutation gap description; harden MCP SSE parsing ([8040ad5](https://github.com/honzapav/portuni/commit/8040ad525d3553801053d174978b46e58259caf0))
* **mcp:** device-local hint when workspace root is missing ([05cda99](https://github.com/honzapav/portuni/commit/05cda99df2f8a77b6ce08f637223cf6af919158f))
* **mcp:** drop stale owner_id constraint from update_node descriptions ([64d3a95](https://github.com/honzapav/portuni/commit/64d3a9512865524785a00060bf5f7ba485a4c645))
* **scope:** align agent-scope private hard-floor to created_by ([6cb2a5a](https://github.com/honzapav/portuni/commit/6cb2a5af7ec246a2e0bc0bd396f26a7cce1082b4))
* **sync:** min-scopes for /sync/drive/*, varlock refresh-token mode, banner on empty nodes ([76274fc](https://github.com/honzapav/portuni/commit/76274fc2f0f4e2381cf8fc5ad15758e3ed19e4c0))
* **sync:** report unrouted Drive state, fail-fast SA My-Drive config, guard SA/gdrive name collision ([b3fb845](https://github.com/honzapav/portuni/commit/b3fb8458709032ec7f306830d29282f8987d459e))
* **web:** inline disconnect confirm (window.confirm is a Tauri no-op); surface backend error detail ([64de904](https://github.com/honzapav/portuni/commit/64de904d5dea5b3011c895fb2669eb0bd61bfef0))
* **web:** label the open sharing mode 'Všichni' not 'Tým' ([bfa1df1](https://github.com/honzapav/portuni/commit/bfa1df154ed59b99c0c32c272100dbff7fb11e15))
