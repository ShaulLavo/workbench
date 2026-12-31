import { act, startTransition, StrictMode, Suspense, useState } from 'react'
import {
  isDetachedDocumentId,
  originalDocumentPath,
  type ActivationFocusDecision,
  type DocumentConflict,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupsSnapshot,
  type EditorTabDescriptor,
  type LoadedDocument,
  type LspServerStatus,
  type Subscribable,
} from '../../core/index'
import { WorkbenchPortalProvider } from '../../ui/index'
import {
  createAnchorSelection,
  createEditorBufferSession,
  createEditorViewSession,
  createSelectionSet,
  createStringTextSnapshot,
} from '@singapore-editor/core'
import type {
  Editor,
  EditorInlineReplacementProvider,
  EditorViewSnapshot,
} from '@singapore-editor/dom'
import { find } from '@singapore-editor/find'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildWorkbenchEditorTheme,
  capOverscrollTop,
  clampRestoredScroll,
  CodeEditor,
  createWorkbenchEditorPlugins,
  DEFAULT_MAX_ANALYSIS_BYTES,
  documentFeatureTier,
  EditorTabBar,
  EditorWorkbench,
  languageIdForPath,
  languageLabelForPath,
  type EditorRevealTarget,
} from '../index'
import {
  computeIncrementalUtf8Delta,
  discardDocumentDraft,
  type DraftStoreChangeEvent,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  getOpenDocumentDraftIds,
  isDraftEntryDirty,
  loadDocumentDraft,
  lockDocumentPaths,
  persistDocumentDraft,
  resolveDocumentConflict,
  seedDocumentDraft,
  subscribeDocumentDraft,
  subscribeDraftStore,
  syncDocumentDraftFromDisk,
  trackOpenDocumentDrafts,
  utf8ByteLength,
} from '../utils/draft-store'
import { applyTabPlacement, computeEdgeDropZone, listGroupNodes } from '../groups/index'
import { DiagnosticPeek, diagnosticPeekPlacement, LspStatusBadge } from '../lsp/index'
import {
  createMentionInlineReplacementPlugin,
  findMentionRanges,
  findTriggerAtCursor,
  formatMentionToken,
} from '../composer/index'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount, rerender, rerenderBare, unmountMounted } from '../../tests/mount'

afterEach(() => {
  cleanupMounted()
})

function createEditorDisk(text: string) {
  const conflict = createSubscribable<DocumentConflict | undefined>(undefined)
  let version = 0
  let disk: LoadedDocument | undefined
  const put = (next: string) => {
    disk = { text: next, revision: String(++version), byteLength: utf8ByteLength(next) }
  }
  put(text)

  const adapter = {
    getConflict: () => conflict,
    loadDocument: vi.fn(async () => disk),
    saveDocument: vi.fn<EditorDocumentAdapter['saveDocument']>(async (_id, next, expected) => {
      if (expected !== disk?.revision) {
        return { written: false, currentText: disk?.text, currentRevision: disk?.revision }
      }
      put(next)
      return { written: true, nextRevision: String(version) }
    }),
  }

  return {
    adapter,
    put,
    remove: () => {
      disk = undefined
    },
    disk: () => disk!,
    notify: (documentId: string) => {
      conflict.set({ documentId, diskText: disk?.text, diskRevision: disk?.revision })
    },
  }
}

type DraftEntry = NonNullable<ReturnType<typeof getDocumentDraft>>

function replaceDraft(entry: DraftEntry, text: string): void {
  const snapshot = entry.buffer.getSnapshot()
  entry.buffer.applyText(
    createSelectionSet([createAnchorSelection(snapshot, 0, snapshot.length)]),
    text,
  )
}

/** Seeds "original" from disk, edits the draft to "mine", then lands `theirs` on disk so the draft holds a conflict. */
function createConflictedDraft(theirs: string) {
  const editorDisk = createEditorDisk('original')
  const draft = seedDocumentDraft(editorDisk.adapter, 'a.ts', editorDisk.disk())
  replaceDraft(draft, 'mine')
  editorDisk.put(theirs)
  editorDisk.notify('a.ts')
  return { adapter: editorDisk.adapter, draft, conflict: draft.conflict! }
}

/** An empty edit result, which buffer methods return when they decline a change. */
function declinedBufferEdit(draft: DraftEntry) {
  const selection = createSelectionSet([createAnchorSelection(draft.buffer.getSnapshot(), 0, 0)])
  return draft.buffer.applyEdits(selection, [])
}

function expectDraftStillHoldsMine(draft: DraftEntry, conflict: DocumentConflict): void {
  expect(draft.conflict).toBe(conflict)
  expect(draft.revision).toBe('1')
  expect(draft.buffer.isDirty()).toBe(true)
  expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('mine')
}

async function expectTakeTheirsRetryReloads(
  adapter: ReturnType<typeof createEditorDisk>['adapter'],
  draft: DraftEntry,
  conflict: DocumentConflict,
): Promise<void> {
  await expect(resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs')).resolves.toEqual({
    status: 'reloaded',
  })
  expect(draft.revision).toBe('2')
  expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('theirs')
  expect(draft.conflict).toBeUndefined()
  expect(draft.error).toBeUndefined()
  expect(draft.buffer.isDirty()).toBe(false)
}

describe('@shaulavo/workbench-editor', () => {
  it('resolves language IDs, large-file tiers, overscroll clamping, and responsive plugins', () => {
    expect(languageIdForPath('src/App.tsx')).toBe('tsx')
    expect(languageIdForPath('Dockerfile')).toBe('dockerfile')
    expect(languageIdForPath('README.md')).toBe('markdown')
    expect(languageIdForPath('src/Page.svelte')).toBe('svelte')
    expect(languageIdForPath('src/App.vue')).toBe('html')
    expect(languageIdForPath('setup.sh')).toBe('shellscript')
    expect(languageIdForPath('scripts/init.bash')).toBe('shellscript')
    expect(languageIdForPath('scripts/env.zsh')).toBe('shellscript')
    expect(languageIdForPath('scripts/env.ksh')).toBe('shellscript')
    expect(languageIdForPath('/home/user/.bashrc')).toBe('shellscript')
    expect(languageIdForPath('.zshrc')).toBe('shellscript')
    expect(languageIdForPath('notes.unknown')).toBeNull()
    expect(languageIdForPath('file.__proto__')).toBeNull()
    expect(languageIdForPath('file.constructor')).toBeNull()
    expect(languageLabelForPath('src/App.tsx')).toBe('TypeScript JSX')
    expect(languageLabelForPath('src/App.vue')).toBe('Vue')
    expect(languageLabelForPath('setup.sh')).toBe('Shell')
    expect(languageLabelForPath('scripts/env.ksh')).toBe('Shell')
    expect(languageLabelForPath('.zshrc')).toBe('Shell')
    expect(languageLabelForPath('notes.unknown')).toBe('Plain Text')
    expect(languageLabelForPath('file.__proto__')).toBe('Plain Text')
    expect(languageLabelForPath('file.constructor')).toBe('Plain Text')

    expect(clampRestoredScroll({ left: 0, top: 1100 }, 1200, 400)).toEqual({ left: 0, top: 800 })
    expect(clampRestoredScroll({ left: 4, top: 200 }, 1200, 400)).toEqual({ left: 4, top: 200 })

    const normal = documentFeatureTier(4096)
    expect(normal.analysisAllowed).toBe(true)
    expect(normal.minimapAllowed).toBe(true)

    const large = documentFeatureTier(DEFAULT_MAX_ANALYSIS_BYTES + 1)
    expect(large.analysisAllowed).toBe(false)
    expect(large.minimapAllowed).toBe(false)

    const fakeSnap = {
      totalHeight: 1200,
      viewport: { scrollTop: 950, scrollLeft: 0, clientHeight: 400 },
    } as unknown as EditorViewSnapshot
    expect(capOverscrollTop(1100, fakeSnap)).toBe(800)
    expect(capOverscrollTop(300, fakeSnap)).toBe(300)

    const fullPlugins = createWorkbenchEditorPlugins({
      analysisAllowed: true,
      narrowViewport: false,
      useDefaultHighlighting: true,
    })
    const degradedPlugins = createWorkbenchEditorPlugins({
      analysisAllowed: false,
      narrowViewport: true,
    })
    expect(fullPlugins.length).toBeGreaterThan(degradedPlugins.length)

    const theme = buildWorkbenchEditorTheme(null)
    expect(theme.syntax?.keyword).toBe('var(--wb-syn-keyword)')
  })

  it('disambiguates duplicate tab labels, handles Delete/arrow navigation, and reorders via non-touch pointer drag', () => {
    const tabs: readonly EditorTabDescriptor[] = [
      {
        id: 'src/a/index.ts',
        documentId: 'src/a/index.ts',
        kind: 'file',
        path: 'src/a/index.ts',
        label: 'index.ts',
        title: 'src/a/index.ts',
        tone: 'ts',
      },
      {
        id: 'src/b/index.ts',
        documentId: 'src/b/index.ts',
        kind: 'file',
        path: 'src/b/index.ts',
        label: 'index.ts',
        title: 'src/b/index.ts',
        missing: true,
      },
    ]
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const onReorder = vi.fn()
    const host = mount(
      <EditorTabBar
        groupId='main'
        tabs={tabs}
        selectedTabId='src/a/index.ts'
        onSelectTab={onSelect}
        onCloseTab={onClose}
        onReorderTab={onReorder}
      />,
    )

    const hints = Array.from(host.querySelectorAll('.wb-tab-hint'), (el) => el.textContent)
    expect(hints).toEqual(['src/a', 'src/b'])
    const tabEls = Array.from(host.querySelectorAll<HTMLElement>('[data-wb-tab]'))
    expect(tabEls[0]?.getAttribute('data-tab-tone')).toBe('ts')
    expect(tabEls[1]?.getAttribute('data-missing')).toBe('true')

    // ArrowRight moves focus to the next tab; Delete closes it.
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    buttons[0]?.focus()
    act(() => {
      buttons[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(buttons[1])
    act(() => {
      buttons[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledWith('main', 'src/b/index.ts')

    // Mouse drag reorders past threshold and suppresses trailing click.
    tabEls[0]!.getBoundingClientRect = () => ({
      left: 0,
      right: 100,
      width: 100,
      top: 0,
      bottom: 32,
      height: 32,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    tabEls[1]!.getBoundingClientRect = () => ({
      left: 100,
      right: 200,
      width: 100,
      top: 0,
      bottom: 32,
      height: 32,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    })
    act(() => {
      tabEls[0]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 50,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
      buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(onReorder).toHaveBeenCalledWith('main', 0, 1, 'src/a/index.ts')
    expect(onSelect).not.toHaveBeenCalled()

    // Touch pointerdown -> click resolves shouldFocusEditor: false even when click lacks pointerType.
    act(() => {
      tabEls[1]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 2,
          pointerType: 'touch',
          clientX: 120,
        }),
      )
      buttons[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(onSelect).toHaveBeenCalledWith('main', 'src/b/index.ts', {
      shouldFocusEditor: false,
      origin: 'touch',
    })

    // Dragging and releasing outside the strip must NOT swallow subsequent keyboard activation (detail === 0).
    onSelect.mockClear()
    onReorder.mockClear()
    act(() => {
      tabEls[0]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 50,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
      // Keyboard Enter emits a synthetic click with detail === 0 without any pointer click on the tab.
      buttons[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith(
      'main',
      'src/b/index.ts',
      expect.objectContaining({ shouldFocusEditor: true }),
    )
  })

  it('cancels active tab drag when groupId changes and handles delayed host reorders accurately', () => {
    const tabs: readonly EditorTabDescriptor[] = [
      { id: 'a', documentId: 'a', kind: 'file', path: 'a.ts', label: 'a.ts', title: 'a.ts' },
      { id: 'b', documentId: 'b', kind: 'file', path: 'b.ts', label: 'b.ts', title: 'b.ts' },
      { id: 'c', documentId: 'c', kind: 'file', path: 'c.ts', label: 'c.ts', title: 'c.ts' },
    ]
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const onReorder = vi.fn()

    const host = mount(
      <EditorTabBar
        groupId='g1'
        tabs={tabs}
        selectedTabId='a'
        onSelectTab={onSelect}
        onCloseTab={onClose}
        onReorderTab={onReorder}
      />,
    )

    const mockRects = (container: HTMLElement) => {
      const els = Array.from(container.querySelectorAll<HTMLElement>('[data-wb-tab]'))
      els.forEach((el, idx) => {
        el.getBoundingClientRect = () => ({
          left: idx * 100,
          right: (idx + 1) * 100,
          width: 100,
          top: 0,
          bottom: 32,
          height: 32,
          x: idx * 100,
          y: 0,
          toJSON: () => ({}),
        })
      })
      return els
    }

    const tabEls = mockRects(host)
    // Drag A past C, then back between B and C, then drop: emits exactly ONE reorder (0 -> 1, "a").
    act(() => {
      tabEls[0]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 40,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 280,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
    })
    expect(onReorder).not.toHaveBeenCalled()
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 180,
        }),
      )
    })
    expect(onReorder).toHaveBeenCalledTimes(1)
    expect(onReorder).toHaveBeenCalledWith('g1', 0, 1, 'a')

    // Dragging A past C and returning it to slot 0 before dropping emits zero reorders.
    onReorder.mockClear()
    act(() => {
      tabEls[0]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 11,
          pointerType: 'mouse',
          clientX: 40,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 11,
          pointerType: 'mouse',
          clientX: 280,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 11,
          pointerType: 'mouse',
          clientX: 30,
        }),
      )
    })
    expect(onReorder).not.toHaveBeenCalled()

    // Changing groupId while dragging cancels the gesture instead of emitting a reorder for g2.
    onReorder.mockClear()
    act(() => {
      tabEls[0]?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 40,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 280,
        }),
      )
      rerender(
        <EditorTabBar
          groupId='g2'
          tabs={tabs}
          selectedTabId='a'
          onSelectTab={onSelect}
          onCloseTab={onClose}
          onReorderTab={onReorder}
        />,
      )
    })
    mockRects(host)
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 280,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 280,
        }),
      )
    })
    expect(onReorder).not.toHaveBeenCalled()

    // Returning to g1 after the cancelled drag must NOT resurrect stale data-dragging styling on tab A.
    act(() => {
      rerender(
        <EditorTabBar
          groupId='g1'
          tabs={tabs}
          selectedTabId='a'
          onSelectTab={onSelect}
          onCloseTab={onClose}
          onReorderTab={onReorder}
        />,
      )
    })
    const restoredA = host.querySelector<HTMLElement>('[data-wb-tab][data-tab-id="a"]')
    expect(restoredA?.getAttribute('data-dragging')).toBeNull()
  })

  it('enforces per-activation touch focus policy in EditorTabBar and dismisses focused inputs on touch', () => {
    const tabs: readonly EditorTabDescriptor[] = [
      {
        id: 't1',
        documentId: 'src/App.tsx',
        kind: 'file',
        path: 'src/App.tsx',
        label: 'App.tsx',
        title: 'src/App.tsx',
      },
      {
        id: 't2',
        documentId: 'src/index.ts',
        kind: 'file',
        path: 'src/index.ts',
        label: 'index.ts',
        title: 'src/index.ts',
        preview: true,
      },
    ]
    const selected: {
      readonly groupId: string
      readonly tabId: string
      readonly focus: ActivationFocusDecision
    }[] = []
    const onClose = vi.fn()
    const onPin = vi.fn()

    const host = mount(
      <div>
        <textarea data-testid='prior-input' />
        <EditorTabBar
          groupId='main'
          tabs={tabs}
          selectedTabId='t1'
          onSelectTab={(groupId, tabId, focus) => selected.push({ groupId, tabId, focus })}
          onCloseTab={onClose}
          onPinTab={onPin}
        />
      </div>,
    )

    const priorInput = host.querySelector<HTMLTextAreaElement>('[data-testid="prior-input"]')
    const tab2Btn = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-editor-tab-t2"] button[role="tab"]',
    )
    expect(tab2Btn).not.toBeNull()

    // Simulate desktop mouse click -> shouldFocusEditor: true.
    act(() => {
      tab2Btn?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(selected.at(-1)?.focus.shouldFocusEditor).toBe(true)

    // Double-click preview tab -> pins tab.
    act(() => {
      tab2Btn?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(onPin).toHaveBeenCalledWith('main', 't2')

    // Middle-click tab -> closes tab.
    const tab2Wrap = host.querySelector<HTMLDivElement>('[data-testid="wb-editor-tab-t2"]')
    act(() => {
      tab2Wrap?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 }),
      )
    })
    expect(onClose).toHaveBeenCalledWith('main', 't2')

    // Touch modality blurs prior input and resolves shouldFocusEditor: false.
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((q: string) => ({
      matches: q.includes('pointer: coarse'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
    try {
      priorInput?.focus()
      expect(document.activeElement).toBe(priorInput)
      act(() => {
        tab2Btn?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      })
      expect(selected.at(-1)?.focus.shouldFocusEditor).toBe(false)
      expect(document.activeElement).not.toBe(priorInput)
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('handles group reorder, cross-group move/copy, edge split, and empty group collapse', () => {
    const t1: EditorTabDescriptor = {
      id: 't1',
      documentId: 'a.ts',
      kind: 'file',
      label: 'a.ts',
      title: 'a.ts',
    }
    const t2: EditorTabDescriptor = {
      id: 't2',
      documentId: 'b.ts',
      kind: 'file',
      label: 'b.ts',
      title: 'b.ts',
    }
    const initial: EditorGroupsSnapshot = {
      activeGroupId: 'g1',
      root: { kind: 'group', id: 'g1', tabs: [t1, t2], selectedTabId: 't1' },
    }

    // Split t2 onto right edge -> creates horizontal split with 2 groups.
    const split = applyTabPlacement(
      initial,
      { tabId: 't2', mode: 'move', target: { kind: 'edge', groupId: 'g1', edge: 'right' } },
      { createGroupId: () => 'g2', createSplitId: () => 's1' },
    )
    expect(split.root.kind).toBe('split')
    expect(listGroupNodes(split.root)).toHaveLength(2)
    expect(split.activeGroupId).toBe('g2')

    // Copy t1 from g1 into g2 -> both groups keep their tabs.
    const copied = applyTabPlacement(
      split,
      { tabId: 't1', mode: 'copy', target: { kind: 'group', groupId: 'g2' } },
      { createCopyTabId: () => 't1-copy' },
    )
    const groupsAfterCopy = listGroupNodes(copied.root)
    expect(groupsAfterCopy[0]?.tabs.map((t) => t.id)).toEqual(['t1'])
    expect(groupsAfterCopy[1]?.tabs.map((t) => t.id)).toEqual(['t2', 't1-copy'])

    // Moving the last tab out of g1 collapses the split back to a single leaf group.
    const collapsed = applyTabPlacement(copied, {
      tabId: 't1',
      mode: 'move',
      target: { kind: 'strip', groupId: 'g2', beforeTabId: 't2' },
    })
    expect(collapsed.root.kind).toBe('group')
    if (collapsed.root.kind === 'group') {
      expect(collapsed.root.id).toBe('g2')
      expect(collapsed.root.tabs.map((t) => t.id)).toEqual(['t1', 't2', 't1-copy'])
    }

    const rect = { left: 0, top: 0, width: 400, height: 300 }
    expect(computeEdgeDropZone({ x: 20, y: 150 }, rect)).toBe('left')
    expect(computeEdgeDropZone({ x: 380, y: 150 }, rect)).toBe('right')
    expect(computeEdgeDropZone({ x: 200, y: 150 }, rect)).toBe('center')

    // Stale/missing destination groups must be lossless no-ops (never drop source tab or corrupt activeGroupId).
    const missingGroupMove = applyTabPlacement(initial, {
      tabId: 't1',
      mode: 'move',
      target: { kind: 'group', groupId: 'missing-group' },
    })
    expect(missingGroupMove).toBe(initial)

    const missingEdgeMove = applyTabPlacement(initial, {
      tabId: 't1',
      mode: 'move',
      target: { kind: 'edge', groupId: 'missing-group', edge: 'right' },
    })
    expect(missingEdgeMove).toBe(initial)

    // Strip self-placement (`beforeTabId === tabId`) must be a no-op rather than appending the tab.
    const selfStrip = applyTabPlacement(initial, {
      tabId: 't1',
      mode: 'move',
      target: { kind: 'strip', groupId: 'g1', beforeTabId: 't1' },
    })
    expect(selfStrip).toBe(initial)

    // 1-tab self-edge split must be a no-op.
    const singleGroup: EditorGroupsSnapshot = {
      activeGroupId: 'solo',
      root: { kind: 'group', id: 'solo', tabs: [t1], selectedTabId: 't1' },
    }
    const selfEdge = applyTabPlacement(singleGroup, {
      tabId: 't1',
      mode: 'move',
      target: { kind: 'edge', groupId: 'solo', edge: 'right' },
    })
    expect(selfEdge).toBe(singleGroup)
  })

  it('checkpoints the version that committed and preserves newer edits and undo', async () => {
    const { adapter, disk } = createEditorDisk('v0')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    const save = adapter.saveDocument.getMockImplementation()!
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    adapter.saveDocument.mockImplementationOnce(async (...args) => {
      started.resolve()
      await release.promise
      return save(...args)
    })

    const materialize = vi.spyOn(draft.buffer, 'materializeFullText')
    replaceDraft(draft, 'v1')
    draft.buffer.undo()
    expect(draft.buffer.isDirty()).toBe(false)
    expect(materialize).not.toHaveBeenCalled()

    replaceDraft(draft, 'v1')
    const saving = persistDocumentDraft(adapter, 'a.ts')
    await started.promise
    expect(materialize).toHaveBeenCalledTimes(1)
    replaceDraft(draft, 'v2')
    expect(disk()).toMatchObject({ text: 'v0', revision: '1' })
    release.resolve()
    await expect(saving).resolves.toEqual({ status: 'saved' })
    expect(disk()).toMatchObject({ text: 'v1', revision: '2' })
    expect(draft.buffer.isDirty()).toBe(true)

    draft.buffer.undo()
    expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('v1')
    expect(draft.buffer.isDirty()).toBe(false)
    draft.buffer.redo()
    expect(draft.buffer.isDirty()).toBe(true)
    await persistDocumentDraft(adapter, 'a.ts')
    expect(disk()).toMatchObject({ text: 'v2', revision: '3' })
    expect(draft.buffer.isDirty()).toBe(false)
  })

  it('keeps the disk revision and dirty draft when persistence rejects after staging', async () => {
    const { adapter, disk } = createEditorDisk('v0')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    replaceDraft(draft, 'retry me')
    const staged = Promise.withResolvers<string>()
    const rejected = Promise.withResolvers<void>()
    adapter.saveDocument.mockImplementationOnce(async (_id, text) => {
      staged.resolve(text)
      await rejected.promise
      throw new Error('disk full')
    })

    const saving = persistDocumentDraft(adapter, 'a.ts')
    await expect(staged.promise).resolves.toBe('retry me')
    expect(draft.buffer.isDirty()).toBe(true)
    rejected.resolve()
    await expect(saving).resolves.toEqual({ status: 'failed' })
    expect(draft.error).toEqual({ operation: 'save', message: 'disk full' })
    expect(draft.revision).toBe('1')
    expect(disk()).toMatchObject({ text: 'v0', revision: '1' })
    expect(draft.buffer.isDirty()).toBe(true)

    await expect(persistDocumentDraft(adapter, 'a.ts')).resolves.toEqual({ status: 'saved' })
    expect(adapter.saveDocument).toHaveBeenLastCalledWith('a.ts', 'retry me', '1')
    expect(disk()).toMatchObject({ text: 'retry me', revision: '2' })
    expect(draft.error).toBeUndefined()
    expect(draft.buffer.isDirty()).toBe(false)
  })

  it('settles an in-flight commit before taking the disk version and discards queued saves', async () => {
    const { adapter, disk, notify, put } = createEditorDisk('v0')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    const save = adapter.saveDocument.getMockImplementation()!
    const committed = Promise.withResolvers<void>()
    const acknowledge = Promise.withResolvers<void>()
    adapter.saveDocument.mockImplementationOnce(async (...args) => {
      const outcome = await save(...args)
      committed.resolve()
      await acknowledge.promise
      return outcome
    })

    replaceDraft(draft, 'first save')
    const saving = persistDocumentDraft(adapter, 'a.ts')
    await committed.promise
    expect(disk()).toMatchObject({ text: 'first save', revision: '2' })
    replaceDraft(draft, 'queued save')
    const queued = persistDocumentDraft(adapter, 'a.ts')
    put('external')
    notify('a.ts')
    const selected = draft.conflict!
    const reload = resolveDocumentConflict(adapter, 'a.ts', selected, 'take-theirs')
    expect(draft.resolvingConflict).toBe(true)
    expect(adapter.loadDocument).not.toHaveBeenCalled()
    await expect(resolveDocumentConflict(adapter, 'a.ts', selected, 'keep-mine')).resolves.toEqual({
      status: 'skipped',
    })
    acknowledge.resolve()

    await expect(saving).resolves.toEqual({ status: 'saved' })
    await expect(queued).resolves.toEqual({ status: 'skipped' })
    await expect(reload).resolves.toEqual({ status: 'reloaded' })
    expect(adapter.saveDocument).toHaveBeenCalledTimes(1)
    expect(disk()).toMatchObject({ text: 'external', revision: '3' })
    expect(draft.revision).toBe('3')
    expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('external')
    expect(draft.buffer.isDirty()).toBe(false)
    expect(draft.resolvingConflict).toBe(false)
  })

  it('requires a fresh conflict decision after the disk revision changes again', async () => {
    const { adapter, disk, put, remove } = createEditorDisk('v0')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    const unsubscribe = subscribeDocumentDraft(adapter, 'a.ts', () => {})
    replaceDraft(draft, 'mine')
    put('external 1')
    await expect(persistDocumentDraft(adapter, 'a.ts')).resolves.toMatchObject({
      status: 'conflict',
    })

    put('external 2')
    await expect(
      resolveDocumentConflict(adapter, 'a.ts', draft.conflict!, 'take-theirs'),
    ).resolves.toMatchObject({ status: 'conflict' })
    expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('mine')
    expect(draft.conflict?.diskRevision).toBe('3')

    put('external 3')
    await expect(
      resolveDocumentConflict(adapter, 'a.ts', draft.conflict!, 'keep-mine'),
    ).resolves.toMatchObject({ status: 'conflict' })
    expect(adapter.saveDocument).toHaveBeenLastCalledWith('a.ts', 'mine', '3')
    expect(disk()).toMatchObject({ text: 'external 3', revision: '4' })
    expect(draft.buffer.isDirty()).toBe(true)

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', draft.conflict!, 'keep-mine'),
    ).resolves.toEqual({
      status: 'saved',
    })
    expect(disk()).toMatchObject({ text: 'mine', revision: '5' })
    expect(draft.conflict).toBeUndefined()
    expect(draft.buffer.isDirty()).toBe(false)

    replaceDraft(draft, 'new draft')
    remove()
    await persistDocumentDraft(adapter, 'a.ts')
    await expect(
      resolveDocumentConflict(adapter, 'a.ts', draft.conflict!, 'keep-mine'),
    ).resolves.toEqual({
      status: 'saved',
    })
    expect(disk()).toMatchObject({ text: 'new draft', revision: '6' })
    unsubscribe()
  })

  it('preserves the conflict and draft when reading the disk version fails', async () => {
    const { adapter, draft, conflict } = createConflictedDraft('theirs')
    adapter.loadDocument.mockRejectedValueOnce(new Error('offline'))

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'failed',
    })
    expect(draft.error).toEqual({ operation: 'take-theirs', message: 'offline' })
    expectDraftStillHoldsMine(draft, conflict)

    await expectTakeTheirsRetryReloads(adapter, draft, conflict)
  })

  it('preserves the conflict and draft when the buffer declines replacement', async () => {
    const { adapter, draft, conflict } = createConflictedDraft('theirs')
    const applyEditsSpy = vi
      .spyOn(draft.buffer, 'applyEdits')
      .mockReturnValueOnce(declinedBufferEdit(draft))

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'failed',
    })
    applyEditsSpy.mockRestore()
    expect(draft.error).toEqual({
      operation: 'take-theirs',
      message: 'The document is being updated. Try again.',
    })
    expectDraftStillHoldsMine(draft, conflict)

    await expectTakeTheirsRetryReloads(adapter, draft, conflict)
  })

  it('preserves the conflict and history when clearing history is declined on an empty reload', async () => {
    const { adapter, disk, notify, put } = createEditorDisk('original')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    const initialSnapshot = draft.buffer.getSnapshot()
    const deleteSelection = createSelectionSet([
      createAnchorSelection(initialSnapshot, 0, initialSnapshot.length),
    ])
    draft.buffer.applyEdits(deleteSelection, [{ from: 0, to: initialSnapshot.length, text: '' }])
    expect(draft.buffer.getSnapshot().length).toBe(0)
    expect(draft.buffer.getHistoryGraph().nodes.length).toBeGreaterThan(1)
    put('')
    notify('a.ts')
    const conflict = draft.conflict!
    const selection = createSelectionSet([createAnchorSelection(draft.buffer.getSnapshot(), 0, 0)])
    const declined = draft.buffer.applyEdits(selection, [])
    const clearHistorySpy = vi.spyOn(draft.buffer, 'clearHistory').mockReturnValueOnce(declined)

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'failed',
    })
    clearHistorySpy.mockRestore()
    expect(draft.error).toEqual({
      operation: 'take-theirs',
      message: 'The document is being updated. Try again.',
    })
    expect(draft.conflict).toBe(conflict)
    expect(draft.revision).toBe('1')
    expect(draft.buffer.isDirty()).toBe(true)
    expect(draft.buffer.getHistoryGraph().nodes.length).toBeGreaterThan(1)

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'reloaded',
    })
    expect(draft.revision).toBe('2')
    expect(draft.conflict).toBeUndefined()
    expect(draft.buffer.isDirty()).toBe(false)
    expect(draft.buffer.getHistoryGraph().nodes.length).toBe(1)
  })

  it('completes a nonempty disk reload consistently if history cleanup is declined after text replacement', async () => {
    const { adapter, draft, conflict } = createConflictedDraft('theirs is longer')
    const clearHistorySpy = vi
      .spyOn(draft.buffer, 'clearHistory')
      .mockReturnValueOnce(declinedBufferEdit(draft))

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'reloaded',
    })
    clearHistorySpy.mockRestore()
    expect(draft.error).toBeUndefined()
    expect(draft.conflict).toBeUndefined()
    expect(draft.revision).toBe('2')
    expect(draft.byteLength).toBe(utf8ByteLength('theirs is longer'))
    expect(draft.buffer.isDirty()).toBe(false)
    expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('theirs is longer')
  })

  it('keeps edits inserted by a checkout subscriber dirty during an empty disk reload', async () => {
    const { adapter, disk, notify, put } = createEditorDisk('original')
    const draft = seedDocumentDraft(adapter, 'a.ts', disk())
    const initialSnapshot = draft.buffer.getSnapshot()
    const deleteSelection = createSelectionSet([
      createAnchorSelection(initialSnapshot, 0, initialSnapshot.length),
    ])
    draft.buffer.applyEdits(deleteSelection, [{ from: 0, to: initialSnapshot.length, text: '' }])
    put('')
    notify('a.ts')
    const conflict = draft.conflict!
    let inserted = false
    const unsubscribe = draft.buffer.subscribe((event) => {
      if (inserted || event.change.kind !== 'checkout') return
      inserted = true
      const snap = draft.buffer.getSnapshot()
      draft.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, 0)]), [
        { from: 0, to: 0, text: 'listener edit' },
      ])
    })

    await expect(
      resolveDocumentConflict(adapter, 'a.ts', conflict, 'take-theirs'),
    ).resolves.toEqual({
      status: 'reloaded',
    })
    unsubscribe()
    expect(inserted).toBe(true)
    expect(draft.revision).toBe('2')
    expect(draft.conflict).toBeUndefined()
    expect(draft.buffer.getTextSnapshot().materializeFullText()).toBe('listener edit')
    expect(draft.byteLength).toBe(utf8ByteLength('listener edit'))
    expect(draft.buffer.isDirty()).toBe(true)
  })

  it('tracks exact UTF-8 byte lengths across non-ASCII and split/joined UTF-16 surrogate pairs without materializeFullText', () => {
    const encoder = new TextEncoder()
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => undefined,
      saveDocument: async () => ({ written: true as const, nextRevision: '2' }),
    }

    const initial = 'a😀b' // 1 + 4 + 1 = 6 bytes
    const draft = seedDocumentDraft(adapter, 'unicode.ts', {
      text: initial,
      revision: '1',
      byteLength: encoder.encode(initial).byteLength,
    })
    const materializeSpy = vi.spyOn(draft.buffer, 'materializeFullText')

    const assertMatchesEncoder = () => {
      const actual = draft.buffer.getTextSnapshot().materializeFullText()
      expect(draft.byteLength).toBe(encoder.encode(actual).byteLength)
    }

    // 1. Direct split/rejoin delta across a UTF-16 surrogate pair boundary ("a😀b" 6B <-> "a\uD83DX\uDE00b" 9B).
    const beforeSplit = createStringTextSnapshot('a\uD83D\uDE00b')
    const afterSplit = createStringTextSnapshot('a\uD83DX\uDE00b')
    expect(
      computeIncrementalUtf8Delta(beforeSplit as never, afterSplit as never, [
        { from: 2, to: 2, text: 'X' },
      ]),
    ).toBe(3)
    expect(
      computeIncrementalUtf8Delta(afterSplit as never, beforeSplit as never, [
        { from: 2, to: 3, text: '' },
      ]),
    ).toBe(-3)

    // 2. Adjacent buffer edit next to an astral pair stays exact even when Singapore snaps code-point boundaries.
    let snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 2, 2)]), [
      { from: 2, to: 2, text: 'X' },
    ])
    assertMatchesEncoder()

    // 3. Insert lone low surrogate "\uDE00" then prepend high surrogate "\uD83D" immediately before it (3 -> 4 bytes, delta +1).
    snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, 0)]), [
      { from: 0, to: 0, text: '\uDE00' },
    ])
    assertMatchesEncoder()
    const bytesBeforeJoinLeft = draft.byteLength
    snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, 0)]), [
      { from: 0, to: 0, text: '\uD83D' },
    ])
    assertMatchesEncoder()
    expect(draft.byteLength - bytesBeforeJoinLeft).toBe(1)

    // 4. Insert lone high surrogate "\uD83D" at end, then append low surrogate "\uDE00" immediately after it (3 -> 4 bytes, delta +1).
    snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(
      createSelectionSet([createAnchorSelection(snap, snap.length, snap.length)]),
      [{ from: snap.length, to: snap.length, text: '\uD83D' }],
    )
    assertMatchesEncoder()
    const bytesBeforeJoinRight = draft.byteLength
    snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(
      createSelectionSet([createAnchorSelection(snap, snap.length, snap.length)]),
      [{ from: snap.length, to: snap.length, text: '\uDE00' }],
    )
    assertMatchesEncoder()
    expect(draft.byteLength - bytesBeforeJoinRight).toBe(1)

    // 5. Insert multi-byte CJK + emoji simultaneously at two non-overlapping cursors.
    snap = draft.buffer.getSnapshot()
    draft.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, 0)]), [
      { from: 0, to: 0, text: '你好' },
      { from: snap.length, to: snap.length, text: '🚀' },
    ])
    assertMatchesEncoder()

    // Zero calls to buffer.materializeFullText throughout all edits!
    expect(materializeSpy).not.toHaveBeenCalled()
    materializeSpy.mockRestore()

    // 6. CRLF loads normalize to LF in Singapore's buffer, so initial byteLength matches normalized LF bytes.
    const crlfDraft = seedDocumentDraft(adapter, 'crlf.ts', {
      text: 'a\r\nb\r\n',
      revision: '1',
      byteLength: 6,
    })
    expect(crlfDraft.byteLength).toBe(4)
    const crlfSnap = crlfDraft.buffer.getSnapshot()
    crlfDraft.buffer.applyEdits(
      createSelectionSet([createAnchorSelection(crlfSnap, 0, crlfSnap.length)]),
      [{ from: 0, to: crlfSnap.length, text: '' }],
    )
    expect(crlfDraft.byteLength).toBe(0)

    // 7. Single batch inserting before and deleting an unpaired low surrogate at the same offset stays in-bounds and notifies.
    const loneDraft = seedDocumentDraft(adapter, 'lone.ts', {
      text: '\uDE00',
      revision: '1',
      byteLength: 3,
    })
    const loneListener = vi.fn()
    const unsubLone = subscribeDocumentDraft(adapter, 'lone.ts', loneListener)
    const loneSnap = loneDraft.buffer.getSnapshot()
    loneDraft.buffer.applyEdits(createSelectionSet([createAnchorSelection(loneSnap, 0, 0)]), [
      { from: 0, to: 0, text: 'a' },
      { from: 0, to: 1, text: '' },
    ])
    expect(loneDraft.buffer.getTextSnapshot().materializeFullText()).toBe('a')
    expect(loneDraft.byteLength).toBe(1)
    expect(loneListener).toHaveBeenCalledTimes(1)
    unsubLone()
  })

  it('reopens an absent clean document as missing instead of editing its cached text', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: vi.fn(async (id: string) =>
        id === 'closed.ts' ? { text: 'before deletion', revision: '1', byteLength: 15 } : undefined,
      ),
      saveDocument: async () => ({
        written: false,
        currentText: undefined,
        currentRevision: undefined,
      }),
    }
    const render = (id: string) => (
      <WorkbenchPortalProvider>
        <CodeEditor adapter={adapter} documentId={id} highlighting={false} />
      </WorkbenchPortalProvider>
    )
    const host = mount(<CodeEditor adapter={adapter} documentId='closed.ts' highlighting={false} />)
    await act(async () => {})
    expect(host.querySelector('[data-wb-editor]')?.getAttribute('data-status')).toBe('ready')

    vi.mocked(adapter.loadDocument).mockResolvedValue(undefined)
    await act(async () => {
      rerenderBare(render('other.ts'))
    })
    await act(async () => {
      rerenderBare(render('closed.ts'))
    })
    expect(host.querySelector('[data-wb-editor]')?.getAttribute('data-status')).toBe('missing')
    expect(host.textContent).not.toContain('before deletion')
  })

  it('loads the same document ID once per workspace and discards late loads from a closed workspace', async () => {
    const first = createEditorDisk('first workspace')
    const second = createEditorDisk('second workspace')
    const lateFirstLoad = Promise.withResolvers<LoadedDocument>()
    const pendingSecondLoad = Promise.withResolvers<LoadedDocument>()
    const editors: (Editor | null)[] = [null, null]
    first.adapter.loadDocument.mockReturnValue(lateFirstLoad.promise)
    second.adapter.loadDocument.mockReturnValue(pendingSecondLoad.promise)
    const render = (adapter: EditorDocumentAdapter) => (
      <StrictMode>
        {[0, 1].map((pane) => (
          <CodeEditor
            key={pane}
            adapter={adapter}
            documentId='same.ts'
            highlighting={false}
            onEditorReady={(editor) => {
              editors[pane] = editor
            }}
          />
        ))}
      </StrictMode>
    )
    const host = mount(render(first.adapter))
    await act(async () => {})
    expect(first.adapter.loadDocument).toHaveBeenCalledTimes(1)

    await act(async () => {
      rerender(render(second.adapter))
    })
    expect(host.querySelectorAll('[data-status="loading"]')).toHaveLength(2)
    expect(second.adapter.loadDocument).toHaveBeenCalledTimes(1)
    await act(async () => {
      pendingSecondLoad.resolve(second.disk())
    })
    expect(host.querySelectorAll('[data-status="ready"]')).toHaveLength(2)
    await act(async () => {
      lateFirstLoad.resolve(first.disk())
    })
    expect(editors.map((editor) => editor?.getTextSnapshot().materializeFullText())).toEqual([
      'second workspace',
      'second workspace',
    ])
    expect(getDocumentDraft(first.adapter, 'same.ts')).toBeUndefined()
  })

  it('keeps an external conflict that arrived while the disk read was pending', async () => {
    const fixture = createEditorDisk('initial text')
    const pending = Promise.withResolvers<LoadedDocument>()
    const initial = fixture.disk()
    fixture.adapter.loadDocument.mockReturnValueOnce(pending.promise)

    const host = mount(
      <CodeEditor adapter={fixture.adapter} documentId='file.ts' highlighting={false} />,
    )
    await act(async () => {})
    expect(fixture.adapter.loadDocument).toHaveBeenCalledOnce()

    await act(async () => {
      fixture.put('updated on disk')
      fixture.notify('file.ts')
      pending.resolve(initial)
    })
    expect(host.textContent).toContain('External change detected')
    expect(getDocumentDraft(fixture.adapter, 'file.ts')?.conflict?.diskRevision).toBe('2')
  })

  it('starts the adapter watcher before loading and stops it when the pending tab closes', async () => {
    const fixture = createEditorDisk('initial')
    const source = fixture.adapter.getConflict()
    const stopped = vi.fn()
    let watching = false
    fixture.adapter.getConflict = () => ({
      ...source,
      subscribe(listener) {
        watching = true
        const unsubscribe = source.subscribe(listener)
        return () => {
          watching = false
          unsubscribe()
          stopped()
        }
      },
    })
    const pending = Promise.withResolvers<LoadedDocument>()
    const onLoadStart = vi.fn()
    fixture.adapter.loadDocument.mockImplementationOnce(() => {
      onLoadStart(watching)
      return pending.promise
    })
    const unsubscribe = subscribeDocumentDraft(fixture.adapter, 'file.ts', () => {})
    try {
      const loading = loadDocumentDraft(fixture.adapter, 'file.ts')
      const outcome = expect(loading).resolves.toBeUndefined()
      await Promise.resolve()
      expect(onLoadStart).toHaveBeenCalledWith(true)
      unsubscribe()
      await Promise.resolve()
      expect(stopped).toHaveBeenCalledOnce()
      pending.resolve(fixture.disk())
      await outcome
      expect(getDocumentDraft(fixture.adapter, 'file.ts')).toBeUndefined()
    } finally {
      unsubscribe()
      pending.resolve(fixture.disk())
    }
  })

  it('prevents Keep mine from writing an empty buffer after accepting deletion', async () => {
    const fixture = createEditorDisk('initial')
    const id = 'file.ts'
    const { adapter } = fixture
    const unsubscribe = subscribeDocumentDraft(adapter, id, () => {})
    const draft = seedDocumentDraft(adapter, id, fixture.disk())
    try {
      fixture.remove()
      fixture.notify(id)
      await expect(
        resolveDocumentConflict(adapter, id, draft.conflict!, 'take-theirs'),
      ).resolves.toEqual({
        status: 'reloaded',
      })
      fixture.put('recreated')
      fixture.notify(id)
      await expect(
        resolveDocumentConflict(adapter, id, draft.conflict!, 'keep-mine'),
      ).resolves.toEqual({
        status: 'skipped',
      })
      expect(adapter.saveDocument).not.toHaveBeenCalled()
      expect(fixture.disk().text).toBe('recreated')
      await resolveDocumentConflict(adapter, id, draft.conflict!, 'take-theirs')
      expect(draft.buffer.materializeFullText()).toBe('recreated')
    } finally {
      unsubscribe()
    }
  })

  it('preserves a saved buffer while its tab stays open and discards it after closing', async () => {
    const fixture = createEditorDisk('initial')
    const { adapter } = fixture
    const id = 'file.ts'
    const file = { id, documentId: id, kind: 'file', label: id, title: id } as const
    const other = { ...file, id: 'other.ts', documentId: 'other.ts' }
    const snapshot = (
      tabs: readonly EditorTabDescriptor[],
      selectedTabId: string,
    ): EditorGroupsSnapshot => ({
      activeGroupId: 'main',
      root: { kind: 'group', id: 'main', tabs, selectedTabId },
    })
    const groups = createSubscribable(snapshot([file, other], id))
    const groupAdapter: EditorGroupAdapter = {
      groups,
      selectTab() {},
      openDocument() {},
      closeTabs() {},
      pinTab() {},
      placeTab() {},
    }
    mount(<EditorWorkbench documents={adapter} groups={groupAdapter} highlighting={false} />)
    await act(async () => {})
    const draft = getDocumentDraft(adapter, id)!
    await act(async () => {
      replaceDraft(draft, 'saved')
      await persistDocumentDraft(adapter, id)
      groups.set(snapshot([file, other], other.id))
    })
    await act(async () => groups.set(snapshot([file, other], id)))
    expect(getDocumentDraft(adapter, id) === draft).toBe(true)
    await act(() => draft.buffer.undo())
    expect(draft.buffer.materializeFullText()).toBe('initial')
    await act(() => draft.buffer.redo())
    expect(draft.buffer.materializeFullText()).toBe('saved')

    await act(async () => groups.set(snapshot([file, other], other.id)))
    await act(async () => groups.set(snapshot([other], other.id)))
    fixture.put('changed while closed')
    await act(async () => groups.set(snapshot([file, other], id)))
    const reopened = getDocumentDraft(adapter, id)!
    expect(reopened === draft).toBe(false)
    expect(reopened.buffer.materializeFullText()).toBe('changed while closed')
  })

  it('announces a refused save even if the adapter publishes no conflict event', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'original', revision: '1', byteLength: 8 }),
      saveDocument: async () => ({ written: false, currentText: 'external', currentRevision: '2' }),
    }
    let editor: Editor | null = null
    const host = mount(
      <CodeEditor
        adapter={adapter}
        documentId='refused.ts'
        highlighting={false}
        onEditorReady={(value) => {
          editor = value
        }}
      />,
    )
    await act(async () => {})
    act(() => {
      editor!.edit({ from: 0, to: 8, text: 'draft' })
    })
    await act(async () => {
      host.querySelector('[data-wb-editor]')?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 's',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(host.querySelector('[data-testid="wb-editor-conflict-bar"]')).not.toBeNull()
    expect(editor!.getTextSnapshot().materializeFullText()).toBe('draft')
  })

  it('shares one live EditorTextBuffer across split CodeEditor panes with independent views and flips maxAnalysisBytes live', async () => {
    const conflictSub = createSubscribable<DocumentConflict | undefined>(undefined)
    const adapter: EditorDocumentAdapter = {
      maxAnalysisBytes: 12,
      getConflict: () => conflictSub,
      loadDocument: async () => ({ text: 'hello', revision: '1', byteLength: 5 }),
      saveDocument: async () => ({ written: true as const, nextRevision: '2' }),
    }

    const editors: (Editor | null)[] = [null, null]
    const dirtyCalls: { readonly pane: number; readonly dirty: boolean }[] = []

    const host = mount(
      <div>
        <CodeEditor
          adapter={adapter}
          documentId='shared.ts'
          path='shared.ts'
          highlighting={false}
          onDirtyChange={(_id, dirty) => dirtyCalls.push({ pane: 0, dirty })}
          onEditorReady={(ed) => {
            editors[0] = ed
          }}
        />
        <CodeEditor
          adapter={adapter}
          documentId='shared.ts'
          path='shared.ts'
          highlighting={false}
          onDirtyChange={(_id, dirty) => dirtyCalls.push({ pane: 1, dirty })}
          onEditorReady={(ed) => {
            editors[1] = ed
          }}
        />
      </div>,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const draft = getDocumentDraft(adapter, 'shared.ts')!
    expect(draft).toBeDefined()
    const editorEls = Array.from(host.querySelectorAll<HTMLElement>('[data-wb-editor]'))
    expect(editorEls).toHaveLength(2)
    expect(editorEls[0]?.dataset.analysisAllowed).toBe('true')
    expect(editorEls[1]?.dataset.analysisAllowed).toBe('true')

    // Independent view sessions over the same live buffer: selection in pane 0 does not move pane 1's selection.
    expect(editors[0]).not.toBeNull()
    expect(editors[1]).not.toBeNull()
    const search = editors[0]!.get(find)
    const peerSearch = editors[1]!.get(find)
    expect(search).not.toBeNull()
    expect(peerSearch).not.toBeNull()
    expect(peerSearch).not.toBe(search)
    act(() => {
      editors[0]!.setSelection(0, 3)
      editors[1]!.setSelection(5, 5)
    })
    expect(editors[0]!.getState().cursor).toEqual({ row: 0, column: 3 })
    expect(editors[1]!.getState().cursor).toEqual({ row: 0, column: 5 })

    // Editing through pane 0's editor updates pane 1 live AND crosses maxAnalysisBytes (12 bytes) with multi-byte UTF-8!
    act(() => {
      editors[0]!.edit({ from: 5, to: 5, text: '😀😀' }) // 5 + 8 = 13 > 12 bytes
    })
    expect(editors[1]!.getTextSnapshot().materializeFullText()).toBe('hello😀😀')
    expect(editorEls[0]?.dataset.analysisAllowed).toBe('false')
    expect(editorEls[1]?.dataset.analysisAllowed).toBe('false')
    expect(editors[0]!.get(find)).toBe(search)
    expect(host.querySelectorAll('[data-testid="wb-editor-large-file-notice"]')).toHaveLength(2)

    // Undoing drops back under 12 bytes -> restores analysisAllowed and clears dirty in both panes.
    act(() => {
      draft.buffer.undo()
    })
    expect(editorEls[0]?.dataset.analysisAllowed).toBe('true')
    expect(editorEls[1]?.dataset.analysisAllowed).toBe('true')
    expect(editors[0]!.get(find)).toBe(search)
    expect(dirtyCalls.filter((c) => c.pane === 0).at(-1)?.dirty).toBe(false)
    expect(dirtyCalls.filter((c) => c.pane === 1).at(-1)?.dirty).toBe(false)

    // Cross-pane resolvingConflict disables conflict buttons in BOTH panes simultaneously.
    act(() => {
      conflictSub.set({
        documentId: 'shared.ts',
        path: 'shared.ts',
        diskText: 'external',
        diskRevision: '2',
      })
    })
    const keepButtons = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-testid="wb-editor-conflict-keep"]'),
    )
    expect(keepButtons).toHaveLength(2)
    act(() => {
      keepButtons[0]?.click()
    })
    expect(keepButtons[0]?.disabled).toBe(true)
    expect(keepButtons[1]?.disabled).toBe(true)
    await act(async () => {})
  })

  it('keeps EditorState.isDirty in sync when undo runs during an in-flight save', async () => {
    let releaseWrite: (() => void) | undefined
    let notifyWriteStarted: (() => void) | undefined
    const writeStarted = new Promise<void>((resolve) => {
      notifyWriteStarted = resolve
    })
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable<DocumentConflict | undefined>(undefined),
      loadDocument: async () => ({ text: 'a', revision: '1', byteLength: 1 }),
      async saveDocument() {
        notifyWriteStarted?.()
        await new Promise<void>((resolve) => {
          releaseWrite = resolve
        })
        return { written: true as const, nextRevision: '2' }
      },
    }

    let editor: Editor | null = null
    const onDirtyChange = vi.fn()
    mount(
      <CodeEditor
        adapter={adapter}
        documentId='undo-save.ts'
        path='undo-save.ts'
        highlighting={false}
        onDirtyChange={onDirtyChange}
        onEditorReady={(ed) => {
          editor = ed
        }}
      />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const draft = getDocumentDraft(adapter, 'undo-save.ts')!
    expect(editor).not.toBeNull()
    expect(editor!.getState().isDirty).toBe(false)

    // Edit "a" -> "ab", start saving "ab", then undo back to "a" BEFORE the save finishes.
    act(() => {
      editor!.edit({ from: 1, to: 1, text: 'b' })
    })
    expect(editor!.getState().isDirty).toBe(true)
    const savePromise = persistDocumentDraft(adapter, 'undo-save.ts')
    await writeStarted
    act(() => {
      draft.buffer.undo()
    })
    expect(editor!.getTextSnapshot().materializeFullText()).toBe('a')

    // Once "ab" finishes saving to disk, the shared buffer and Singapore's EditorState report dirty.
    releaseWrite?.()
    await act(async () => {
      await savePromise
    })
    expect(draft.buffer.isDirty()).toBe(true)
    expect(editor!.getState().isDirty).toBe(true)

    // Redoing back to the saved "ab" checkpoint clears both cleanly.
    act(() => {
      draft.buffer.redo()
    })
    expect(draft.buffer.isDirty()).toBe(false)
    expect(editor!.getState().isDirty).toBe(false)

    // A checkpoint set by another view updates the shared buffer and the editor.
    const directSession = createEditorBufferSession(
      draft.buffer,
      createEditorViewSession(draft.buffer),
    )
    act(() => {
      editor!.edit({ from: 2, to: 2, text: 'c' })
    })
    expect(directSession.isDirty()).toBe(true)
    expect(draft.buffer.isDirty()).toBe(true)
    expect(editor!.getState().isDirty).toBe(true)
    onDirtyChange.mockClear()
    act(() => {
      directSession.markClean()
    })
    expect(onDirtyChange).toHaveBeenCalledExactlyOnceWith('undo-save.ts', false)
    expect(directSession.isDirty()).toBe(false)
    expect(draft.buffer.isDirty()).toBe(false)
    expect(editor!.getState().isDirty).toBe(false)
  })

  it('preserves the persistent editor contract across document swaps: onBeforeDetach before swap & unmount, reveal.seq, scroll clamp, and fonts.ready', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable<DocumentConflict | undefined>(undefined),
      loadDocument: async (id) => ({
        text: id === 'a.ts' ? 'line 1\nline 2\nline 3' : 'alpha\nbeta\ngamma',
        revision: '1',
        byteLength: 20,
      }),
      saveDocument: async () => ({ written: true as const, nextRevision: '2' }),
    }
    seedDocumentDraft(adapter, 'a.ts', {
      text: 'line 1\nline 2\nline 3',
      revision: '1',
      byteLength: 20,
    })
    seedDocumentDraft(adapter, 'b.ts', {
      text: 'alpha\nbeta\ngamma',
      revision: '1',
      byteLength: 16,
    })

    const events: string[] = []
    const seenEditors = new Set<Editor>()
    let latestEditor: Editor | null = null
    let fontsResolve: (() => void) | undefined
    const origFonts = document.fonts
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        ready: new Promise<void>((resolve) => {
          fontsResolve = resolve
        }),
      },
    })

    const renderDoc = (
      documentId: string,
      reveal: EditorRevealTarget | null = null,
      initialScrollPosition?: { readonly left: number; readonly top: number },
    ) => (
      <CodeEditor
        adapter={adapter}
        documentId={documentId}
        path={documentId}
        fontFamily='JetBrains Mono'
        readOnly={documentId === 'b.ts'}
        highlighting={false}
        reveal={reveal}
        initialScrollPosition={initialScrollPosition}
        onEditorReady={(ed) => {
          if (ed) {
            seenEditors.add(ed)
            latestEditor = ed
          }
        }}
        onBeforeDetach={(att) => events.push(`beforeDetach:${att.documentId}`)}
        onAttached={(_ed, att) => events.push(`attached:${att.documentId}`)}
        onDetached={() => events.push('detached')}
      />
    )

    try {
      mount(renderDoc('a.ts', { line: 2, column: 3, focus: true, seq: 1 }, { left: 0, top: 9999 }))
      expect(seenEditors.size).toBe(1)
      expect(latestEditor).not.toBeNull()
      const updateSpy = vi.spyOn(latestEditor!, 'update')
      const jumpToSpy = vi.spyOn(latestEditor!, 'jumpTo')
      const input = latestEditor!.getInputElement()
      expect(input.getAttribute('aria-label')).toBe('Editor: a.ts')
      expect(latestEditor!.inspect('readOnly').effective).toBe(false)
      expect(events).toEqual(['attached:a.ts'])

      // Fonts ready triggers font family remeasurement on the live editor.
      await act(async () => {
        fontsResolve?.()
        await Promise.resolve()
      })
      expect(updateSpy).toHaveBeenCalledWith({ fontFamily: 'JetBrains Mono' })

      // Duplicate reveal seq=1 is ignored; monotonic seq=2 jumps to line 3 col 2.
      act(() => {
        rerender(renderDoc('a.ts', { line: 1, column: 1, seq: 1 }))
      })
      expect(jumpToSpy).not.toHaveBeenCalled()
      act(() => {
        rerender(renderDoc('a.ts', { line: 3, column: 2, seq: 2 }))
      })
      expect(jumpToSpy).toHaveBeenCalledTimes(1)

      // Swapping to b.ts fires onBeforeDetach(a.ts) before attaching b.ts on the SAME editor instance.
      act(() => {
        rerender(renderDoc('b.ts'))
      })
      expect(seenEditors.size).toBe(1)
      expect(latestEditor!.getInputElement()).toBe(input)
      expect(input.getAttribute('aria-label')).toBe('Editor: b.ts')
      expect(latestEditor!.inspect('readOnly').effective).toBe(true)
      expect(latestEditor!.insertText('blocked')).toBe(false)
      expect(latestEditor!.getText()).toBe('alpha\nbeta\ngamma')
      expect(events).toEqual(['attached:a.ts', 'beforeDetach:a.ts', 'attached:b.ts'])

      // Unmounting fires layout-effect beforeDetach + detached before editor disposal.
      act(() => {
        unmountMounted()
      })
      expect(events.slice(-3)).toEqual(['attached:b.ts', 'beforeDetach:b.ts', 'detached'])
    } finally {
      Object.defineProperty(document, 'fonts', { configurable: true, value: origFonts })
    }
  })

  it('positions DiagnosticPeek, closes on Escape, navigates related targets, and renders LspStatusBadge', () => {
    const placedBelow = diagnosticPeekPlacement({
      anchorRect: { top: 50, bottom: 70, left: 40, right: 120, width: 80, height: 20 },
      clipRect: { top: 0, bottom: 400, left: 0, right: 500, width: 500, height: 400 },
      layerRect: { top: 0, bottom: 400, left: 0, right: 500, width: 500, height: 400 },
      surfaceHeight: 120,
      surfaceWidth: 360,
    })
    expect(placedBelow).toEqual({ left: 40, top: 76 })

    const placedAbove = diagnosticPeekPlacement({
      anchorRect: { top: 340, bottom: 360, left: 400, right: 480, width: 80, height: 20 },
      clipRect: { top: 0, bottom: 400, left: 0, right: 500, width: 500, height: 400 },
      layerRect: { top: 0, bottom: 400, left: 0, right: 500, width: 500, height: 400 },
      surfaceHeight: 120,
      surfaceWidth: 360,
    })
    expect(placedAbove).toEqual({ left: 140, top: 214 })

    // Clipped anchor above clipRect.top must still clamp the dialog strictly inside clipRect.top.
    const clippedAbove = diagnosticPeekPlacement({
      anchorRect: { top: -80, bottom: -60, left: 20, right: 100, width: 80, height: 20 },
      clipRect: { top: 40, bottom: 300, left: 10, right: 500, width: 490, height: 260 },
      layerRect: { top: 40, bottom: 300, left: 10, right: 500, width: 490, height: 260 },
      surfaceHeight: 120,
      surfaceWidth: 300,
    })
    expect(clippedAbove.top).toBe(0)

    const onCloseA = vi.fn()
    const onCloseB = vi.fn()
    const onOpenTarget = vi.fn()
    const lspStatus = createSubscribable<LspServerStatus>({
      state: 'ready',
      label: 'TypeScript',
      errorCount: 2,
      warningCount: 1,
    })
    const peekModel = {
      severity: 'error' as const,
      message: 'Type string is not assignable to number',
      source: 'ts',
      code: '2322',
      geometry: {
        kind: 'visible' as const,
        anchorRect: { top: 40, bottom: 60, left: 20, right: 80, width: 60, height: 20 },
        clipRect: { top: 0, bottom: 400, left: 0, right: 500, width: 500, height: 400 },
      },
      relatedInformation: [
        { label: 'Declared here', target: { path: 'src/types.ts', line: 9, column: 3 } },
      ],
    }

    const host = mount(
      <div>
        <button type='button' data-testid='outside-btn'>
          Outside
        </button>
        <LspStatusBadge status={lspStatus} />
        <DiagnosticPeek
          model={peekModel}
          onClose={(r) => onCloseA(r)}
          onOpenTarget={onOpenTarget}
        />
        <DiagnosticPeek model={peekModel} onClose={(r) => onCloseB(r)} />
      </div>,
    )

    expect(host.querySelector('[data-testid="wb-lsp-status"]')?.textContent).toContain('2E · 1W')

    // Moving focus outside and re-rendering with fresh inline onClose closures must NOT steal focus.
    const outsideBtn = host.querySelector<HTMLButtonElement>('[data-testid="outside-btn"]')
    outsideBtn?.focus()
    expect(document.activeElement).toBe(outsideBtn)
    act(() => {
      rerender(
        <div>
          <button type='button' data-testid='outside-btn'>
            Outside
          </button>
          <LspStatusBadge status={lspStatus} />
          <DiagnosticPeek
            model={peekModel}
            onClose={(r) => onCloseA(r)}
            onOpenTarget={onOpenTarget}
          />
          <DiagnosticPeek model={peekModel} onClose={(r) => onCloseB(r)} />
        </div>,
      )
    })
    expect(document.activeElement).toBe(outsideBtn)

    // Escape outside both dialogs closes neither dialog.
    act(() => {
      outsideBtn?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onCloseA).not.toHaveBeenCalled()
    expect(onCloseB).not.toHaveBeenCalled()

    // Escape inside peek A closes ONLY peek A (not peek B).
    const peeks = host.querySelectorAll<HTMLDivElement>('[data-testid="wb-diagnostic-peek"]')
    peeks[0]?.focus()
    act(() => {
      peeks[0]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onCloseA).toHaveBeenCalledWith(true)
    expect(onCloseB).not.toHaveBeenCalled()

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="wb-diagnostic-related-0"]')?.click()
    })
    expect(onCloseA).toHaveBeenCalledWith(false)
    expect(onOpenTarget).toHaveBeenCalledWith({ path: 'src/types.ts', line: 9, column: 3 })
  })

  it('parses @file mentions and /slash triggers with reversible encoding for commas, brackets, and backslashes', () => {
    expect(formatMentionToken('src/App.tsx')).toBe('@src/App.tsx')
    expect(formatMentionToken('docs/my guide.md')).toBe('@[docs/my guide.md]')
    expect(formatMentionToken('src/a,b.ts')).toBe('@[src/a,b.ts]')
    expect(formatMentionToken('docs/closing ] bracket.md')).toBe('@[docs/closing \\] bracket.md]')
    expect(formatMentionToken('docs/sub\\path.md')).toBe('@[docs/sub\\\\path.md]')
    expect(formatMentionToken('docs/trailing.md ')).toBe('@[docs/trailing.md ]')
    expect(formatMentionToken(' leading.md')).toBe('@[ leading.md]')

    const trickyPaths = [
      'src/App.tsx',
      'docs/my guide.md',
      'src/a,b.ts',
      'docs/closing ] bracket.md',
      'docs/sub\\path.md',
      'docs/trailing.md ',
      ' leading.md',
    ]
    const sentence = `Review ${trickyPaths.map((p) => formatMentionToken(p)).join(' and ')}, ignore user@example.com`
    const mentions = findMentionRanges(sentence)
    expect(mentions.map((m) => m.path)).toEqual(trickyPaths)
    const knownSet = new Set(trickyPaths)
    expect(findMentionRanges(sentence, knownSet).map((m) => m.path)).toEqual(trickyPaths)

    expect(findTriggerAtCursor('Inspect @app', 12)).toEqual({
      kind: 'mention',
      start: 8,
      end: 12,
      query: 'app',
    })
    expect(findTriggerAtCursor('/fix', 4)).toEqual({
      kind: 'slash',
      start: 0,
      end: 4,
      query: 'fix',
    })
    expect(findTriggerAtCursor('hello ', 6)).toBeNull()

    // Verify Singapore inline replacement provider registers with trigger:"edit" and atomic reveal:"never".
    const providerHolder: {
      current: EditorInlineReplacementProvider | null
      trigger?: string
    } = { current: null }
    const plugin = createMentionInlineReplacementPlugin()
    plugin.activate({
      registerInlineReplacementProvider(
        provider: EditorInlineReplacementProvider,
        options?: { readonly trigger?: string },
      ) {
        providerHolder.current = provider
        providerHolder.trigger = options?.trigger
        return { dispose: () => {} }
      },
    } as unknown as Parameters<typeof plugin.activate>[0])

    expect(providerHolder.trigger).toBe('edit')
    const specs = providerHolder.current!({
      textSnapshot: createStringTextSnapshot('Refactor @src/App.tsx now'),
      languageId: 'markdown',
      captures: [],
      selections: [],
    })
    expect(specs).toHaveLength(1)
    expect(specs[0]).toMatchObject({
      startIndex: 9,
      endIndex: 21,
      text: '@App.tsx',
      reveal: 'never',
      atomic: true,
    })
  })

  it('reads canonical syntax and warning tokens (including oklch values) in buildWorkbenchEditorTheme', () => {
    const host = document.createElement('div')
    host.dataset.wbColorScheme = 'dark'
    host.style.setProperty('--wb-bg-well', 'oklch(0.18 0.02 250)')
    host.style.setProperty('--wb-fg', 'oklch(0.92 0.01 250)')
    host.style.setProperty('--wb-warn', 'oklch(0.78 0.16 75)')
    host.style.setProperty('--wb-syn-function', 'oklch(0.76 0.14 230)')
    host.style.setProperty('--wb-syn-property', 'oklch(0.74 0.12 190)')
    host.style.setProperty('--wb-syn-attr', 'oklch(0.72 0.14 45)')
    host.style.setProperty('--wb-syn-variable', 'oklch(0.88 0.04 260)')
    document.body.appendChild(host)
    try {
      const theme = buildWorkbenchEditorTheme(host)
      expect(theme.backgroundColor).toBe('oklch(0.18 0.02 250)')
      expect(theme.foregroundColor).toBe('oklch(0.92 0.01 250)')
      expect(theme.colors?.['lsp.diagnostic.warningBackground']).toBe(
        'color-mix(in oklab, oklch(0.78 0.16 75) 20%, transparent)',
      )
      expect(theme.syntax?.function).toBe('oklch(0.76 0.14 230)')
      expect(theme.syntax?.property).toBe('oklch(0.74 0.12 190)')
      expect(theme.syntax?.attribute).toBe('oklch(0.72 0.14 45)')
      expect(theme.syntax?.variable).toBe('oklch(0.88 0.04 260)')
    } finally {
      host.remove()
    }
  })

  it('handles durable:false promotion, self-echo conflict clearing, newer guest conflict preservation, and onDurableSave', async () => {
    const conflicts = new Map<
      string,
      Subscribable<DocumentConflict | undefined> & { set(v: DocumentConflict | undefined): void }
    >()
    const getConflict = (id: string) => {
      let store = conflicts.get(id)
      if (!store) {
        let value: DocumentConflict | undefined
        const listeners = new Set<() => void>()
        store = {
          getSnapshot: () => value,
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          set(next) {
            value = next
            for (const listener of listeners) listener()
          },
        }
        conflicts.set(id, store)
      }
      return store
    }

    const promoted: Array<readonly [string, string]> = []
    const durableSaves: Array<readonly [string, number]> = []
    const saveCalls: Array<{ readonly id: string; readonly expected: string | undefined }> = []
    let mode: 'fail-checkpoint-echo' | 'fail-checkpoint-guest-conflict' | 'succeed' =
      'fail-checkpoint-echo'

    const adapter: EditorDocumentAdapter = {
      getConflict,
      loadDocument: async (id) =>
        id === '\0detached/a.ts'
          ? {
              text: '',
              revision: undefined,
              byteLength: 0,
              missing: true,
              recoveredDraft: { text: 'recovered', baseRevision: undefined },
            }
          : undefined,
      saveDocument: async (id, text, expected) => {
        saveCalls.push({ id, expected })
        if (mode === 'fail-checkpoint-echo') {
          // Simulate watch notification echoing our own live appliedVersion ("v2") while checkpoint fails.
          getConflict('a (draft).ts').set({
            documentId: 'a (draft).ts',
            diskText: text,
            diskRevision: 'v2',
          })
          return {
            written: true,
            nextRevision: 'v2',
            durable: false,
            durabilityError: 'QuotaExceededError',
            savedDocumentId: 'a (draft).ts',
          }
        }
        if (mode === 'fail-checkpoint-guest-conflict') {
          // Simulate a genuinely newer guest write ("v4") arriving while checkpoint fails at "v3".
          getConflict(id).set({ documentId: id, diskText: 'guest-text', diskRevision: 'v4' })
          return {
            written: true,
            nextRevision: 'v3',
            durable: false,
            durabilityError: 'QuotaExceededError',
          }
        }
        return { written: true, nextRevision: 'v5', durable: true }
      },
      onDocumentPromoted: (from, to) => promoted.push([from, to]),
      onDurableSave: (id, rev) => durableSaves.push([id, rev]),
    }

    const stop = subscribeDocumentDraft(adapter, '\0detached/a.ts', () => {})
    const stopPromoted = subscribeDocumentDraft(adapter, 'a (draft).ts', () => {})
    try {
      const draft = (await loadDocumentDraft(adapter, '\0detached/a.ts'))!
      expect(draft.missing).toBe(true)
      expect(draft.hasBuffer).toBe(true)
      expect(draft.conflict).toBeUndefined()
      expect(isDraftEntryDirty(draft)).toBe(true)
      expect(getDirtyDocumentSnapshots(adapter)).toHaveLength(1)

      // Autosave skips missing drafts.
      await expect(
        persistDocumentDraft(adapter, '\0detached/a.ts', { autosave: true }),
      ).resolves.toEqual({
        status: 'skipped',
      })
      expect(saveCalls).toHaveLength(0)

      // Explicit save promotes to "a (draft).ts" even on durable:false, advances revision to "v2", clears self-echo conflict, keeps unconfirmed/dirty.
      await expect(persistDocumentDraft(adapter, '\0detached/a.ts')).resolves.toEqual({
        status: 'saved',
        durable: false,
        documentId: 'a (draft).ts',
      })
      expect(promoted).toEqual([['\0detached/a.ts', 'a (draft).ts']])
      expect(getDocumentDraft(adapter, '\0detached/a.ts')).toBeUndefined()
      expect(getDocumentDraft(adapter, 'a (draft).ts')).toBe(draft)
      expect(draft.revision).toBe('v2')
      expect(draft.missing).toBe(false)
      expect(draft.conflict).toBeUndefined()
      expect(draft.unconfirmed).toBe(true)
      expect(draft.error?.message).toBe('QuotaExceededError')
      expect(durableSaves).toEqual([])

      // Retry Save runs CAS against "v2"; if a genuinely newer guest write ("v4") arrives during checkpoint failure, conflict survives.
      mode = 'fail-checkpoint-guest-conflict'
      await persistDocumentDraft(adapter, 'a (draft).ts')
      expect(saveCalls[1]).toEqual({ id: 'a (draft).ts', expected: 'v2' })
      expect(draft.revision).toBe('v3')
      expect(draft.conflict?.diskRevision).toBe('v4')

      // Keep Mine against "v4" succeeds durably and calls onDurableSave with the saved buffer revision.
      mode = 'succeed'
      await expect(
        resolveDocumentConflict(adapter, 'a (draft).ts', draft.conflict!, 'keep-mine'),
      ).resolves.toEqual({
        status: 'saved',
      })
      expect(saveCalls[2]).toEqual({ id: 'a (draft).ts', expected: 'v4' })
      expect(draft.revision).toBe('v5')
      expect(draft.unconfirmed).toBe(false)
      expect(isDraftEntryDirty(draft)).toBe(false)
      expect(durableSaves).toEqual([['a (draft).ts', draft.buffer.getRevision()]])
      expect(getDirtyDocumentSnapshots(adapter)).toEqual([])
    } finally {
      stop()
      stopPromoted()
    }
  })

  it('serializes overlapping moves, saves, Keep Mine, and loads via lockDocumentPaths and follows renamed entries', async () => {
    const savedOrder: Array<readonly [string, string | undefined]> = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async (id) => ({ text: `disk:${id}`, revision: 'v1', byteLength: 8 }),
      saveDocument: async (id, _text, expected) => {
        savedOrder.push([id, expected])
        return { written: true, nextRevision: 'v-saved' }
      },
    }

    const stopA = subscribeDocumentDraft(adapter, 'src/a.ts', () => {})
    const stopB = subscribeDocumentDraft(adapter, 'dst/a.ts', () => {})
    try {
      const moving = seedDocumentDraft(adapter, 'src/a.ts', {
        text: 'alpha',
        revision: 'v1',
        byteLength: 5,
      })
      const displacedTarget = seedDocumentDraft(adapter, 'dst/a.ts', {
        text: 'target-old',
        revision: 'v9',
        byteLength: 10,
      })
      // Make destination dirty so moving src -> dst displaces it instead of dropping edits.
      const snap = displacedTarget.buffer.getSnapshot()
      displacedTarget.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, 0)]), [
        { from: 0, to: 0, text: 'dirty-' },
      ])

      const lock1 = await lockDocumentPaths(adapter, ['src', 'dst'])

      // Queue an overlapping second move and a save of src/a.ts while lock1 is held.
      let secondLockAcquired = false
      const lock2Promise = lockDocumentPaths(adapter, ['dst', 'final']).then((h) => {
        secondLockAcquired = true
        return h
      })
      const queuedSave = persistDocumentDraft(adapter, 'src/a.ts')
      await Promise.resolve()
      expect(secondLockAcquired).toBe(false)
      expect(savedOrder).toEqual([])

      const result = lock1.commitRename(
        'src',
        'dst',
        new Map([['dst/a.ts', { kind: 'unchanged', revision: 'v2' }]]),
      )
      expect(result.renamed).toEqual([{ from: 'src/a.ts', to: 'dst/a.ts' }])
      expect(result.displaced).toHaveLength(1)
      const displacedId = result.displaced[0]!.to
      expect(isDetachedDocumentId(displacedId)).toBe(true)
      expect(originalDocumentPath(displacedId)).toBe('dst/a.ts')
      expect(getDocumentDraft(adapter, displacedId)?.missing).toBe(true)
      expect(getDocumentDraft(adapter, 'dst/a.ts')).toBe(moving)
      expect(moving.documentId).toBe('dst/a.ts')

      lock1.release()
      const lock2 = await lock2Promise
      expect(secondLockAcquired).toBe(true)
      lock2.release()

      // Queued save followed the renamed entry dynamically to "dst/a.ts" with reconciled revision "v2"!
      await expect(queuedSave).resolves.toEqual({ status: 'saved', documentId: 'dst/a.ts' })
      expect(savedOrder).toEqual([['dst/a.ts', 'v2']])
    } finally {
      stopA()
      stopB()
    }
  })

  it('never admits a queued save while an overlapping second rename lock is held', async () => {
    let lock2Held = false
    let sawSaveDuringLock2 = false
    const savedCalls: Array<readonly [string, string | undefined]> = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async () => undefined,
      saveDocument: async (id, _text, expected) => {
        if (lock2Held) sawSaveDuringLock2 = true
        savedCalls.push([id, expected])
        return { written: true, nextRevision: 'v-saved' }
      },
    }
    const stop = subscribeDocumentDraft(adapter, 'a/file', () => {})
    try {
      seedDocumentDraft(adapter, 'a/file', { text: 'alpha', revision: 'v1', byteLength: 5 })
      const lock1 = await lockDocumentPaths(adapter, ['a', 'b'])
      const queuedSave = persistDocumentDraft(adapter, 'a/file')
      // Let queuedSave reach its lock wait before queuing the second overlapping move.
      await Promise.resolve()
      await Promise.resolve()
      const lock2Promise = lockDocumentPaths(adapter, ['b', 'c']).then((handle) => {
        lock2Held = true
        return handle
      })

      lock1.commitRename('a', 'b', new Map([['b/file', { kind: 'unchanged', revision: 'v2' }]]))
      lock1.release()
      const lock2 = await lock2Promise
      await Promise.resolve()
      await Promise.resolve()
      expect(sawSaveDuringLock2).toBe(false)

      lock2.commitRename('b', 'c', new Map([['c/file', { kind: 'unchanged', revision: 'v3' }]]))
      lock2Held = false
      lock2.release()
      const result = await queuedSave
      expect(sawSaveDuringLock2).toBe(false)
      expect(savedCalls).toHaveLength(1)
      expect(result).toEqual({ status: 'saved', documentId: savedCalls[0]![0] })
    } finally {
      stop()
    }
  })

  it('an aborted move-lock acquisition reserves nothing and lets queued work proceed', async () => {
    let finishSave: (() => void) | undefined
    const adapter: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async () => undefined,
      saveDocument: (_id, _text, _expected) =>
        new Promise((resolve) => {
          finishSave = () => resolve({ written: true, nextRevision: 'v2' })
        }),
    }
    const stop = subscribeDocumentDraft(adapter, 'a/file', () => {})
    try {
      // Abort while an overlapping lock is held: rejects, and the holder's release leaves nothing behind.
      const held = await lockDocumentPaths(adapter, ['a'])
      const waiting = new AbortController()
      const abandoned = lockDocumentPaths(adapter, ['a', 'b'], { signal: waiting.signal })
      waiting.abort(new Error('revoked'))
      await expect(abandoned).rejects.toThrow('revoked')
      held.release()
      ;(await lockDocumentPaths(adapter, ['b'])).release()

      // Abort while draining an in-flight save: the reservation goes away and a later lock is granted.
      const draft = seedDocumentDraft(adapter, 'a/file', {
        text: 'alpha',
        revision: 'v1',
        byteLength: 5,
      })
      replaceDraft(draft, 'alpha edited')
      const saving = persistDocumentDraft(adapter, 'a/file')
      await Promise.resolve()
      await Promise.resolve()
      const draining = new AbortController()
      const reserved = lockDocumentPaths(adapter, ['a'], { signal: draining.signal })
      await Promise.resolve()
      // Queued behind the reservation, so only the abort's wakeup lets it proceed.
      const next = lockDocumentPaths(adapter, ['a'])
      draining.abort(new Error('revoked'))
      await expect(reserved).rejects.toThrow('revoked')
      finishSave?.()
      await expect(saving).resolves.toEqual({ status: 'saved' })
      ;(await next).release()

      // An already-aborted signal rejects before anything is reserved.
      await expect(
        lockDocumentPaths(adapter, ['a'], { signal: AbortSignal.abort(new Error('gone')) }),
      ).rejects.toThrow('gone')
      ;(await lockDocumentPaths(adapter, ['a'])).release()
    } finally {
      stop()
    }
  })

  it('rechecks autosave eligibility after move locks and blocks saves on read-error reconciliation', async () => {
    const savedCalls: Array<readonly [string, string | undefined]> = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async () => undefined,
      saveDocument: async (id, _text, expected) => {
        savedCalls.push([id, expected])
        return { written: true, nextRevision: 'v-new' }
      },
    }
    const stopA = subscribeDocumentDraft(adapter, 'b/missing.ts', () => {})
    const stopB = subscribeDocumentDraft(adapter, 'b/err.ts', () => {})
    try {
      const missingDraft = seedDocumentDraft(adapter, 'a/missing.ts', {
        text: 'm',
        revision: 'v1',
        byteLength: 1,
      })
      const errDraft = seedDocumentDraft(adapter, 'a/err.ts', {
        text: 'e',
        revision: 'v1',
        byteLength: 1,
      })
      replaceDraft(missingDraft, 'm-edited')
      replaceDraft(errDraft, 'e-edited')

      const lock = await lockDocumentPaths(adapter, ['a', 'b'])
      const queuedMissingAuto = persistDocumentDraft(adapter, 'a/missing.ts', { autosave: true })
      const queuedErrorAuto = persistDocumentDraft(adapter, 'a/err.ts', { autosave: true })
      await Promise.resolve()

      lock.commitRename(
        'a',
        'b',
        new Map<
          string,
          { readonly kind: 'missing' } | { readonly kind: 'error'; readonly message: string }
        >([
          ['b/missing.ts', { kind: 'missing' }],
          ['b/err.ts', { kind: 'error', message: 'read failed' }],
        ]),
      )
      lock.release()

      await expect(queuedMissingAuto).resolves.toEqual({ status: 'skipped' })
      await expect(queuedErrorAuto).resolves.toEqual({ status: 'skipped' })
      expect(savedCalls).toEqual([])
      expect(getDocumentDraft(adapter, 'b/err.ts')?.error?.message).toBe('read failed')

      // Explicit Save on an unreconciled read failure stays blocked until reconciled.
      await expect(persistDocumentDraft(adapter, 'b/err.ts')).resolves.toEqual({
        status: 'skipped',
      })
      expect(savedCalls).toEqual([])

      // Queued Keep Mine on a deletion conflict also skips when move reconciliation reports a read error.
      const deletionConflict = {
        documentId: 'a/del.ts',
        diskText: undefined,
        diskRevision: undefined,
      }
      const stopC = subscribeDocumentDraft(adapter, 'b/del.ts', () => {})
      try {
        const delDraft = seedDocumentDraft(adapter, 'a/del.ts', {
          text: 'd',
          revision: 'v1',
          byteLength: 1,
        })
        replaceDraft(delDraft, 'd-edited')
        delDraft.conflict = deletionConflict
        const lock2 = await lockDocumentPaths(adapter, ['a', 'b'])
        const queuedKeepMine = resolveDocumentConflict(
          adapter,
          'a/del.ts',
          deletionConflict,
          'keep-mine',
        )
        await Promise.resolve()
        lock2.commitRename(
          'a',
          'b',
          new Map([['b/del.ts', { kind: 'error', message: 'read failed' }]]),
        )
        lock2.release()
        await expect(queuedKeepMine).resolves.toEqual({ status: 'skipped' })
        expect(savedCalls).toEqual([])
      } finally {
        stopC()
      }

      // Explicit Save on a missing move destination recreates it intentionally.
      await expect(persistDocumentDraft(adapter, 'b/missing.ts')).resolves.toEqual({
        status: 'saved',
      })
      expect(savedCalls).toEqual([['b/missing.ts', undefined]])
    } finally {
      stopA()
      stopB()
    }
  })

  it('preserves unresolved recovery conflicts across re-checkpointing and reopen', async () => {
    const adapter1: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async () => ({
        text: 'guest-v2',
        revision: 'v2',
        byteLength: 8,
        recoveredDraft: {
          text: 'mine',
          baseRevision: 'v1',
          baseText: 'orig-v1',
          conflictWithDisk: true,
        },
      }),
      saveDocument: async () => ({ written: true, nextRevision: 'v3' }),
    }
    const stop1 = subscribeDocumentDraft(adapter1, 'doc.ts', () => {})
    try {
      const draft1 = (await loadDocumentDraft(adapter1, 'doc.ts'))!
      expect(draft1.conflict).toMatchObject({ diskText: 'guest-v2', diskRevision: 'v2' })

      const checkpoints = getDirtyDocumentSnapshots(adapter1)
      expect(checkpoints).toHaveLength(1)
      const cp = checkpoints[0]!
      expect(cp.baseRevision).toBe('v1')
      expect(cp.baseText).toBe('orig-v1')
      expect(cp.conflictWithDisk).toBe(true)

      // Reopen against the same disk text using the re-checkpointed snapshot: baseText !== diskText still holds.
      const saveSpy = vi.fn(async () => ({ written: true as const, nextRevision: 'v3' }))
      const adapter2: EditorDocumentAdapter = {
        getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
        loadDocument: async () => ({
          text: 'guest-v2',
          revision: 'v2',
          byteLength: 8,
          recoveredDraft: {
            text: cp.text,
            baseRevision: cp.baseRevision,
            baseText: cp.baseText,
            conflictWithDisk: cp.baseText !== 'guest-v2' || cp.conflictWithDisk,
          },
        }),
        saveDocument: saveSpy,
      }
      const stop2 = subscribeDocumentDraft(adapter2, 'doc.ts', () => {})
      try {
        const draft2 = (await loadDocumentDraft(adapter2, 'doc.ts'))!
        expect(draft2.conflict).toMatchObject({ diskText: 'guest-v2', diskRevision: 'v2' })
        await expect(persistDocumentDraft(adapter2, 'doc.ts', { autosave: true })).resolves.toEqual(
          {
            status: 'skipped',
          },
        )
        expect(saveSpy).not.toHaveBeenCalled()
      } finally {
        stop2()
      }
    } finally {
      stop1()
    }
  })

  it('preserves a dirty destination draft on promotion and publishes committed save state before notifying', async () => {
    const observedDuringPromote: Array<{
      readonly from: string
      readonly to: string
      readonly missing: boolean | undefined
      readonly revision: string | undefined
      readonly unconfirmed: boolean | undefined
    }> = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
      loadDocument: async () => undefined,
      saveDocument: async () => ({
        written: true,
        nextRevision: 'v2',
        durable: false,
        durabilityError: 'checkpoint failed',
        savedDocumentId: 'b/file',
      }),
      onDocumentPromoted(from, to) {
        const entry = getDocumentDraft(adapter, to)
        observedDuringPromote.push({
          from,
          to,
          missing: entry?.missing,
          revision: entry?.revision,
          unconfirmed: entry?.unconfirmed,
        })
      },
    }
    const stopDest = subscribeDocumentDraft(adapter, 'b/file', () => {})
    const stopDetached = subscribeDocumentDraft(adapter, '\0detached/b/file', () => {})
    try {
      seedDocumentDraft(adapter, 'b/file', {
        text: '',
        revision: undefined,
        byteLength: 0,
        missing: true,
        recoveredDraft: { text: 'existing unsaved draft', baseRevision: undefined },
      })
      seedDocumentDraft(adapter, '\0detached/b/file', {
        text: '',
        revision: undefined,
        byteLength: 0,
        missing: true,
        recoveredDraft: { text: 'promoted detached draft', baseRevision: undefined },
      })

      await expect(persistDocumentDraft(adapter, '\0detached/b/file')).resolves.toEqual({
        status: 'saved',
        durable: false,
        documentId: 'b/file',
      })

      const promotedEvent = observedDuringPromote.find((e) => e.from === '\0detached/b/file')
      expect(promotedEvent).toEqual({
        from: '\0detached/b/file',
        to: 'b/file',
        missing: false,
        revision: 'v2',
        unconfirmed: true,
      })

      const dirtySnapshots = getDirtyDocumentSnapshots(adapter)
      expect(dirtySnapshots).toHaveLength(2)
      expect(
        dirtySnapshots.some(
          (s) => s.documentId === 'b/file' && s.text === 'promoted detached draft',
        ),
      ).toBe(true)
      expect(
        dirtySnapshots.some(
          (s) => s.documentId.startsWith('\0displaced:') && s.text === 'existing unsaved draft',
        ),
      ).toBe(true)
    } finally {
      stopDest()
      stopDetached()
    }
  })

  it('discards dirty drafts cleanly via discardDocumentDraft so reopening reads fresh disk state', async () => {
    let diskText = 'initial'
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: diskText, revision: 'r1', byteLength: diskText.length }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }

    const entry = await loadDocumentDraft(adapter, 'doc.ts')
    expect(entry).toBeDefined()
    const snap = entry!.buffer.getSnapshot()
    entry!.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, snap.length)]), [
      { from: 0, to: snap.length, text: 'dirty edits' },
    ])
    expect(isDraftEntryDirty(entry!)).toBe(true)
    expect(getOpenDocumentDraftIds(adapter)).toEqual(['doc.ts'])

    discardDocumentDraft(adapter, 'doc.ts')
    expect(getDocumentDraft(adapter, 'doc.ts')).toBeUndefined()
    expect(getOpenDocumentDraftIds(adapter)).toEqual([])

    diskText = 'fresh from disk'
    const reopened = await loadDocumentDraft(adapter, 'doc.ts')
    expect(reopened?.buffer.materializeFullText()).toBe('fresh from disk')
    expect(isDraftEntryDirty(reopened!)).toBe(false)
  })

  it('reconciles clean reloads, matching dirty text, conflicts, and deletions via syncDocumentDraftFromDisk', async () => {
    const events: Array<{ readonly kind: string; readonly documentId: string }> = []
    const reloaded: string[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'v3', revision: 'r3', byteLength: 2 }),
      saveDocument: async () => ({ written: true, nextRevision: 'r4' }),
      onDocumentReloaded: (id) => reloaded.push(id),
    }
    const stopStore = subscribeDraftStore(adapter, (ev) => events.push(ev))
    try {
      const entry = seedDocumentDraft(adapter, 'sync.ts', {
        text: 'v1',
        revision: 'r1',
        byteLength: 2,
      })

      // 1. Clean draft reloads silently from disk.
      expect(
        syncDocumentDraftFromDisk(adapter, 'sync.ts', {
          text: 'v2',
          revision: 'r2',
          byteLength: 2,
        }),
      ).toBe('reloaded')
      expect(entry.buffer.materializeFullText()).toBe('v2')
      expect(entry.revision).toBe('r2')
      expect(isDraftEntryDirty(entry)).toBe(false)

      // 2. User edit emits "edit" event on store subscriber.
      const snap = entry.buffer.getSnapshot()
      entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, snap.length)]), [
        { from: 0, to: snap.length, text: 'mine' },
      ])
      expect(events.some((e) => e.kind === 'edit' && e.documentId === 'sync.ts')).toBe(true)

      // 3. External change under dirty buffer sets conflict.
      expect(
        syncDocumentDraftFromDisk(adapter, 'sync.ts', {
          text: 'v3',
          revision: 'r3',
          byteLength: 2,
        }),
      ).toBe('conflict')
      expect(entry.conflict).toEqual({ documentId: 'sync.ts', diskText: 'v3', diskRevision: 'r3' })

      // 4. Deleting file clears conflict and marks missing while preserving unsaved buffer.
      expect(syncDocumentDraftFromDisk(adapter, 'sync.ts', undefined)).toBe('missing')
      expect(entry.missing).toBe(true)
      expect(entry.conflict).toBeUndefined()
      expect(entry.revision).toBeUndefined()
      expect(entry.buffer.materializeFullText()).toBe('mine')

      // 5. File reappearing with identical text marks clean.
      expect(
        syncDocumentDraftFromDisk(adapter, 'sync.ts', {
          text: 'mine',
          revision: 'r4',
          byteLength: 4,
        }),
      ).toBe('marked-clean')
      expect(entry.missing).toBe(false)
      expect(entry.revision).toBe('r4')
      expect(isDraftEntryDirty(entry)).toBe(false)

      // 6. Take-theirs invokes onDocumentReloaded.
      const snap2 = entry.buffer.getSnapshot()
      entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap2, 0, snap2.length)]), [
        { from: 0, to: snap2.length, text: 'local' },
      ])
      syncDocumentDraftFromDisk(adapter, 'sync.ts', { text: 'v3', revision: 'r3', byteLength: 2 })
      const res = await resolveDocumentConflict(adapter, 'sync.ts', entry.conflict!, 'take-theirs')
      expect(res).toEqual({ status: 'reloaded' })
      expect(reloaded).toEqual(['sync.ts'])
    } finally {
      stopStore()
    }
  })

  it('forwards headerSlot, tab icon/context callbacks, readOnly, and emptyState in EditorWorkbench', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'line1\nline2\nline3', revision: 'r1', byteLength: 17 }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }
    const groupsState = createSubscribable<EditorGroupsSnapshot>({
      activeGroupId: 'main',
      root: {
        kind: 'group',
        id: 'main',
        selectedTabId: 'a.ts',
        tabs: [
          {
            id: 'a.ts',
            documentId: 'a.ts',
            kind: 'file',
            path: 'a.ts',
            label: 'a.ts',
            title: 'a.ts',
          },
        ],
      },
    })
    const groups: EditorGroupAdapter = {
      groups: groupsState,
      selectTab: () => {},
      openDocument: () => {},
      closeTabs: () => {},
      pinTab: () => {},
      placeTab: () => {},
    }
    const onTabContextMenu = vi.fn()
    const host = mount(
      <EditorWorkbench
        documents={adapter}
        groups={groups}
        highlighting={false}
        readOnly={true}
        headerSlot={<nav data-testid='custom-crumbs'>a.ts</nav>}
        renderTabIcon={(tab) => <span data-testid='custom-tab-icon'>{tab.label}</span>}
        tabTestId={() => 'custom-editor-tab'}
        dirtyTestId={(tab, active) => (active ? `dirty-${tab.id}` : undefined)}
        onReorderTab={(_gid, _from, _to, _tabId) => {}}
        onTabContextMenu={(tab, event) => {
          const _div: HTMLDivElement = event.currentTarget
          onTabContextMenu(tab, _div)
        }}
        hostTestId='custom-editor-host'
        emptyState={<div data-testid='custom-empty'>Nothing open</div>}
      />,
    )
    await act(async () => {})

    expect(host.querySelector('[data-testid="custom-crumbs"]')?.textContent).toBe('a.ts')
    expect(host.querySelector('[data-testid="custom-tab-icon"]')?.textContent).toBe('a.ts')
    expect(host.querySelector('[data-testid="custom-editor-tab"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="custom-editor-host"]')).not.toBeNull()
    expect(host.querySelector('[data-wb-editor]')?.getAttribute('data-readonly')).toBe('true')

    const tabEl = host.querySelector<HTMLElement>('[data-testid="custom-editor-tab"]')
    tabEl?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(onTabContextMenu).toHaveBeenCalledTimes(1)

    await act(async () => {
      groupsState.set({
        activeGroupId: 'main',
        root: { kind: 'group', id: 'main', selectedTabId: null, tabs: [] },
      })
    })
    expect(host.querySelector('[data-testid="custom-empty"]')?.textContent).toBe('Nothing open')
  })

  it('keeps open missing drafts live across tab switches until closed, then disposes them', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'content', revision: 'r1', byteLength: 7 }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }
    const track = trackOpenDocumentDrafts(adapter)
    track(new Set(['gone.ts']))
    const unsub = subscribeDocumentDraft(adapter, 'gone.ts', () => {})
    seedDocumentDraft(adapter, 'gone.ts', { text: 'content', revision: 'r1', byteLength: 7 })
    expect(syncDocumentDraftFromDisk(adapter, 'gone.ts', undefined)).toBe('missing')

    // Switching away unsubscribes the view, but the open missing tab stays live so its badge & text persist.
    unsub()
    await Promise.resolve()
    expect(getDocumentDraft(adapter, 'gone.ts')?.missing).toBe(true)
    expect(getDocumentDraft(adapter, 'gone.ts')?.buffer.materializeFullText()).toBe('content')

    // Closing the tab disposes the clean missing draft on the next microtask.
    track(new Set())
    await Promise.resolve()
    expect(getDocumentDraft(adapter, 'gone.ts')).toBeUndefined()
  })

  it('suppresses mouse auto-focus on narrowViewport while keeping keyboard focus', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async (id) => ({ text: `body of ${id}`, revision: `r-${id}`, byteLength: 12 }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }
    const groupsState = createSubscribable<EditorGroupsSnapshot>({
      activeGroupId: 'main',
      root: {
        kind: 'group',
        id: 'main',
        selectedTabId: 'a.ts',
        tabs: [
          {
            id: 'a.ts',
            documentId: 'a.ts',
            kind: 'file',
            path: 'a.ts',
            label: 'a.ts',
            title: 'a.ts',
          },
          {
            id: 'b.ts',
            documentId: 'b.ts',
            kind: 'file',
            path: 'b.ts',
            label: 'b.ts',
            title: 'b.ts',
          },
        ],
      },
    })
    const groups: EditorGroupAdapter = {
      groups: groupsState,
      selectTab: (_gid, tabId) => {
        const cur = groupsState.getSnapshot()
        if (cur.root.kind !== 'group') return
        groupsState.set({ ...cur, root: { ...cur.root, selectedTabId: tabId } })
      },
      openDocument: () => {},
      closeTabs: () => {},
      pinTab: () => {},
      placeTab: () => {},
    }
    let liveEditor: Editor | null = null
    const host = mount(
      <EditorWorkbench
        documents={adapter}
        groups={groups}
        highlighting={false}
        narrowViewport={true}
        onEditorReady={(ed) => {
          liveEditor = ed
        }}
      />,
    )
    await act(async () => {})
    expect(liveEditor).not.toBeNull()
    const focusSpy = vi.spyOn(liveEditor!, 'focus')

    const tabButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    await act(async () => {
      tabButtons[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(focusSpy).not.toHaveBeenCalled()

    await act(async () => {
      tabButtons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
    })
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('prevents queued or in-flight saves from writing or reinserting a discarded draft', async () => {
    let releaseFirstSave: (() => void) | undefined
    const savedCalls: { readonly id: string; readonly text: string }[] = []
    const promoted: string[] = []
    const durableSaves: string[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'initial', revision: 'r1', byteLength: 7 }),
      saveDocument: async (id, text) => {
        savedCalls.push({ id, text })
        if (savedCalls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSave = resolve
          })
          return { written: true, nextRevision: 'r2', savedDocumentId: 'promoted.ts' }
        }
        return { written: true, nextRevision: 'r3' }
      },
      onDocumentPromoted: (from, to) => promoted.push(`${from}->${to}`),
      onDurableSave: (id) => durableSaves.push(id),
    }
    const events: DraftStoreChangeEvent[] = []
    const stop = subscribeDraftStore(adapter, (ev) => events.push(ev))
    try {
      const entry = seedDocumentDraft(adapter, 'draft.ts', {
        text: 'initial',
        revision: 'r1',
        byteLength: 7,
      })
      const snap = entry.buffer.getSnapshot()
      entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, snap.length)]), [
        { from: 0, to: snap.length, text: 'discard-me' },
      ])

      // Start an in-flight save AND queue a second save behind it, then discard immediately.
      const firstSave = persistDocumentDraft(adapter, 'draft.ts')
      const queuedSave = persistDocumentDraft(adapter, 'draft.ts')
      await Promise.resolve()
      discardDocumentDraft(adapter, 'draft.ts')
      events.length = 0

      // Release the in-flight save; neither save may promote/reinsert, fire callbacks, or run the queued save.
      releaseFirstSave?.()
      expect(await firstSave).toEqual({ status: 'skipped' })
      expect(await queuedSave).toEqual({ status: 'skipped' })
      expect(savedCalls).toHaveLength(1)
      expect(getDocumentDraft(adapter, 'draft.ts')).toBeUndefined()
      expect(getDocumentDraft(adapter, 'promoted.ts')).toBeUndefined()
      expect(promoted).toEqual([])
      expect(durableSaves).toEqual([])
      expect(events).toEqual([])
    } finally {
      stop()
    }
  })

  it('enumerates and reconciles background detached tabs when their disk file is deleted', async () => {
    let diskMissing = false
    const savedBodies: string[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () =>
        diskMissing
          ? { text: '', revision: undefined, byteLength: 0, missing: true }
          : { text: 'important content', revision: 'r1', byteLength: 17 },
      saveDocument: async (_id, text) => {
        savedBodies.push(text)
        return { written: true, nextRevision: 'r2' }
      },
    }
    const track = trackOpenDocumentDrafts(adapter)
    track(new Set(['bg.ts']))
    const unsub = subscribeDocumentDraft(adapter, 'bg.ts', () => {})
    seedDocumentDraft(adapter, 'bg.ts', {
      text: 'important content',
      revision: 'r1',
      byteLength: 17,
    })

    // Switching away from a clean open tab moves it to detached, yet it remains enumerable.
    unsub()
    await Promise.resolve()
    expect(getDocumentDraft(adapter, 'bg.ts')).toBeUndefined()
    expect(getOpenDocumentDraftIds(adapter)).toContain('bg.ts')

    // Disk deletion promotes the detached draft back into live entries with its last buffer intact.
    diskMissing = true
    expect(syncDocumentDraftFromDisk(adapter, 'bg.ts', undefined)).toBe('missing')
    const restored = getDocumentDraft(adapter, 'bg.ts')
    expect(restored?.missing).toBe(true)
    expect(restored?.hasBuffer).toBe(true)
    expect(restored?.buffer.materializeFullText()).toBe('important content')

    // Reselecting the tab keeps the live missing draft with its preserved buffer; explicit save recreates it.
    const resub = subscribeDocumentDraft(adapter, 'bg.ts', () => {})
    try {
      const reselected = await loadDocumentDraft(adapter, 'bg.ts')
      expect(reselected?.missing).toBe(true)
      expect(reselected?.buffer.materializeFullText()).toBe('important content')
      expect(await persistDocumentDraft(adapter, 'bg.ts')).toEqual({ status: 'saved' })
      expect(savedBodies).toEqual(['important content'])
      expect(getDocumentDraft(adapter, 'bg.ts')?.missing).toBe(false)
    } finally {
      resub()
    }

    track(new Set())
    await Promise.resolve()
  })

  it('applies updated readOnly and languageId metadata when a dirty buffer matches disk', async () => {
    const saves: string[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'hello', revision: 'r1', byteLength: 5 }),
      saveDocument: async (id) => {
        saves.push(id)
        return { written: true, nextRevision: 'r3' }
      },
    }
    const entry = seedDocumentDraft(adapter, 'meta.ts', {
      text: 'hello',
      revision: 'r1',
      byteLength: 5,
      languageId: 'typescript',
      readOnly: false,
    })
    const snap = entry.buffer.getSnapshot()
    entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, snap.length)]), [
      { from: 0, to: snap.length, text: 'matched' },
    ])

    expect(
      syncDocumentDraftFromDisk(adapter, 'meta.ts', {
        text: 'matched',
        revision: 'r2',
        byteLength: 7,
        languageId: 'json',
        readOnly: true,
      }),
    ).toBe('marked-clean')
    expect(entry.readOnly).toBe(true)
    expect(entry.languageId).toBe('json')
    expect(await persistDocumentDraft(adapter, 'meta.ts')).toEqual({ status: 'skipped' })
    expect(saves).toEqual([])
  })

  it('keeps split adapter pane scroll positions independent across document swaps', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async (id) => ({
        text: Array.from({ length: 80 }, (_, idx) => `${id} line ${idx + 1}`).join('\n'),
        revision: 'r1',
        byteLength: 800,
      }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }

    const syncOpenTabs = trackOpenDocumentDrafts(adapter)
    syncOpenTabs(new Set(['shared.ts', 'other.ts']))

    let paneAEditor: Editor | null = null
    let paneBEditor: Editor | null = null
    let paneAAttachment:
      | Parameters<NonNullable<React.ComponentProps<typeof CodeEditor>['onAttached']>>[1]
      | null = null
    let paneBAttachment:
      | Parameters<NonNullable<React.ComponentProps<typeof CodeEditor>['onAttached']>>[1]
      | null = null
    const renderSplit = (docId: string) => (
      <>
        <CodeEditor
          adapter={adapter}
          documentId={docId}
          highlighting={false}
          onEditorReady={(ed) => {
            if (ed) paneAEditor = ed
          }}
          onAttached={(_ed, att) => {
            paneAAttachment = att
          }}
        />
        <CodeEditor
          adapter={adapter}
          documentId={docId}
          highlighting={false}
          onEditorReady={(ed) => {
            if (ed) paneBEditor = ed
          }}
          onAttached={(_ed, att) => {
            paneBAttachment = att
          }}
        />
      </>
    )

    mount(renderSplit('shared.ts'))
    await act(async () => {})
    expect(paneAEditor).not.toBeNull()
    expect(paneBEditor).not.toBeNull()
    expect(paneAAttachment!.session).not.toBe(paneBAttachment!.session)
    expect(paneAAttachment!.session.getTextSnapshot().materializeFullText()).toBe(
      paneBAttachment!.session.getTextSnapshot().materializeFullText(),
    )

    // Simulate distinct live scroll positions on the two panes before swapping away and back.
    vi.spyOn(paneAEditor!, 'getScrollPosition').mockReturnValue({ left: 0, top: 200 })
    vi.spyOn(paneBEditor!, 'getScrollPosition').mockReturnValue({ left: 0, top: 500 })
    const attachASpy = vi.spyOn(paneAEditor!, 'attachSession')
    const attachBSpy = vi.spyOn(paneBEditor!, 'attachSession')

    await act(async () => {
      rerender(renderSplit('other.ts'))
    })
    await act(async () => {})
    await act(async () => {
      rerender(renderSplit('shared.ts'))
    })
    await act(async () => {})

    expect(attachASpy.mock.calls.at(-1)?.[1]?.scrollPosition?.top).toBe(200)
    expect(attachBSpy.mock.calls.at(-1)?.[1]?.scrollPosition?.top).toBe(500)
    syncOpenTabs(new Set())
  })

  it('honors explicit pen focus on narrowViewport', async () => {
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'pen focus', revision: 'r1', byteLength: 9 }),
      saveDocument: async () => ({ written: true, nextRevision: 'r2' }),
    }

    let penEditor: Editor | null = null
    mount(
      <CodeEditor
        adapter={adapter}
        documentId='pen.ts'
        highlighting={false}
        narrowViewport={true}
        focusDecision={{ shouldFocusEditor: true, origin: 'pen' }}
        focusSeq={1}
        onEditorReady={(ed) => {
          penEditor = ed
        }}
      />,
    )
    await act(async () => {})
    expect(penEditor).not.toBeNull()
    const focusSpy = vi.spyOn(penEditor!, 'focus')
    await act(async () => {
      rerender(
        <CodeEditor
          adapter={adapter}
          documentId='pen.ts'
          highlighting={false}
          narrowViewport={true}
          focusDecision={{ shouldFocusEditor: true, origin: 'pen' }}
          focusSeq={2}
          onEditorReady={(ed) => {
            penEditor = ed
          }}
        />,
      )
    })
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps a draft dirty and recoverable when undone while its save is in flight', async () => {
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const saved: string[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'a', revision: 'r1', byteLength: 1 }),
      async saveDocument(_id, text) {
        saved.push(text)
        writeStarted.resolve()
        await releaseWrite.promise
        return { written: true as const, nextRevision: 'r2' }
      },
    }

    const entry = seedDocumentDraft(adapter, 'undo-inflight.ts', {
      text: 'a',
      revision: 'r1',
      byteLength: 1,
    })
    const snapshot = entry.buffer.getSnapshot()
    entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snapshot, 1, 1)]), [
      { from: 1, to: 1, text: 'b' },
    ])
    expect(isDraftEntryDirty(entry)).toBe(true)

    const pendingSave = persistDocumentDraft(adapter, 'undo-inflight.ts')
    await writeStarted.promise

    // Undo back to the previous disk text while the edited snapshot is still in flight.
    entry.buffer.undo()
    expect(entry.buffer.materializeFullText()).toBe('a')
    expect(entry.buffer.isDirty()).toBe(false)
    expect(isDraftEntryDirty(entry)).toBe(true)
    expect(getDirtyDocumentSnapshots(adapter)).toEqual([
      expect.objectContaining({ documentId: 'undo-inflight.ts', text: 'a' }),
    ])

    releaseWrite.resolve()
    expect(await pendingSave).toEqual({ status: 'saved' })
    expect(saved).toEqual(['ab'])
    expect(isDraftEntryDirty(entry)).toBe(true)
    expect(getDirtyDocumentSnapshots(adapter)).toEqual([
      expect.objectContaining({ documentId: 'undo-inflight.ts', text: 'a' }),
    ])

    // Undoing and redoing back to the saved snapshot before completion must report clean inside onDurableSave and subscribers.
    const write2Started = Promise.withResolvers<void>()
    const releaseWrite2 = Promise.withResolvers<void>()
    const dirtyAtDurableSave: boolean[] = []
    const dirtyAtNotify: boolean[] = []
    const adapter2: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'a', revision: 'r1', byteLength: 1 }),
      async saveDocument() {
        write2Started.resolve()
        await releaseWrite2.promise
        return { written: true as const, nextRevision: 'r2' }
      },
      onDurableSave() {
        dirtyAtDurableSave.push(isDraftEntryDirty(entry2))
      },
    }
    const entry2 = seedDocumentDraft(adapter2, 'undo-redo-inflight.ts', {
      text: 'a',
      revision: 'r1',
      byteLength: 1,
    })
    const stopSub = subscribeDocumentDraft(adapter2, 'undo-redo-inflight.ts', () => {
      dirtyAtNotify.push(isDraftEntryDirty(entry2))
    })
    const snap2 = entry2.buffer.getSnapshot()
    entry2.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap2, 1, 1)]), [
      { from: 1, to: 1, text: 'b' },
    ])
    const pendingSave2 = persistDocumentDraft(adapter2, 'undo-redo-inflight.ts')
    await write2Started.promise
    entry2.buffer.undo()
    entry2.buffer.redo()
    dirtyAtNotify.length = 0
    releaseWrite2.resolve()
    expect(await pendingSave2).toEqual({ status: 'saved' })
    expect(dirtyAtDurableSave).toEqual([false])
    expect(dirtyAtNotify.every((dirty) => !dirty)).toBe(true)
    expect(isDraftEntryDirty(entry2)).toBe(false)
    expect(getDirtyDocumentSnapshots(adapter2)).toEqual([])
    stopSub()
  })

  it('re-evaluates persistDocumentDraft canWrite after queuing and path lock release', async () => {
    const writes: string[] = []
    let canWriteCalls = 0
    const adapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'base', revision: 'r1', byteLength: 4 }),
      async saveDocument(_id, text) {
        writes.push(text)
        return { written: true as const, nextRevision: 'r2' }
      },
    }

    const entry = seedDocumentDraft(adapter, 'src/locked.ts', {
      text: 'base',
      revision: 'r1',
      byteLength: 4,
    })
    const snapshot = entry.buffer.getSnapshot()
    entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snapshot, 4, 4)]), [
      { from: 4, to: 4, text: '!' },
    ])

    let autosaveEnabled = true
    const lock = await lockDocumentPaths(adapter, ['src'])
    const queued = persistDocumentDraft(adapter, 'src/locked.ts', {
      autosave: true,
      canWrite: () => {
        canWriteCalls += 1
        return autosaveEnabled
      },
    })

    // Advance microtasks so the queued save passes its pre-lock check and blocks on lockDocumentPaths.
    await Promise.resolve()
    await Promise.resolve()
    expect(canWriteCalls).toBe(2)
    expect(writes).toEqual([])

    autosaveEnabled = false
    lock.release()

    expect(await queued).toEqual({ status: 'skipped' })
    expect(canWriteCalls).toBe(3)
    expect(writes).toEqual([])
  })

  it('handles reselect-before-watcher deletion, discard in checkpoint subscriber, read-only conflicts, and CRLF disk parity', async () => {
    // 1. Reselecting a deleted background tab before watcher sync preserves its buffer for Save.
    let missingOnDisk = false
    const savedTexts: string[] = []
    const bgAdapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () =>
        missingOnDisk
          ? { text: '', revision: undefined, byteLength: 0, missing: true }
          : { text: 'keep me', revision: 'r1', byteLength: 7 },
      saveDocument: async (_id, text) => {
        savedTexts.push(text)
        return { written: true, nextRevision: 'r2' }
      },
    }
    const track = trackOpenDocumentDrafts(bgAdapter)
    track(new Set(['race.ts']))
    const unsubA = subscribeDocumentDraft(bgAdapter, 'race.ts', () => {})
    seedDocumentDraft(bgAdapter, 'race.ts', { text: 'keep me', revision: 'r1', byteLength: 7 })
    unsubA()
    await Promise.resolve()

    missingOnDisk = true
    const unsubB = subscribeDocumentDraft(bgAdapter, 'race.ts', () => {})
    try {
      const loaded = await loadDocumentDraft(bgAdapter, 'race.ts')
      expect(loaded?.missing).toBe(true)
      expect(loaded?.hasBuffer).toBe(true)
      expect(loaded?.buffer.materializeFullText()).toBe('keep me')
      expect(await persistDocumentDraft(bgAdapter, 'race.ts')).toEqual({ status: 'saved' })
      expect(savedTexts).toEqual(['keep me'])
    } finally {
      unsubB()
      track(new Set())
      await Promise.resolve()
    }

    // 2. Discarding inside the save-checkpoint subscriber prevents promotion and completion hooks.
    const promoted: string[] = []
    const durableSaves: string[] = []
    const cbAdapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'a', revision: 'r1', byteLength: 1 }),
      saveDocument: async () => ({
        written: true,
        nextRevision: 'r2',
        savedDocumentId: 'new-id.ts',
      }),
      onDocumentPromoted: (from, to) => promoted.push(`${from}->${to}`),
      onDurableSave: (id) => durableSaves.push(id),
    }
    const cbEntry = seedDocumentDraft(cbAdapter, 'old-id.ts', {
      text: 'a',
      revision: 'r1',
      byteLength: 1,
    })
    const cbSnap = cbEntry.buffer.getSnapshot()
    cbEntry.buffer.applyEdits(createSelectionSet([createAnchorSelection(cbSnap, 0, 1)]), [
      { from: 0, to: 1, text: 'b' },
    ])
    let armedDiscard = true
    const stopCb = subscribeDraftStore(cbAdapter, (ev) => {
      if (armedDiscard && ev.kind === 'state' && ev.documentId === 'old-id.ts') {
        armedDiscard = false
        discardDocumentDraft(cbAdapter, 'old-id.ts')
      }
    })
    try {
      expect(await persistDocumentDraft(cbAdapter, 'old-id.ts')).toEqual({ status: 'skipped' })
      expect(getDocumentDraft(cbAdapter, 'new-id.ts')).toBeUndefined()
      expect(promoted).toEqual([])
      expect(durableSaves).toEqual([])
    } finally {
      stopCb()
    }

    // 3. Read-only metadata on conflicting disk revision blocks Keep Mine; CRLF disk text matches LF buffer.
    const roSaves: string[] = []
    const syncAdapter: EditorDocumentAdapter = {
      getConflict: () => createSubscribable(undefined),
      loadDocument: async () => ({ text: 'one\ntwo', revision: 'r1', byteLength: 7 }),
      saveDocument: async (id) => {
        roSaves.push(id)
        return { written: true, nextRevision: 'r9' }
      },
    }
    const crlfEntry = seedDocumentDraft(syncAdapter, 'crlf.ts', {
      text: 'one\ntwo',
      revision: 'r1',
      byteLength: 7,
    })
    const crlfSnap = crlfEntry.buffer.getSnapshot()
    crlfEntry.buffer.applyEdits(
      createSelectionSet([createAnchorSelection(crlfSnap, 0, crlfSnap.length)]),
      [{ from: 0, to: crlfSnap.length, text: 'alpha\nbeta\ngamma\ndelta' }],
    )
    expect(
      syncDocumentDraftFromDisk(syncAdapter, 'crlf.ts', {
        text: 'alpha\r\nbeta\u2028gamma\u2029delta',
        revision: 'r2',
        byteLength: 27,
      }),
    ).toBe('marked-clean')
    expect(crlfEntry.diskBaselineText).toBe('alpha\r\nbeta\u2028gamma\u2029delta')
    expect(isDraftEntryDirty(crlfEntry)).toBe(false)

    const roSnap = crlfEntry.buffer.getSnapshot()
    crlfEntry.buffer.applyEdits(
      createSelectionSet([createAnchorSelection(roSnap, 0, roSnap.length)]),
      [{ from: 0, to: roSnap.length, text: 'local change' }],
    )
    expect(
      syncDocumentDraftFromDisk(syncAdapter, 'crlf.ts', {
        text: 'locked on disk',
        revision: 'r3',
        byteLength: 14,
        readOnly: true,
      }),
    ).toBe('conflict')
    expect(crlfEntry.readOnly).toBe(true)
    expect(
      await resolveDocumentConflict(syncAdapter, 'crlf.ts', crlfEntry.conflict!, 'keep-mine'),
    ).toEqual({
      status: 'skipped',
    })
    expect(roSaves).toEqual([])
  })

  it('keeps CodeEditor onChange bound to the committed render when a transition suspends', async () => {
    const { adapter } = createEditorDisk('hello')
    seedDocumentDraft(adapter, 'suspense.ts', {
      text: 'hello',
      revision: '1',
      byteLength: 5,
      languageId: 'typescript',
    })
    let editorInstance: Editor | null = null
    const committedCalls: string[] = []
    const uncommittedCalls: string[] = []
    const neverResolves = new Promise<void>(() => {})
    let triggerTransition: (() => void) | null = null

    function Suspender({ active }: { readonly active: boolean }) {
      if (active) throw neverResolves
      return null
    }

    function Harness() {
      const [phase, setPhase] = useState<'committed' | 'suspended'>('committed')
      triggerTransition = () => {
        startTransition(() => {
          setPhase('suspended')
        })
      }
      const handleChange = (_state: unknown, editor: Editor): void => {
        const text = editor.getTextSnapshot().materializeFullText()
        if (phase === 'committed') committedCalls.push(text)
        else uncommittedCalls.push(text)
      }
      return (
        <Suspense fallback={null}>
          <CodeEditor
            adapter={adapter}
            documentId='suspense.ts'
            path='suspense.ts'
            highlighting={false}
            onEditorReady={(editor) => {
              editorInstance = editor
            }}
            onChange={handleChange}
          />
          <Suspender active={phase === 'suspended'} />
        </Suspense>
      )
    }

    mount(<Harness />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(editorInstance).not.toBeNull()
    committedCalls.length = 0
    uncommittedCalls.length = 0

    act(() => {
      triggerTransition?.()
    })

    act(() => {
      editorInstance!.edit({ from: 0, to: 5, text: 'world' })
    })

    expect(committedCalls).toEqual(['world'])
    expect(uncommittedCalls).toEqual([])
  })
})
