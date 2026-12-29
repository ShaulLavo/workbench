# Workbench repository guidelines

## Mission and license

`ShaulLavo/workbench` is a 100% MIT React 19 workbench UI library (`@shaulavo/workbench`) for browser IDEs and developer tools.

- Workbench's own code and artwork are MIT. Do not copy Pierre-derived source, Apache-2.0 code or artwork, or CC-BY-4.0 code or artwork into this repository. Separately approved, permissively licensed icon inputs remain allowed through `packages/workbench/src/icons/manifest.ts` and `packages/workbench/THIRD_PARTY_NOTICES.txt`.
- Third-party dependencies, including transitive packages and grammars, may use Apache-2.0 if they carry their required notices. TypeScript and Singapore's separately packaged grammars are examples.
- Run `bun run license:check` and `bun run verify:pack` before shipping any package change.
- All hand-written source files are strict TypeScript (`.ts`/`.tsx`). `bun run lint` rejects hand-written `.js`/`.mjs`/`.cjs` files.

## Package architecture

- `@shaulavo/workbench` is a single MIT package with clean subpaths:
  - Headless React-free, CSS-free entries: `./core`, `./tokens`, `./icons/core` (DOM-free), `./tree/model` (DOM-free).
  - React-free DOM entry with split styles: `./split`.
  - Browser React entries with auto-imported CSS: `.`, `./icons`, `./tree`, `./terminal`, `./preview`, `./editor`, `./editor/groups`, `./editor/lsp`, `./editor/composer`, `./editor/diff`.
  - Opt-in CSS exports: `./layers.css`, `./reset.css`, `./tailwind.css`.
- Stylesheets declare `@layer theme, base, components, workbench, utilities, workbench-app;`.
- Shared stateful runtimes (`react`, `react-dom`, `react/jsx-runtime`, `react/compiler-runtime`, `@shaulavo/hotkeys`, `@base-ui/react`, `@singapore-editor/*`, `@dnd-kit/*`, `ghostty-webgpu`) are strictly externalized.

## Code style

- Max nesting depth 3 (guard clauses, early returns, extracted helpers).
- Combine arrays with `.concat(...)`, map iterables with `Array.from(iter, fn)`, use `.toSorted()`/`.toReversed()` on borrowed arrays, widen read-only params to `readonly`.
- Components must be React Compiler clean (`bun run compiler:census`) and `<StrictMode>` idempotent while working identically without `<StrictMode>`.

## Component and hook files

- Give each component its own file. A list can share a file with its row, tab or option. A private helper component of at most 15 lines can stay with its parent.
- Give each hook its own file, separate from components and other hooks.
- Move other top-level functions to a nearby `utils.ts` or `utils/`. Local functions, props types and small constants can stay.
- A feature might have `components/`, `hooks/`, `utils.ts`, `consts.ts`, `types.ts`, `tests/` and an entry file with any name. Use only what the feature needs.
- Apply these rules to new code. When you substantially change a file listed in the baseline, split it in the same PR and shrink the baseline. A one-line fix can stand alone. Preserve behavior, public exports and performance. Check the tree, tab strip and editor for regressions when you split them.

## Verification map

- Run `bun run check` (alias for `bun run gates`) for full build, typecheck, `standards` gates (`source`, `suppressions`, `oxlint`, `structure`, `knip`, `dupes`, `oxfmt`, `actionlint`, `doctor`), license check, React Compiler census, test inventory, and script tests.
- Run `bun run test:unit` for the Vitest unit suite (`packages/workbench`).
- Drive `apps/harness` through `.agents/skills/verify-workbench/SKILL.md` (`bun run verify:browser look --doctor`, `bun run test:browser`).
- Run `bun run verify` before opening a PR. It runs `verify:pack` (packs the release candidate, installs its fixtures from the registry into a fresh directory and prints that directory), then `verify:loopback` with it as `WORKBENCH_PACK_FIXTURES` (the pack check's browser stage, `gates:no-build`, `test:unit:no-build`, `test:browser:run`).
- On the shared build host (Linux with `/work/heavy-runner/current/run.js` installed), every browser entry (the verification server behind the Playwright suite and `verify:browser`, and the pack check's browser stage) refuses to start unless the only visible interface is loopback, and prints the heavy-runner `--net loopback ... -- env` prefix to put in front of your unchanged command. Other jobs' Docker containers change interfaces there, and Chromium then cancels every in-flight request, localhost ones included, with `net::ERR_NETWORK_CHANGED`, which leaves the harness blank. The check does nothing anywhere else. The heavy runner puts `--class browser` jobs in that loopback namespace by default (`--net host` opts out); jobs of other classes that launch browsers, `--class suite` included, still need `--net loopback`. The fixture install needs the registry, so verify there in two steps:

```sh
dir=$(bun /work/heavy-runner/current/run.js --host local --class suite verify-pack -- env bun run --silent verify:pack) &&
  bun /work/heavy-runner/current/run.js --host local --class browser --net loopback verify-loopback -- env WORKBENCH_PACK_FIXTURES="$dir" bun run verify:loopback
```

- Run `bun run bench:tree:gate` separately for tree performance. It compares the checkout against `origin/main` in the same process. Set `BENCH_TREE_BASE_REF` to use another local Git ref.
