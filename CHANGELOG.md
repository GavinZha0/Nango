# Changelog

## [0.44.0](https://github.com/GavinZha0/Nango/compare/v0.43.0...v0.44.0) (2026-12-18)


### Features

* **a2ui:** enable maplibre-gl v5 for Map component and fix artifact E2E ([0bc8323](https://github.com/GavinZha0/Nango/commit/0bc8323e695bb43bac8aac56320ab34d09b2c330)) by @GavinZha0
* **backends:** promote AG-UI to standalone backend provider ([2997c85](https://github.com/GavinZha0/Nango/commit/2997c8504337de970a49b057ff551846e0ae500c)) by @GavinZha0
* **mcp:** support async MCP task tools in built-in agents ([082e962](https://github.com/GavinZha0/Nango/commit/082e9620ed636f6ab32c6f9f8de7061b0cbeef9e)) by @GavinZha0

## [0.43.0](https://github.com/GavinZha0/Nango/compare/v0.42.0...v0.43.0) (2026-12-07)


### Features

* **a2ui:** add KpiCard component and polish Outcomes A2UI UX ([3a06340](https://github.com/GavinZha0/Nango/commit/3a063403ecadbf4da1bb8e8fe3034946b47a4d60)) by @GavinZha0
* **a2ui:** add shadcn theming, live interactive bridge, and local functions ([fdf455b](https://github.com/GavinZha0/Nango/commit/fdf455b42a95c78955a4e673407e4c23dd17dfb2)) by @GavinZha0
* **chat:** support dual-mode session file attachments for Web and Desktop ([705c862](https://github.com/GavinZha0/Nango/commit/705c8629515ae4e34f2cfc00258d4bb93d5e5ed3)) by @GavinZha0
* **copilotkit:** migrate context to useAgentContext and add view suggestions ([cb12f49](https://github.com/GavinZha0/Nango/commit/cb12f49b909d17e55a4519b8831d9d2c69dfc85a)) by @GavinZha0
* **copilot:** wire useInterrupt and server resume support for external backends ([9bb20da](https://github.com/GavinZha0/Nango/commit/9bb20daa514ca56848f05f15cb70bbff5efbd2b2)) by @GavinZha0
* **desktop:** improve local toolchain, read-only shell risk, and tray updates ([1791ab8](https://github.com/GavinZha0/Nango/commit/1791ab8c793de2e87a4cf85693ace27735742b0b)) by @GavinZha0
* **generative-ui:** group A2UI config and harden runtime, prompt, and diagnostics ([ae37c29](https://github.com/GavinZha0/Nango/commit/ae37c29c78a6e588f7194200d355be4ef4ae6ae4)) by @GavinZha0


### Bug Fixes

* **chat:** use custom NangoToolCallGroup for display="line" tool grouping ([e36e18a](https://github.com/GavinZha0/Nango/commit/e36e18afc2263466871b150200387293bd2f1fb7)) by @GavinZha0

## [0.42.0](https://github.com/GavinZha0/Nango/compare/v0.41.0...v0.42.0) (2026-12-06)


### Features

* **host-files:** support multi-directory workspaces via host.file.extra_roots ([7cf3651](https://github.com/GavinZha0/Nango/commit/7cf36510c1a53d960aba4c2e2fdb8d0ca5d64bf1)) by @GavinZha0
* **sandbox:** expand default Python packages and drop WASM package aliases ([73c39bd](https://github.com/GavinZha0/Nango/commit/73c39bd07a9053e448be00563f8f15c788db5a3b)) by @GavinZha0


### Bug Fixes

* **auth:** persist desktop macOS cookies, align 7-day session, and remember email ([05c7984](https://github.com/GavinZha0/Nango/commit/05c7984ff8a01fe7f6aa069acb2fd5adafd6dd82)) by @GavinZha0
* **desktop:** use proper 18x18/[@2x](https://github.com/2x) macOS tray template icons ([1f2980d](https://github.com/GavinZha0/Nango/commit/1f2980dc04823179c872c9c44bbcc97b639f08a7)) by @GavinZha0
* **guardrails:** bootstrap policy cache, unify headless approval, and clean up UI ([592a858](https://github.com/GavinZha0/Nango/commit/592a858c0f3fa92e47e1641fb659add99470b115)) by @GavinZha0
* **guardrails:** unify precheck, finalize blocked runs, align approval ([8d096e4](https://github.com/GavinZha0/Nango/commit/8d096e4b70cdf32515472c8c654dfccf532a3324)) by @GavinZha0

## [0.41.0](https://github.com/GavinZha0/Nango/compare/v0.40.0...v0.41.0) (2026-11-29)


### Features

* **kb:** support desktop local folder import, source tracking, and corpus diff ([3f8f46c](https://github.com/GavinZha0/Nango/commit/3f8f46c6c9917f0d74f35a8d34025c14d4efcb19)) by @GavinZha0
* **sandbox:** add Pyodide WASM Python sandbox for Desktop and fix AST imports ([cb8929c](https://github.com/GavinZha0/Nango/commit/cb8929c1fb8337eca27a35fff7c958b378e117dc)) by @GavinZha0
* **skills:** add curated Skill Market with GitHub tarball install ([14c71c3](https://github.com/GavinZha0/Nango/commit/14c71c3847ca0ea8947274fca951cc84a15bafe0)) by @GavinZha0
* **skills:** add folder summary to get_skill and mount list_skill_files ([14fac93](https://github.com/GavinZha0/Nango/commit/14fac9327dcadb055d51d02afa2edc5d045652fc)) by @GavinZha0
* **skills:** add Import from GitHub for URLs and npx skills add commands ([5abc327](https://github.com/GavinZha0/Nango/commit/5abc32712b4ad9a55086fee104d181797ac32cc1)) by @GavinZha0
* **skills:** harden GitHub skill import and curate Skill/MCP markets ([6662048](https://github.com/GavinZha0/Nango/commit/6662048c1bff0eb282adcea3b6f38254247be505)) by @GavinZha0

## [0.40.0](https://github.com/GavinZha0/Nango/compare/v0.39.1...v0.40.0) (2026-11-28)


### Features

* **chat:** add two-row composer with approval mode override ([028e500](https://github.com/GavinZha0/Nango/commit/028e50058905dbaab8bb44232552aefe8fe80988)) by @GavinZha0
* **chat:** enable image and text file attachments for built-in agents ([2ce7ded](https://github.com/GavinZha0/Nango/commit/2ce7ded7ee4bfc4721e104089987c441d4d7f765)) by @GavinZha0
* **credentials:** add admin reveal window, public metadata echo, and full usage tracking ([fa143c9](https://github.com/GavinZha0/Nango/commit/fa143c9c880830b6724e51f13b4ebd4a265a8e77)) by @GavinZha0
* **desktop:** unify nango_space Playwright output and add MCP setup notes ([b8cc5b1](https://github.com/GavinZha0/Nango/commit/b8cc5b1880ef705d7b89576d45455e498961d133)) by @GavinZha0
* **kb:** negotiate import name collisions with overwrite or rename ([76c6cfc](https://github.com/GavinZha0/Nango/commit/76c6cfc4e48255fc1b52621cf5e2a3b99208381d)) by @GavinZha0
* **local-shell:** add built-in local command tool with secret isolation ([d6eb8c9](https://github.com/GavinZha0/Nango/commit/d6eb8c9d6bbd8ead28dfea2df49a23a4b66a26c1)) by @GavinZha0
* **mcp:** curate market catalog and sort entries alphabetically ([587d343](https://github.com/GavinZha0/Nango/commit/587d343b1ad247848aed52145449cd2a558f684a)) by @GavinZha0
* persist and display token usage in chat and trace views ([1d4064b](https://github.com/GavinZha0/Nango/commit/1d4064b4ab845a9c17342196b762d81055075873)) by @GavinZha0
* **skills:** support desktop local folder import, version diff, and desktop:dev ([bcb835c](https://github.com/GavinZha0/Nango/commit/bcb835c2c42db29c5a7d9c0ffa03a1fc6be0c001)) by @GavinZha0
* **ssh:** limit concurrent sessions per server and cancel channels cleanly ([7677db4](https://github.com/GavinZha0/Nango/commit/7677db465fda3edb49432bccb78f4c1d6007add5)) by @GavinZha0
* **threads:** persist thread pins and custom titles in DB ([3f80bad](https://github.com/GavinZha0/Nango/commit/3f80bade5dfcdeaeb9cca84fa12a674a24bdfb51)) by @GavinZha0


### Bug Fixes

* **security:** harden playwright media route, local shell, and chat redaction ([308251b](https://github.com/GavinZha0/Nango/commit/308251bc84cff24cfa9a119a965e04b70c824231)) by @GavinZha0

## [0.39.1](https://github.com/GavinZha0/Nango/compare/v0.39.0...v0.39.1) (2026-11-22)


### Bug Fixes

* **desktop:** use built-in tar to extract zip archives on Windows ([61704c6](https://github.com/GavinZha0/Nango/commit/61704c6d8b6e99397cfcde9cc341088743b01f73)) by @GavinZha0

## [0.39.0](https://github.com/GavinZha0/Nango/compare/v0.38.0...v0.39.0) (2026-11-22)


### Features

* **artifacts:** support saving and rendering a2ui outcomes ([628fe6f](https://github.com/GavinZha0/Nango/commit/628fe6fc3a57e5b85ac86333f1ca910e947cf928)) by @GavinZha0
* **copilot:** add shared state and co-editing for kb and layered skills ([fecd032](https://github.com/GavinZha0/Nango/commit/fecd0320d66acee9b86ce0720cdf366962d26fa4)) by @GavinZha0
* **outcomes,artifacts:** add outcome re-save tracking and native a2ui rendering ([0b02b3c](https://github.com/GavinZha0/Nango/commit/0b02b3c489414999ca8c038129a5b342e5854077)) by @GavinZha0
* **outcomes:** add a2ui outcome block with live tap and replay ([3653fb9](https://github.com/GavinZha0/Nango/commit/3653fb9b209ed351cd60073b75f1a47338f13167)) by @GavinZha0
* **ssh:** add per-host SFTP upload/download tools with opt-in toggle ([c62f4f2](https://github.com/GavinZha0/Nango/commit/c62f4f259650a448e8ad57c126a24ac7271da8e0)) by @GavinZha0
* **ui,ssh,skills:** color transport badges, unify ssh cap, show folder counts ([7de147a](https://github.com/GavinZha0/Nango/commit/7de147a67fb68e585fc531938bb1aa326191260e)) by @GavinZha0


### Bug Fixes

* **artifacts:** refresh workflow-less a2ui artifacts on re-save ([10b361f](https://github.com/GavinZha0/Nango/commit/10b361f541e93ed17fe14c324f831563f44b27c3)) by @GavinZha0
* **outcomes:** align a2ui block rendering and chat preview card ([61ec2ab](https://github.com/GavinZha0/Nango/commit/61ec2ab43962222bbd23215245b907fd978f056a)) by @GavinZha0
* **ssh:** harden RBAC, approval gates, policy decoupling, and docs ([ee0946d](https://github.com/GavinZha0/Nango/commit/ee0946d0325685aaefa8f13382ad2f10cb40be42)) by @GavinZha0
* **ssh:** harden RBAC, policy/approval gates, and stream skill scripts via stdin ([f0f0f6f](https://github.com/GavinZha0/Nango/commit/f0f0f6f10c55c7d1db605bae3594b8da8c85c9c5)) by @GavinZha0
* **ssh:** race shared leases on cancel, fix pool eviction race, and harden SFTP ([c41dd85](https://github.com/GavinZha0/Nango/commit/c41dd856a3421ff20492fe1b1e8ea93fcf345219)) by @GavinZha0


### Performance Improvements

* **ssh:** add lightweight in-process SSH connection pool ([e63c1b1](https://github.com/GavinZha0/Nango/commit/e63c1b16f7959506bb909184f0a6d8776143e31d)) by @GavinZha0

## [0.38.0](https://github.com/GavinZha0/Nango/compare/v0.37.1...v0.38.0) (2026-11-17)


### Features

* **backends:** show REST/AGUI/A2A transport badge in external agent groups ([ba60ed8](https://github.com/GavinZha0/Nango/commit/ba60ed8677b6ea15726b1ab8011c2f2033ee2219)) by @GavinZha0


### Bug Fixes

* **desktop:** fallback to mode-0600 disk keyring on macOS ([64e1188](https://github.com/GavinZha0/Nango/commit/64e11885283b2e1d62730d5ade9042e46f30584e)) by @GavinZha0

## [0.37.1](https://github.com/GavinZha0/Nango/compare/v0.37.0...v0.37.1) (2026-11-16)


### Bug Fixes

* **desktop:** handle dangling symlinks and pnpm hashed store dirs ([9984a85](https://github.com/GavinZha0/Nango/commit/9984a8564c40d67fa72ca232afe7b6bd12b92870)) by @GavinZha0

## [0.37.0](https://github.com/GavinZha0/Nango/compare/v0.36.0...v0.37.0) (2026-11-15)


### Features

* **copilot:** add opt-in Native Generative UI (A2UI) for built-in agents ([98726bf](https://github.com/GavinZha0/Nango/commit/98726bf97d80fe0491b1b98f41a5ffc4de87b9c4)) by @GavinZha0


### Bug Fixes

* **copilot:** run inner agent middlewares and refine Generative UI UX ([e20c32b](https://github.com/GavinZha0/Nango/commit/e20c32b80f4d234fc9e0a98296d6b2ed93d24df9)) by @GavinZha0

## [0.36.0](https://github.com/GavinZha0/Nango/compare/v0.35.0...v0.36.0) (2026-11-15)


### Features

* **agent:** raise tool timeouts to 60s, fix post-approval timer, and update maxSteps ([777cb78](https://github.com/GavinZha0/Nango/commit/777cb787f99d6263aaf8007447caf3a8266a12f1)) by @GavinZha0
* **host-files:** add find_files, grep_files, move_file, and delete_file tools ([7e98aba](https://github.com/GavinZha0/Nango/commit/7e98aba63b6887ffd2b29d0f16605afcf1fae107)) by @GavinZha0
* **web-auto:** add Playwright-missing guidance and extend session TTL ([766adbf](https://github.com/GavinZha0/Nango/commit/766adbf3d1f8886d6a9fa117bf27ac9a7283a7f5)) by @GavinZha0


### Bug Fixes

* **desktop:** harden navigation guards, crash reload, shutdown UX, and NO_PROXY ([8048a6b](https://github.com/GavinZha0/Nango/commit/8048a6b049943f916889136efd28dfac05c356cc)) by @GavinZha0
* **desktop:** harden Windows shutdown, standalone extraction, and log rotation ([abfd3cf](https://github.com/GavinZha0/Nango/commit/abfd3cf80967f36717561cdaa98dd7ef9e5449e5)) by @GavinZha0


### Performance Improvements

* **boot:** parallelize instrumentation boot and defer non-critical probes ([a84872a](https://github.com/GavinZha0/Nango/commit/a84872a69f93bf70f09dc23feb131ad0ed50badb)) by @GavinZha0
* **desktop:** optimize startup speed with splash window and lightweight probes ([61bf3f6](https://github.com/GavinZha0/Nango/commit/61bf3f6fc98f4e001d80b45b627bf47e32ee3017)) by @GavinZha0

## [0.35.0](https://github.com/GavinZha0/Nango/compare/v0.34.0...v0.35.0) (2026-11-14)


### Features

* **a2a:** refine A2A agent detail view and expose negotiated protocol ([72eff48](https://github.com/GavinZha0/Nango/commit/72eff48535a9bd7d2146a34ad72fc9aabce68046)) by @GavinZha0
* **backends:** add A2A backend adapter for discovery and chat ([412383f](https://github.com/GavinZha0/Nango/commit/412383f0ed7ed2544108d3cba8b1323a6d872a1e)) by @GavinZha0
* **credentials:** add A2A provider and multi-agent IDs support ([83837f0](https://github.com/GavinZha0/Nango/commit/83837f04dd0fe01062bf56ccc9e2b371469610bb)) by @GavinZha0
* **mcp:** add built-in MCP market, open stdio access, and fix desktop auth ([65dca83](https://github.com/GavinZha0/Nango/commit/65dca837b92a2e6b598cf16ec5004241cbad182c)) by @GavinZha0


### Bug Fixes

* **desktop:** shrink app.asar, restore bundled npx, and skip Playwright seed ([9bcd703](https://github.com/GavinZha0/Nango/commit/9bcd70333700f642ebcdb6c00ddb640c27ca1d58)) by @GavinZha0

## [0.34.0](https://github.com/GavinZha0/Nango/compare/v0.33.2...v0.34.0) (2026-11-13)


### Features

* **chat:** add shared state indicator and clear stale page context on unmount ([1a15eb7](https://github.com/GavinZha0/Nango/commit/1a15eb7ce2254ef27d89e9c8047656d13c88027b)) by @GavinZha0


### Bug Fixes

* **desktop:** restore reload keyboard shortcuts when application menu is removed ([d716eb7](https://github.com/GavinZha0/Nango/commit/d716eb75f7228d46290b306a3eec8e5ddee7b736)) by @GavinZha0

## [0.33.2](https://github.com/GavinZha0/Nango/compare/v0.33.1...v0.33.2) (2026-11-13)


### Bug Fixes

* **desktop:** normalize absolute Windows junction targets in standalone.tar ([3ae2717](https://github.com/GavinZha0/Nango/commit/3ae271778f2ea98c6f4fb09b05ad8d9769dff5eb)) by @GavinZha0

## [0.33.1](https://github.com/GavinZha0/Nango/compare/v0.33.0...v0.33.1) (2026-11-13)


### Bug Fixes

* **desktop:** make release signing opt-in via NANGO_REQUIRE_SIGNING ([a9f14af](https://github.com/GavinZha0/Nango/commit/a9f14afbc6800d23e4c05999df43e3a8befdb324)) by @GavinZha0

## [0.33.0](https://github.com/GavinZha0/Nango/compare/v0.32.1...v0.33.0) (2026-11-13)


### Features

* **mcp:** namespace agent-facing MCP tools and fix guardrail origin checks ([4efa605](https://github.com/GavinZha0/Nango/commit/4efa605d7ace210cc02275d9641c9e80f6d4d236)) by @GavinZha0
* **skills:** add overwrite and rename conflict resolution on skill import ([b30b8c0](https://github.com/GavinZha0/Nango/commit/b30b8c0c179e82f664b1caf5236c42337eadbf84)) by @GavinZha0


### Bug Fixes

* **desktop:** preserve and rewrite .next/node_modules symlinks in standalone ([93e90dd](https://github.com/GavinZha0/Nango/commit/93e90dda34bd9ac17942d09521e0b6a8ee728736)) by @GavinZha0
* **tools:** update download budgets/sha256, SSH risk patterns, allowlist, and skill hints ([4ad33c8](https://github.com/GavinZha0/Nango/commit/4ad33c8664bb2d629c3ecf540e9fdc95c57ed17d)) by @GavinZha0

## [0.32.1](https://github.com/GavinZha0/Nango/compare/v0.32.0...v0.32.1) (2026-11-09)


### Bug Fixes

* **desktop:** increase packaging test timeouts and prevent empty CSC_LINK ([a2875a4](https://github.com/GavinZha0/Nango/commit/a2875a4888012664a5680058b1b3566fc4a647a9)) by @GavinZha0
* **desktop:** resolve pnpm exotic subdep and macOS standalone symlink staging ([80ad452](https://github.com/GavinZha0/Nango/commit/80ad45237349c725a4bba5afc543f5546cbc8f4e)) by @GavinZha0

## [0.32.0](https://github.com/GavinZha0/Nango/compare/v0.31.0...v0.32.0) (2026-11-08)


### Features

* **desktop:** add binary fetcher, macOS signing, updater, and CI (Phase 4) ([2cf64e0](https://github.com/GavinZha0/Nango/commit/2cf64e092e14c07010ce61b56d267da1e7e8f5c2)) by @GavinZha0
* **desktop:** add Electron process supervisor and lifecycle modules (Phase 3) ([005a18e](https://github.com/GavinZha0/Nango/commit/005a18e34293df76f616b2c74484fcf76dc0c477)) by @GavinZha0
* **desktop:** add Electron process supervisor and lifecycle modules (Phase 3) ([95dcbda](https://github.com/GavinZha0/Nango/commit/95dcbdae8cbe984fa88507d64b91e309ae5af035)) by @GavinZha0
* **desktop:** add runtime path overrides, infra seed adaptation, and DuckDB Quack factory ([3216756](https://github.com/GavinZha0/Nango/commit/321675654141e0f0b7389f345847f23240bf5ae1)) by @GavinZha0
* **desktop:** implement zero-loss standalone archive & runtime junction materializer ([d9a3f90](https://github.com/GavinZha0/Nango/commit/d9a3f903e30ef6105a2858ec966c6365ed92887e)) by @GavinZha0
* **desktop:** upgrade to Electron 45, add build-standalone script, and set app icons ([5938e85](https://github.com/GavinZha0/Nango/commit/5938e852ce2dd5eda6286d494bfa7628b7e426eb)) by @GavinZha0
* **mcp:** add stdio transport support and desktop architecture spec ([53d1aab](https://github.com/GavinZha0/Nango/commit/53d1aab4b6996a71145417c313ac3b85542fe76c)) by @GavinZha0


### Bug Fixes

* **desktop:** address Phase 1 & 2 review findings for stdio MCP and DuckDB ([cf4eec1](https://github.com/GavinZha0/Nango/commit/cf4eec1b06a4290c116df16ff8d2a50119f52e4b)) by @GavinZha0
* **desktop:** harden macOS notarization, binary verification, and build pipeline ([0aedf33](https://github.com/GavinZha0/Nango/commit/0aedf3341b2bd0c278bcddfd3cfcb1f3f365b9b3)) by @GavinZha0
* **desktop:** Internal Server Error when start Nano ([fb025d7](https://github.com/GavinZha0/Nango/commit/fb025d7c431efdd1a857e244144c38a901a8dc68)) by @GavinZha0
* **desktop:** stage complete updater closure, enforce release signing, and add CI permissions ([196d215](https://github.com/GavinZha0/Nango/commit/196d21562b2c809f8b304a9b50e847b534cf4b02)) by @GavinZha0

## [0.31.0](https://github.com/GavinZha0/Nango/compare/v0.30.1...v0.31.0) (2026-11-07)


### Features

* **eval:** add issue criterion to llm_custom assertions for regression checks ([09e5d00](https://github.com/GavinZha0/Nango/commit/09e5d00c0cb56c8615674df8b6398dea62a1c5e8)) by @GavinZha0
* **mcp:** enhance task execution, polling tree UI, and inspector UX ([080d38c](https://github.com/GavinZha0/Nango/commit/080d38c447ba0a5c63f47187e5d09fa006b4c024)) by @GavinZha0


### Bug Fixes

* **mcp:** harden V2 task client, bound poll history, and refine test inspector UX ([3c21abe](https://github.com/GavinZha0/Nango/commit/3c21abedc0e08249720a27b28292563a8ed381ad)) by @GavinZha0
* **package:** build warning and update dependencies ([5874ae6](https://github.com/GavinZha0/Nango/commit/5874ae6b766f1201d21060b43067e85d67c0d54f)) by @GavinZha0

## [0.30.1](https://github.com/GavinZha0/Nango/compare/v0.30.0...v0.30.1) (2026-11-05)


### Bug Fixes

* **mcp:** capability issue ([6c85916](https://github.com/GavinZha0/Nango/commit/6c859168f4ae1f66624deac923be384afb1f30f1)) by @GavinZha0
* **mcp:** task list ([8cae145](https://github.com/GavinZha0/Nango/commit/8cae14513d6c02c2192d8d0297967768329f906f)) by @GavinZha0

## [0.30.0](https://github.com/GavinZha0/Nango/compare/v0.29.0...v0.30.0) (2026-11-05)


### Features

* **mcp:** SDK v2 upgrade with version negotiation and expanded capabilities ([99c5fc8](https://github.com/GavinZha0/Nango/commit/99c5fc806da7bf2dd17c1c2b99e814d90e779711)) by @GavinZha0

## [0.29.0](https://github.com/GavinZha0/Nango/compare/v0.28.0...v0.29.0) (2026-10-30)


### Features

* **host-files:** add download_file tool with SSRF guard and create_folder ([c245e3e](https://github.com/GavinZha0/Nango/commit/c245e3e23e62e91075c4874de4173e6e37b9c981)) by @GavinZha0
* **host-files:** add edit_file and enhance read_file/write_file ([c0173d5](https://github.com/GavinZha0/Nango/commit/c0173d59f7e9e6c2ea3dd7b186ac6ba997a24c19)) by @GavinZha0
* **kb:** add LLM-wiki knowledge base with progressive disclosure ([f869140](https://github.com/GavinZha0/Nango/commit/f869140b68c002d88f69f8919fdc3a368861cc6e)) by @GavinZha0
* **kb:** dialog-free folder import gated on a published description ([240de28](https://github.com/GavinZha0/Nango/commit/240de28b94c8b8249f9c2a9281bfacf00c50f070)) by @GavinZha0


### Bug Fixes

* **kb:** close runtime visibility leak for private collections ([4c68362](https://github.com/GavinZha0/Nango/commit/4c683623e7633e9c6ec58c8d243d4f4ead0afbe1)) by @GavinZha0
* **kb:** floor read_max_bytes at 1 byte and add bind-time visibility gate ([a20e565](https://github.com/GavinZha0/Nango/commit/a20e565699306ce9a440b0208ff979b13b212418)) by @GavinZha0
* **kb:** resolve save deadlock, race conditions, and performance issues ([f944ef2](https://github.com/GavinZha0/Nango/commit/f944ef2b9c92a591c22a8ee0b43aa574ec43d288)) by @GavinZha0

## [0.28.0](https://github.com/GavinZha0/Nango/compare/v0.27.0...v0.28.0) (2026-10-23)


### Features

* **host-files:** add read_file/write_file tools with jail-confined host directory access ([4c7d04d](https://github.com/GavinZha0/Nango/commit/4c7d04dd403acd40f000165fa766e7c31239de99)) by @GavinZha0
* **web-search:** add report flag to distinguish user-facing vs intermediate searches ([5cbfcf9](https://github.com/GavinZha0/Nango/commit/5cbfcf90ca7ba87f07417aef43964cd4bb4519d7)) by @GavinZha0
* **web-search:** add SearXNG provider with local-first priority ([df2506e](https://github.com/GavinZha0/Nango/commit/df2506e54bc71cca55dcc03c7b1637f63b489382)) by @GavinZha0


### Bug Fixes

* **skills:** import is blacked because of __pycache__ ([00cce14](https://github.com/GavinZha0/Nango/commit/00cce147b24b53fa5e77b1b55bd8298996e249c6)) by @GavinZha0
* **skills:** syncup issue when skill is deleted ([5b73c8e](https://github.com/GavinZha0/Nango/commit/5b73c8ee46b17cee4f26f3bf3683b5fbde021ffd)) by @GavinZha0

## [0.27.0](https://github.com/GavinZha0/Nango/compare/v0.26.2...v0.27.0) (2026-10-18)


### Features

* **skills:** add full file editor with inline text editing and tree actions ([1804bc4](https://github.com/GavinZha0/Nango/commit/1804bc4626189f121a81ff13769e440e8dfd0f6e)) by @GavinZha0
* **skills:** add import file policy with allowlist and validation ([bbeabf9](https://github.com/GavinZha0/Nango/commit/bbeabf9645d12f5d5efd17d5debfcc0bc2d3eb84)) by @GavinZha0
* **skills:** add run_skill_script_on_ssh for SSH-targeted scripts ([9248f2a](https://github.com/GavinZha0/Nango/commit/9248f2aff2047f206d8db5caf4e10c61b54191d6)) by @GavinZha0
* **skills:** add run_skill_sql_script for declared SQL files ([dd135e2](https://github.com/GavinZha0/Nango/commit/dd135e205ef5e041b7d8f6df99d285e83b387dcb)) by @GavinZha0
* **skills:** remove folder name restrictions and add file preview support ([bfaaceb](https://github.com/GavinZha0/Nango/commit/bfaaceb600ec7fdc2a0985090c93bdc5f41348f7)) by @GavinZha0

## [0.26.2](https://github.com/GavinZha0/Nango/compare/v0.26.1...v0.26.2) (2026-10-10)


### Bug Fixes

* **testing:** harden test execution, assertion engines, and persistence integrity ([5068b9e](https://github.com/GavinZha0/Nango/commit/5068b9eababe4bf25deaa552e15f2352601b7a95)) by @GavinZha0
* **testing:** resolve nested wildcard truncation and eval scope controls ([60c405e](https://github.com/GavinZha0/Nango/commit/60c405ea5486e53b04a1bb4fcbf62d6d26b42535)) by @GavinZha0

## [0.26.1](https://github.com/GavinZha0/Nango/compare/v0.26.0...v0.26.1) (2026-10-05)


### Bug Fixes

* resolve multiple evaluation and verification subsystem bugs ([8a9d240](https://github.com/GavinZha0/Nango/commit/8a9d240149ecbe8f08ba73f878908782ef007774)) by @GavinZha0

## [0.26.0](https://github.com/GavinZha0/Nango/compare/v0.25.1...v0.26.0) (2026-10-04)


### Features

* **assertions:** support text_match assertions and re-enable jsonpath/js for eval ([fddfd3d](https://github.com/GavinZha0/Nango/commit/fddfd3d3abd93cb99a3aa0f36c3f95f984d43322)) by @GavinZha0
* **assertions:** support wildcard array evaluation, _meta preservatio ([5c2c8c1](https://github.com/GavinZha0/Nango/commit/5c2c8c1888220fd8ac982e8071ad2992108c9c3f)) by @GavinZha0
* **credentials:** custom api key headers, safe patch merge, and placeholder display ([6d4e7b6](https://github.com/GavinZha0/Nango/commit/6d4e7b69386c4e01e42c1a35281faaa232e88ece)) by @GavinZha0
* **eval/verification:** refine assertion verdicts, tool execution UI, and metrics assertions ([f7c5475](https://github.com/GavinZha0/Nango/commit/f7c5475c14c669eeba5cbe632394d32253ab486a)) by @GavinZha0
* **eval/web-auto:** decouple phases, add execution timer, and polish UI ([ec73706](https://github.com/GavinZha0/Nango/commit/ec73706c1c71e1a5716e71074cb9c411031b4d41)) by @GavinZha0
* **eval:** enhance evaluation suite timeout, tool call audit, and assertion robustness ([6f70a7c](https://github.com/GavinZha0/Nango/commit/6f70a7c432ea06f993ef695e1a6165afeeba5cfd)) by @GavinZha0
* **eval:** modernize evaluation subsystem with unified assertions ([adfaf68](https://github.com/GavinZha0/Nango/commit/adfaf68069ca7cab12453ea21e02ee2ba0947d16)) by @GavinZha0
* **evaluation:** 3-digit prefix of case for ordered execution ([1de5f2b](https://github.com/GavinZha0/Nango/commit/1de5f2b1a206e76c3eb9ec6024053bdbc854058a)) by @GavinZha0
* **testing:** unify bingdings of output ([c4c25f8](https://github.com/GavinZha0/Nango/commit/c4c25f8665fb2e4792178f26d1b192fbb44e5771)) by @GavinZha0
* **trace:** add tool call stats, state sharing, and progressive disclosure ([dcc1191](https://github.com/GavinZha0/Nango/commit/dcc1191782368a12bc42bbe790b9f9677f2f5939)) by @GavinZha0
* **verification:** tool timeout, assertion validation, and error classification ([fae76d1](https://github.com/GavinZha0/Nango/commit/fae76d1d5c1442bc567e68ee70d0bada827b9714)) by @GavinZha0
* **web-auto:** cross-case variable referencing and shared suite context ([0cec55a](https://github.com/GavinZha0/Nango/commit/0cec55a6eeb63888014c2e8945b6f706f95bc83b)) by @GavinZha0
* **web-auto:** execution timeout, metric assertions, and editor UX improvements ([fc9c23c](https://github.com/GavinZha0/Nango/commit/fc9c23c3e26ffcdabaacec71d799f5ae2ff43e9b)) by @GavinZha0
* **workflow:** implement Phase 0 groundwork and review hardening ([8b5f640](https://github.com/GavinZha0/Nango/commit/8b5f6403f3924e62fb7978f71fd33b753fcd2fd9)) by @GavinZha0


### Bug Fixes

* **e2e:** fix auth setup race conditions and update copilotkit to 1.77.0 ([f1c6990](https://github.com/GavinZha0/Nango/commit/f1c69902a889679133a48f7d43dc869c42d66211)) by @GavinZha0
* **evaluatiion:** visibility issue of target agent ([4afd5cd](https://github.com/GavinZha0/Nango/commit/4afd5cd604223553daf8b1234416c46a84d2492b)) by @GavinZha0
* **web-auto:** page issue ([f1590f9](https://github.com/GavinZha0/Nango/commit/f1590f9c5baac03a1ccd431b34c43a9f339cd961)) by @GavinZha0
* **workflow:** harden sandbox params, bounded audit events, and pruning guard ([e75493a](https://github.com/GavinZha0/Nango/commit/e75493ab4f632e71d1f16a4d6af1a7ec5f61180f)) by @GavinZha0

## [0.25.1](https://github.com/GavinZha0/Nango/compare/v0.25.0...v0.25.1) (2026-09-29)


### Bug Fixes

* **artifacts:** preserve multi-run event order and optimize header toggles ([5ade198](https://github.com/GavinZha0/Nango/commit/5ade198f12d8a08df1c352c813916d6a3beef03d)) by @GavinZha0
* **bento:** harden chart normalization and migrate PPT to Slides ([8ac3a5e](https://github.com/GavinZha0/Nango/commit/8ac3a5eb50d61348996afa05151f4438ca6e9cf4)) by @GavinZha0
* **testing:** harden zod schemas against empty string validation crashes ([3a2d629](https://github.com/GavinZha0/Nango/commit/3a2d6292272ac649b9905de00b37616bd7e12d7a)) by @GavinZha0

## [0.25.0](https://github.com/GavinZha0/Nango/compare/v0.24.0...v0.25.0) (2026-09-25)


### Features

* **agent:** Bento slides generation/displaying/ssaving ([48c4f00](https://github.com/GavinZha0/Nango/commit/48c4f00bfd26b7cc450b01017d3dd22300d14792)) by @GavinZha0
* **agent:** support to append slides ([041ad5c](https://github.com/GavinZha0/Nango/commit/041ad5c6d5e169ddeec44b464e1043c53bcfae95)) by @GavinZha0
* **outcomes:** harden bento slides replay and pending edits buffering ([a51b262](https://github.com/GavinZha0/Nango/commit/a51b2625f0c1a3865629a72f12b01627a85fe32a)) by @GavinZha0
* **outcomes:** implement partial bento slide editing and state machine ([1bfc742](https://github.com/GavinZha0/Nango/commit/1bfc74244aadf1cc5cc88c25663e07c1e01df822)) by @GavinZha0


### Bug Fixes

* **migration:** 0004 verification issue ([65bce1f](https://github.com/GavinZha0/Nango/commit/65bce1f343e2446bbecfb02ecb10917ef424d587)) by @GavinZha0

## [0.24.0](https://github.com/GavinZha0/Nango/compare/v0.23.0...v0.24.0) (2026-09-18)


### Features

* **tools:** introduce universal server-side repeat_tool for interval execution and polling ([3fdcaa8](https://github.com/GavinZha0/Nango/commit/3fdcaa8f81251aab0f59ec5abd6b2298beeba1a3)) by @GavinZha0
* **verification:** refactor to group-suite-case architecture and tool prefix rules ([8250df7](https://github.com/GavinZha0/Nango/commit/8250df716460d6edbb0e697d40445303a0bd302d)) by @GavinZha0


### Bug Fixes

* **guardrail:** UNTRUSTED_SOURCE_DATA issue of tool ([da7cf64](https://github.com/GavinZha0/Nango/commit/da7cf643d0656962dea3c3ce980fe38b9d44bef1)) by @GavinZha0
* **repeater:** resolve loop detection false positives and refine execution controls ([e0b48a8](https://github.com/GavinZha0/Nango/commit/e0b48a81f5ab5e1976e73cce7e8023e4855fb953)) by @GavinZha0

## [0.23.0](https://github.com/GavinZha0/Nango/compare/v0.22.0...v0.23.0) (2026-09-17)


### Features

* **credential:** add service type filter bar and streamline credential form dialog ([6e25f23](https://github.com/GavinZha0/Nango/commit/6e25f237e66f4fec1c84733cf1162429bf0c83ec)) by @GavinZha0
* **mcp:** add server grouping and collapsible sidebar ([5562e4d](https://github.com/GavinZha0/Nango/commit/5562e4d62a9da08d30654293e4d70a529863182d)) by @GavinZha0
* **mcp:** support compact group prefix and alphabetical sort across UI ([f33003b](https://github.com/GavinZha0/Nango/commit/f33003bea2762319fe9aeba18c5c10067ff6d917)) by @GavinZha0


### Bug Fixes

* parameter issue of tool get_mcp_tool_schema ([87eb25b](https://github.com/GavinZha0/Nango/commit/87eb25bc026c7fdae711f9390698368b57c688f6)) by @GavinZha0

## [0.22.0](https://github.com/GavinZha0/Nango/compare/v0.21.0...v0.22.0) (2026-09-13)


### Features

* **chat:** keep reasoning card collapsed by default with live elapsed seconds ([5cbf3e8](https://github.com/GavinZha0/Nango/commit/5cbf3e8f88593e30391f25464c24997a93b53bdf)) by @GavinZha0
* **chat:** replace sticky chat error banner with in-stream activity error cards ([9566038](https://github.com/GavinZha0/Nango/commit/956603850ff2938223cb4fa915f3606514c8e503)) by @GavinZha0
* **chat:** replace sticky chat error banner with in-stream activity error cards ([fd791f8](https://github.com/GavinZha0/Nango/commit/fd791f8d7de0bc9f9fcd4d026c6a444ff3388d2f)) by @GavinZha0
* **verification:** save test cases to Drafts suite with 3-digit prefix auto-increment ([29b2f74](https://github.com/GavinZha0/Nango/commit/29b2f7427344800bff456885c2918ab6ff602318)) by @GavinZha0


### Bug Fixes

* backend agent exception due to credential ([0cbd498](https://github.com/GavinZha0/Nango/commit/0cbd4985b0030506684dbb12f3158af13f9ea154)) by @GavinZha0
* Toast possition ([5ff7828](https://github.com/GavinZha0/Nango/commit/5ff78286e40d71ad5ab8fbdce107e9b1fe041263)) by @GavinZha0

## [0.21.0](https://github.com/GavinZha0/Nango/compare/v0.20.1...v0.21.0) (2026-09-12)


### Features

* **testing:** add suite variables and credentials integration ([9360688](https://github.com/GavinZha0/Nango/commit/936068866c6139527f933d4aa0a4784582ff6fbd)) by @GavinZha0
* **verification:** add 3-digit prefix aliasing, output unwrapping and suite isolation ([afdbb68](https://github.com/GavinZha0/Nango/commit/afdbb684f18d942f9389117521e71c54eca1b51d)) by @GavinZha0


### Bug Fixes

* e2e test issues ([f22f7bb](https://github.com/GavinZha0/Nango/commit/f22f7bbbc849acc5076b67c30ee3688b23546d86)) by @GavinZha0
* **testing:** harden suite variables, align validation and expand copilot awareness ([6cc9d5c](https://github.com/GavinZha0/Nango/commit/6cc9d5c15c45da353b79b348db2d3676f64796da)) by @GavinZha0

## [0.20.1](https://github.com/GavinZha0/Nango/compare/v0.20.0...v0.20.1) (2026-09-10)


### Bug Fixes

* timeout issue of backend agent platform ([6361a3d](https://github.com/GavinZha0/Nango/commit/6361a3de8876996ca951ea625ea853ba4522f2d6)) by @GavinZha0

## [0.20.0](https://github.com/GavinZha0/Nango/compare/v0.19.2...v0.20.0) (2026-09-09)


### Features

* **admin:** add table sorting and optimize user/credential management ([a3da99e](https://github.com/GavinZha0/Nango/commit/a3da99e5b91060a3985e39d6b69af2cadff10970)) by @GavinZha0

## [0.19.2](https://github.com/GavinZha0/Nango/compare/v0.19.1...v0.19.2) (2026-09-09)


### Bug Fixes

* page exception when chose external agent to chat ([34ffb00](https://github.com/GavinZha0/Nango/commit/34ffb0071adaa51dbe6ef263ec34a9117692e0f3)) by @GavinZha0

## [0.19.1](https://github.com/GavinZha0/Nango/compare/v0.19.0...v0.19.1) (2026-09-08)


### Bug Fixes

* prompt issue and add UTs ([cd0059c](https://github.com/GavinZha0/Nango/commit/cd0059cc9bcc7d200422ba1a655c9ed0b3637404)) by @GavinZha0
* prompts issues of auto test ([9bc391a](https://github.com/GavinZha0/Nango/commit/9bc391ab1a64e7a68d3bd5d26e57ffc6d97919a4)) by @GavinZha0
* **testing:** close RBAC gaps F3-F9, unmount delete tool, sync docs ([06fe3f1](https://github.com/GavinZha0/Nango/commit/06fe3f1eb50e0beda86451f95aaf63b7675d7eca)) by @GavinZha0
* **testing:** eliminate tool schema oneOf and harmonize tester bindings ([78f6bad](https://github.com/GavinZha0/Nango/commit/78f6bad0c4696543c4b1be98895e50ef7c130d43)) by @GavinZha0
* **testing:** harden assertion sandbox, detach verification suites from MCP server ([4e7ac43](https://github.com/GavinZha0/Nango/commit/4e7ac431e8d1ee58bd4590dbd0d71c953684946a)) by @GavinZha0

## [0.19.0](https://github.com/GavinZha0/Nango/compare/v0.18.0...v0.19.0) (2026-09-04)


### Features

* new agent role Tester for auto-test ([a7a4b47](https://github.com/GavinZha0/Nango/commit/a7a4b4785cfb5f2295bc89719e57a94299dca7aa)) by @GavinZha0
* **testing:** add full-lifecycle tools and system prompt for tester role ([827e749](https://github.com/GavinZha0/Nango/commit/827e749e38d91021cadfabf5a52fa22299dc8291)) by @GavinZha0
* **testing:** add get_assertion_schema tool for universal assertions ([550f69d](https://github.com/GavinZha0/Nango/commit/550f69dbd0c90b6ac3f600304a959a4702175469)) by @GavinZha0
* **testing:** add spec inspection tools and real-time mutation refresh ([85fb46e](https://github.com/GavinZha0/Nango/commit/85fb46e02d99513b80d45515592bdafbd2fd08ec)) by @GavinZha0
* **testing:** harden tester copilot, prompt decoupling, and rbac isolation ([ab26415](https://github.com/GavinZha0/Nango/commit/ab26415a2c2a6777ae09c37ed00c2ba0242f2fdb)) by @GavinZha0


### Bug Fixes

* **testing:** align tester tools with orchestrators and unify category schemas ([fe05dac](https://github.com/GavinZha0/Nango/commit/fe05dac2705733c47b56dd4ed9d1bab557df9c28)) by @GavinZha0
* **testing:** fix false-green verdicts, skipped assertions, and 1:1 index alignment ([d284981](https://github.com/GavinZha0/Nango/commit/d284981b61621b4d266f473772eeca85d190d3dd)) by @GavinZha0
* **testing:** harden tester rbac, fix agent visibility and state sync ([96fc936](https://github.com/GavinZha0/Nango/commit/96fc936140cd32acf3a3ff9417355b59b2107f18)) by @GavinZha0

## [0.18.0](https://github.com/GavinZha0/Nango/compare/v0.17.0...v0.18.0) (2026-09-02)


### Features

* **evaluation:** modernize atomic llm_judge assertions, scoring model & verdicts UI ([12495e0](https://github.com/GavinZha0/Nango/commit/12495e0b2b0384e30f5a8765ff443c931ad9bd6b)) by @GavinZha0
* **verification:** optimize suite editor UI, unify assertions subsystem & support negative testing ([1e5dac5](https://github.com/GavinZha0/Nango/commit/1e5dac5fc434006f722cc34031db78bb646b0213)) by @GavinZha0
* **web-auto:** align LLM judge prompt, scoring gating, and verdicts UI ([79617f9](https://github.com/GavinZha0/Nango/commit/79617f93a517be2dac991d9e5a7127d21ba1e2f4)) by @GavinZha0


### Bug Fixes

* variable issue of LLM judge ([c5c1c66](https://github.com/GavinZha0/Nango/commit/c5c1c66bc8483bbaa70f3206cad1519e28489468)) by @GavinZha0

## [0.17.0](https://github.com/GavinZha0/Nango/compare/v0.16.0...v0.17.0) (2026-08-30)


### Features

* **agent:** support delegated page snapshot and fix delegation error handling ([bdc4a8d](https://github.com/GavinZha0/Nango/commit/bdc4a8d8f78e3fd63ac48d2803b6ddc585924cdb)) by @GavinZha0
* **assertions:** unify assertion subsystem and 3-column UI across test modules ([fff3916](https://github.com/GavinZha0/Nango/commit/fff3916ad074b9dda4aeac0b910a1c89c6f84fc0)) by @GavinZha0
* standardize layout, UI styling, and execution mechanics across test subsystems ([b0f375d](https://github.com/GavinZha0/Nango/commit/b0f375d039a492865d222d523fcfea92fd1bcbd9)) by @GavinZha0


### Bug Fixes

* permission issue, certification issue and name issue ([2cb349f](https://github.com/GavinZha0/Nango/commit/2cb349f4211cc4373a5a16a0d147b148eab92a03)) by @GavinZha0

## [0.16.0](https://github.com/GavinZha0/Nango/compare/v0.15.0...v0.16.0) (2026-08-24)


### Features

* add shared storage streaming, solidify artifact snapshots, and fix mcp tool resolution ([521f0ec](https://github.com/GavinZha0/Nango/commit/521f0ecdc796535fa5db2a19f1ec3aefb554e88c)) by @GavinZha0
* **copilot:** implement read-write symmetry and self-describing schema across 9 core modules ([57f087d](https://github.com/GavinZha0/Nango/commit/57f087d9330fe9aa4120947c9bf728ae826218a4)) by @GavinZha0

## [0.15.0](https://github.com/GavinZha0/Nango/compare/v0.14.0...v0.15.0) (2026-08-23)


### Features

* add Web Auto image extraction ([c1d1ed2](https://github.com/GavinZha0/Nango/commit/c1d1ed200665803c2a4c46cd679dd3d5edb24b18)) by @GavinZha0
* add Web Auto subsystem for Playwright automation testing ([425d9bb](https://github.com/GavinZha0/Nango/commit/425d9bb356268317d3c5ef9f405ff88a8e184774)) by @GavinZha0
* **mcp:** support image outcomes, artifact saving, history replay and execution timeout ([1763058](https://github.com/GavinZha0/Nango/commit/176305851d2e78052fd593213d8915d323df3d7a)) by @GavinZha0

## [0.14.0](https://github.com/GavinZha0/Nango/compare/v0.13.0...v0.14.0) (2026-08-18)


### Features

* **artifact:** implement filter panel, session persistence & header UI ([f03bf76](https://github.com/GavinZha0/Nango/commit/f03bf761b5141bfedaf0a16c6249d093114b78d9)) by @GavinZha0
* comprehensive workflow UX and backend improvements ([623dff2](https://github.com/GavinZha0/Nango/commit/623dff246317108514c7e77968d841363475da36)) by @GavinZha0


### Bug Fixes

* agent stop issue ([478f921](https://github.com/GavinZha0/Nango/commit/478f9213702da3b47bdc3007f8e3a8d323f19171)) by @GavinZha0
* improve code output parsing, artifact refresh cache bypass, and chat UI stability ([ea46b8d](https://github.com/GavinZha0/Nango/commit/ea46b8d369ee8a1e174cee9916c7973058e20ac5)) by @GavinZha0

## [0.13.0](https://github.com/GavinZha0/Nango/compare/v0.12.0...v0.13.0) (2026-08-09)


### Features

* **data-sources:** restore embedded @duckdb/node-api & simplify cache layout ([cd0f218](https://github.com/GavinZha0/Nango/commit/cd0f218416580204fe2c939879b38423351042f1)) by @GavinZha0

## [0.12.0](https://github.com/GavinZha0/Nango/compare/v0.11.0...v0.12.0) (2026-08-09)


### Features

* extract duckdb to standalone engine service and setup CI workflow ([81c460f](https://github.com/GavinZha0/Nango/commit/81c460f34c71fc75da4ae6a48667eb1841b05a93)) by @GavinZha0
* **sandbox:** add WASM AST static syntax and undefined symbol scan ([cc1d29e](https://github.com/GavinZha0/Nango/commit/cc1d29eb889d201dbcd4d6eb98c2e7c2da4ada71)) by @GavinZha0
* **sandbox:** integrate dify-sandbox, replace local-docker ([0f49d0e](https://github.com/GavinZha0/Nango/commit/0f49d0e883080731e97bfdc57d7a78e3dfdb9d2c)) by @GavinZha0
* UI enhancements and bug fixes ([6eb7501](https://github.com/GavinZha0/Nango/commit/6eb75014717c2026caa30aba8d3cf3ffd16918b1)) by @GavinZha0
* **voice:** add Edge TTS and Kokoro providers, remove Deepgram and ElevenLabs ([3881c77](https://github.com/GavinZha0/Nango/commit/3881c7752462c2c7a0c0a6883a1d0a0776f2833e)) by @GavinZha0


### Bug Fixes

* shared data dir in sandbox (./tmp/data/, read only) ([15e3c5a](https://github.com/GavinZha0/Nango/commit/15e3c5ac49e9b3290dd5747023f65d61025ddb42)) by @GavinZha0
* VAD issue and dev issue ([530d7b5](https://github.com/GavinZha0/Nango/commit/530d7b589017ae78080bd8bfdd363fc583472bc8)) by @GavinZha0

## [0.11.0](https://github.com/GavinZha0/Nango/compare/v0.10.1...v0.11.0) (2026-08-05)


### Features

* add decoupled security interception audit log table ([f1f6e34](https://github.com/GavinZha0/Nango/commit/f1f6e34dd8f897f64d9d3c805b8bbd657577e24d)) by @GavinZha0
* add guardrails admin control plane UI with 15-node pipeline visualizer ([bf4dd3c](https://github.com/GavinZha0/Nango/commit/bf4dd3cd34002c5063f1323f44eb717aa651342e)) by @GavinZha0
* complete agent middleware pipeline with MCP tool unification ([ba338e6](https://github.com/GavinZha0/Nango/commit/ba338e654abac23733591dbb43c8be0e29c825be)) by @GavinZha0
* implement agent middleware pipeline and fix critical security bugs ([ecdd2ab](https://github.com/GavinZha0/Nango/commit/ecdd2abfcbdda20cf6f90dabe379aaaac6dfc115)) by @GavinZha0
* implement comprehensive telemetry logging and fix UI metrics aggregation ([eede7b1](https://github.com/GavinZha0/Nango/commit/eede7b15f6a34332bb1abd2f36112b71a4beba48)) by @GavinZha0
* implement content & output guardrails middleware ([40f7f76](https://github.com/GavinZha0/Nango/commit/40f7f768eb45a7e42bde48bde87975d28c02fcb2)) by @GavinZha0
* migrate to VAD-driven HTTP architecture and integrate SenseVoice ASR ([2ba5551](https://github.com/GavinZha0/Nango/commit/2ba5551f608263014e05629004efce7dec0a832f)) by @GavinZha0


### Bug Fixes

* resolve guardrails UI bugs and type inconsistencies ([d7b7597](https://github.com/GavinZha0/Nango/commit/d7b759703c72ef2a49b255d8acad7b1a763b20d2)) by @GavinZha0

## [0.10.1](https://github.com/GavinZha0/Nango/compare/v0.10.0...v0.10.1) (2026-07-19)


### Bug Fixes

* polish HITL edge cases and constraints ([4cbcccc](https://github.com/GavinZha0/Nango/commit/4cbccccb6fdd2afae065a156393c4b7d6cb973c9)) by @GavinZha0

## [0.10.0](https://github.com/GavinZha0/Nango/compare/v0.9.0...v0.10.0) (2026-07-19)


### Features

* add error reporting for external agent fetch failures ([baf7cbb](https://github.com/GavinZha0/Nango/commit/baf7cbb3111495b4447f768864e9fc9ba7a11319)) by @GavinZha0
* human in the loop ([244aeef](https://github.com/GavinZha0/Nango/commit/244aeefc57acd2e212e4b4c3661c1bc42f3a071f)) by @GavinZha0


### Bug Fixes

* agents sorting issue ([c855359](https://github.com/GavinZha0/Nango/commit/c8553593bc55c909e0abbf7b1b5994f000089b3a)) by @GavinZha0
* chart id issue ([e7cfd34](https://github.com/GavinZha0/Nango/commit/e7cfd3488e5b93b323aec2c819a4de6a724f389e)) by @GavinZha0
* improve error handling for HTML and chart tool failures ([30bb37d](https://github.com/GavinZha0/Nango/commit/30bb37dfe87f012ffa5746bdc99ee32235acf0bb)) by @GavinZha0
* numeric-aware alphabetical sorting issue of panels and run execution ([dbef6c4](https://github.com/GavinZha0/Nango/commit/dbef6c4f4d2dcac969878da7586d34ba0b325742)) by @GavinZha0

## [0.9.0](https://github.com/GavinZha0/Nango/compare/v0.8.0...v0.9.0) (2026-07-16)


### Features

* implement case ownership and fine-grained deletion gates ([6023670](https://github.com/GavinZha0/Nango/commit/6023670248c0fae6c54e4d3f813b300dcdefcdd7)) by @GavinZha0


### Bug Fixes

* user creation issue ([0849ed4](https://github.com/GavinZha0/Nango/commit/0849ed473b218c82dc7d921810a26b210e3618cd)) by @GavinZha0

## [0.8.0](https://github.com/GavinZha0/Nango/compare/v0.7.4...v0.8.0) (2026-07-16)


### Features

* add dynamic variable generation and cross-tool case context to verification ([e978d10](https://github.com/GavinZha0/Nango/commit/e978d1095d416d07f6da8028b19e30ea28524b9b)) by @GavinZha0
* reorganize verification cases into suite-based structure with cross-tool support ([3bd3d79](https://github.com/GavinZha0/Nango/commit/3bd3d79dddfe130aec7ba2b97caa383b058bc33e)) by @GavinZha0


### Bug Fixes

* node issue of workflow ([6855849](https://github.com/GavinZha0/Nango/commit/6855849585d3aba0c7579e30e8c4d86eaf7d2369)) by @GavinZha0

## [0.7.4](https://github.com/GavinZha0/Nango/compare/v0.7.3...v0.7.4) (2026-07-13)


### Bug Fixes

* html display issue ([bee7d01](https://github.com/GavinZha0/Nango/commit/bee7d01c23e86e11d14dfbd8023c561ae7fce5a0)) by @GavinZha0

## [0.7.3](https://github.com/GavinZha0/Nango/compare/v0.7.2...v0.7.3) (2026-07-12)


### Bug Fixes

* user register and password reset issue ([30f8160](https://github.com/GavinZha0/Nango/commit/30f81609d061a98983c4a2acdbe8a7f43b766482)) by @GavinZha0

## [0.7.2](https://github.com/GavinZha0/Nango/compare/v0.7.1...v0.7.2) (2026-07-12)


### Bug Fixes

* voice credential issue ([ec8f26b](https://github.com/GavinZha0/Nango/commit/ec8f26b76e43b804b9ed23a1704a713924576e71)) by @GavinZha0

## [0.7.1](https://github.com/GavinZha0/Nango/compare/v0.7.0...v0.7.1) (2026-07-11)


### Bug Fixes

* max/min issue of outcomes ([8ece39f](https://github.com/GavinZha0/Nango/commit/8ece39f41c95d7445a2cfb7aec66491fa1faff3c)) by @GavinZha0

## [0.7.0](https://github.com/GavinZha0/Nango/compare/v0.6.4...v0.7.0) (2026-07-11)


### Features

* STT and TTS ([f30d0a8](https://github.com/GavinZha0/Nango/commit/f30d0a8930814c3784de5011c18b07daf62f9878)) by @GavinZha0

## [0.6.4](https://github.com/GavinZha0/Nango/compare/v0.6.3...v0.6.4) (2026-07-09)


### Bug Fixes

* role and visibility issue ([df963f0](https://github.com/GavinZha0/Nango/commit/df963f0f64d3c1c4531320e840e905a2ff95e2f6)) by @GavinZha0

## [0.6.3](https://github.com/GavinZha0/Nango/compare/v0.6.2...v0.6.3) (2026-07-08)


### Bug Fixes

* output issue of chatbot ([98ad438](https://github.com/GavinZha0/Nango/commit/98ad43897efa93e921a9f5d6182e194abf518fe9)) by @GavinZha0

## [0.6.2](https://github.com/GavinZha0/Nango/compare/v0.6.1...v0.6.2) (2026-07-08)


### Bug Fixes

* user role issue ([2d74f9d](https://github.com/GavinZha0/Nango/commit/2d74f9d0ad7ee4326f23e4bc1b389af08dc6217a)) by @GavinZha0
* visibility issue ([4ace808](https://github.com/GavinZha0/Nango/commit/4ace8089ae304ea5cc5b4e59feff3c1adb361c9f)) by @GavinZha0

## [0.6.1](https://github.com/GavinZha0/Nango/compare/v0.6.0...v0.6.1) (2026-07-06)


### Bug Fixes

* json view of verification ([3b7767a](https://github.com/GavinZha0/Nango/commit/3b7767a4a3ab3523549c28209a14f28ac5aec28d)) by @GavinZha0

## [0.6.0](https://github.com/GavinZha0/Nango/compare/v0.5.0...v0.6.0) (2026-07-06)


### Features

* display background task's progress as badge on header ([9ff7423](https://github.com/GavinZha0/Nango/commit/9ff7423273ea3804183d6ea15ec9d19d9abfe3d3)) by @GavinZha0


### Bug Fixes

* adding/editing suite/case issues of evaluation ([9379c7a](https://github.com/GavinZha0/Nango/commit/9379c7a1c30ede460ecce1a65da3ca58bfc4d69e)) by @GavinZha0

## [0.5.0](https://github.com/GavinZha0/Nango/compare/v0.4.2...v0.5.0) (2026-07-03)


### Features

* evaluation history ([d2fe205](https://github.com/GavinZha0/Nango/commit/d2fe2050ac42b7c53f8e9560f0ca4b8f31ede36c)) by @GavinZha0


### Bug Fixes

* eval criteria ([d6b834d](https://github.com/GavinZha0/Nango/commit/d6b834d7bc0b11bc110a617d3c3ba8c5862e1d75)) by @GavinZha0

## [0.4.2](https://github.com/GavinZha0/Nango/compare/v0.4.1...v0.4.2) (2026-07-02)


### Bug Fixes

* limitition of mcp response ([00de7e9](https://github.com/GavinZha0/Nango/commit/00de7e9b4572fac5d21369deb8c4a1ef04d0d43f)) by @GavinZha0
* mcp truncate issue and evaluation issue ([dceb3da](https://github.com/GavinZha0/Nango/commit/dceb3da6d0c47d5e3cf9c313bab930a04dfa8fac)) by @GavinZha0

## [0.4.1](https://github.com/GavinZha0/Nango/compare/v0.4.0...v0.4.1) (2026-06-29)


### Bug Fixes

* evaluation issue ([0845d60](https://github.com/GavinZha0/Nango/commit/0845d60c86dcc1367ecc81ee6455070062b9f203)) by @GavinZha0
* issues of Verfication/Evaluation ([198885a](https://github.com/GavinZha0/Nango/commit/198885af78bbd0110428398ecf24a622f74e3d2d)) by @GavinZha0

## [0.4.0](https://github.com/GavinZha0/Nango/compare/v0.3.3...v0.4.0) (2026-06-28)


### Features

* html generation and calendar extraction ([82d6cdf](https://github.com/GavinZha0/Nango/commit/82d6cdf9d72e6ec1a6edd1946770513af770c08e)) by @GavinZha0


### Bug Fixes

* chatbot displaying ([c491c76](https://github.com/GavinZha0/Nango/commit/c491c76cba9f11e32316d5ec0d485a9dd741d37c)) by @GavinZha0
* snapshot of mcp test ([f30e189](https://github.com/GavinZha0/Nango/commit/f30e189429e2a3b9fa686f7a4bff1c65f138c8fb)) by @GavinZha0
* state sharing issue ([825516c](https://github.com/GavinZha0/Nango/commit/825516c380c924ca879f33ce7a95978e19addb0f)) by @GavinZha0

## [0.3.3](https://github.com/GavinZha0/Nango/compare/v0.3.2...v0.3.3) (2026-06-26)


### Bug Fixes

* agent roles display and shared state ([e40c802](https://github.com/GavinZha0/Nango/commit/e40c802c28140fee04138308d1a97402389ad96f)) by @GavinZha0
* e2e test ([4c464d7](https://github.com/GavinZha0/Nango/commit/4c464d737dbeb1ca1b67aba516dd4628e444dae0)) by @GavinZha0
* workflow issue ([bff5bb5](https://github.com/GavinZha0/Nango/commit/bff5bb5117d946796a3ab9a1450322954df1ee7e)) by @GavinZha0

## [0.3.2](https://github.com/GavinZha0/Nango/compare/v0.3.1...v0.3.2) (2026-06-19)


### Bug Fixes

* evaluation bugs ([508e962](https://github.com/GavinZha0/Nango/commit/508e9620d53b9351780d095b4ec760289e13e354)) by @GavinZha0

## [0.3.1](https://github.com/GavinZha0/Nango/compare/v0.3.0...v0.3.1) (2026-06-18)


### Bug Fixes

* evaluation entry ([d138255](https://github.com/GavinZha0/Nango/commit/d13825561498d46276ec7da45743df3922be6479)) by @GavinZha0

## [0.3.0](https://github.com/GavinZha0/Nango/compare/v0.2.0...v0.3.0) (2026-06-18)


### Features

* add login tracking, improve profile page, fix backend agent chat ([a91010d](https://github.com/GavinZha0/Nango/commit/a91010dd7cc781abf20701e380d6925d354fc962)) by @GavinZha0
* agent evaluation ([81fe6f3](https://github.com/GavinZha0/Nango/commit/81fe6f323b0c618f67cb8adc348f289277db162d)) by @GavinZha0
* shared state ([052358f](https://github.com/GavinZha0/Nango/commit/052358f98fc7171ade4fef8a73c21eec4024b2f4)) by @GavinZha0

## Changelog

All notable changes to this project will be documented in this file.

This file is maintained automatically by
[Release Please](https://github.com/googleapis/release-please) — please
do not edit it by hand. Entries are generated from
[Conventional Commits](https://www.conventionalcommits.org/) merged into
`main`.
