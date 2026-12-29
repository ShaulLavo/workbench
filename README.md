# @shaulavo/workbench

MIT React 19 workbench UI library with a layout shell, icons, file tree, Ghostty terminal, live preview, and Singapore editor.

## Install

```bash
bun add @shaulavo/workbench react react-dom @base-ui/react
```

Install additional peers for the subpaths you import, including `@dnd-kit/*`, `ghostty-webgpu`, and `@singapore-editor/*` (`./editor/composer` requires `@singapore-editor/core`, `@singapore-editor/highlighting`, `@singapore-editor/markdown`, and `@singapore-editor/react`).

## Usage

```tsx
import '@shaulavo/workbench/reset.css'
import { TitleBar, ToolPane, WorkbenchShell } from '@shaulavo/workbench'
import './workbench.css'

export const App = () => (
  <WorkbenchShell theme='custom' colorScheme='dark' titleBar={<TitleBar leading='Workspace' />}>
    <ToolPane title='Files' />
  </WorkbenchShell>
)
```

React entries import styles in `@layer workbench` with default light and dark `--wb-*` custom properties. Setting `theme` on `WorkbenchShell` writes `data-wb-theme` for host-owned CSS. Tailwind v4 hosts import `@shaulavo/workbench/layers.css` before `tailwindcss`, then `@shaulavo/workbench/tailwind.css` for token utilities.

```css
[data-wb-theme='custom'] {
  --wb-accent: #a78bfa;
}
```

## Resizable panes

Editor groups and side-by-side diffs have draggable separators. For another pair of views, use
`<SplitPane label="Resize preview" first={source} second={preview} />`. Set `axis="vertical"`
to stack the views. Omit `second` to hide the preview without unmounting the source.

For a DOM host, import `createSplitPane` from `@shaulavo/workbench/split`. Append
`createSplitPane({ first, second, label: 'Resize preview' })` to the host. Call
`setAxis` on the returned element to change direction. See [split panes](docs/split-panes.md)
for keyboard controls and how to save editor group sizes.

## Language features

Share a [language project](docs/language-projects.md) across editor panes for rename, references, workspace edits with undo and a Problems list. Import it from `@shaulavo/workbench/editor/lsp` and supply a ready Singapore client. The host controls the connection and watches the folder.

## Preparing editor saves

An editor host can supply `prepareSave(documentId, text)` on its document adapter. Return a promise of non-overlapping replacements with `from`, `to` and `text`. Offsets count UTF-16 code units and the end is exclusive. An empty list leaves the buffer unchanged. Reject the promise to stop the write and show the error on the draft.

Workbench applies the edits as one undo step before capturing the save checkpoint. Retry, recreating a deleted file and Keep mine use the same hook. A changed draft cancels the pending result. Preparation runs inside the document queue and path lock, so the hook must finish without waiting for a save or rename of that document. The built-in editor passes its live session to preserve the caret on undo. For a custom save command, pass the initiating view to `persistDocumentDraft(adapter, id, { session })`. Use `persistDocumentDraft(adapter, id, { skipPreparation: true })` for an explicit save of the current text.

A queued save without preparation is cancelled if the buffer changes before the write starts. Workbench handles Ctrl+S and Command+S by default. Hosts that provide a keymap can pass `bindSaveShortcut={false}` to `CodeEditor`, `EditorWorkbench` or `EditorGroupLayout`. Retry and conflict actions still use the same save queue.

## Verification

Run `bun run verify` for pack, lint, typecheck, unit, tree benchmark, and Playwright browser checks. See the [verification skill](.agents/skills/verify-workbench/SKILL.md) for harness commands.
