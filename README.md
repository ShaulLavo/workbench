# @shaulavo/workbench

MIT React 19 workbench UI library with a layout shell, icons, file tree, Ghostty terminal, live preview, and Singapore editor.

## Install

```bash
bun add @shaulavo/workbench react react-dom @base-ui/react
```

Install additional peers for the subpaths you import, including `@dnd-kit/*`, `ghostty-webgpu`, and `@singapore-editor/*` (`./editor/composer` requires `@singapore-editor/core`, `@singapore-editor/highlighting`, `@singapore-editor/markdown`, and `@singapore-editor/react`).

## Usage

```tsx
import "@shaulavo/workbench/reset.css";
import { TitleBar, ToolPane, WorkbenchShell } from "@shaulavo/workbench";
import "./workbench.css";

export const App = () => (
  <WorkbenchShell theme="custom" colorScheme="dark" titleBar={<TitleBar leading="Workspace" />}>
    <ToolPane title="Files" />
  </WorkbenchShell>
);
```

React entries import styles in `@layer workbench` with default light and dark `--wb-*` custom properties. Setting `theme` on `WorkbenchShell` writes `data-wb-theme` for host-owned CSS. Tailwind v4 hosts import `@shaulavo/workbench/layers.css` before `tailwindcss`, then `@shaulavo/workbench/tailwind.css` for token utilities.

```css
[data-wb-theme="custom"] {
  --wb-accent: #a78bfa;
}
```

## Verification

Run `bun run verify` for pack, lint, typecheck, unit, tree benchmark, and Playwright browser checks. See the [verification skill](.agents/skills/verify-workbench/SKILL.md) for harness commands.
