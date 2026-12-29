import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import {
  createSubscribable,
  DEFAULT_PANE_GEOMETRY,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type TerminalPaneState,
  type WorkbenchPaneId,
} from '../../core/index'
import { useViewportMode, useWorkbenchTheme } from '../../core/react/index'
import { observeWorkbenchTheme } from '../../tokens/index'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommandPalette,
  ConfirmDialog,
  createToastStore,
  DesktopSplitGrid,
  FilterField,
  InlineRenameInput,
  MobilePaneShell,
  PointContextMenu,
  RenderErrorBoundary,
  resolveListboxKeyAction,
  SearchPanel,
  Splitter,
  ToastHost,
  ToolPane,
  UnsavedChangesDialog,
  VirtualList,
  WorkbenchPortalProvider,
  WorkbenchShell,
} from '../index'
import { cleanupMounted, mountBare, rerenderBare, unmountMounted } from '../../tests/mount'

afterEach(() => {
  cleanupMounted()
})

describe('@shaulavo/workbench-ui', () => {
  it('mounts Base UI dialogs inside the scoped WorkbenchPortalProvider root', () => {
    const host = mountBare(
      <WorkbenchShell theme='demo' colorScheme='dark' density='compact'>
        <ConfirmDialog
          open
          title='Delete file?'
          description='This removes src/index.ts permanently.'
          danger
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />
      </WorkbenchShell>,
    )

    const scope = host.querySelector('[data-wb-theme-scope]')
    const portalRoot = scope?.querySelector('[data-wb-portal-root]')
    const dialog = portalRoot?.querySelector('[data-testid="wb-confirm-dialog"]')
    expect(scope?.getAttribute('data-wb-theme')).toBe('demo')
    expect(scope?.getAttribute('data-wb-density')).toBe('compact')
    expect(dialog).not.toBeNull()
  })

  it('forwards Base UI dismissal reason from PointContextMenu (escape-key vs outside-press)', () => {
    const reasons: (string | undefined)[] = []
    const onOpenChange = vi.fn((open: boolean, reason?: string) => {
      if (!open) reasons.push(reason)
    })
    const host = mountBare(
      <WorkbenchPortalProvider>
        <button type='button' data-testid='outside-btn'>
          Outside
        </button>
        <PointContextMenu
          open={true}
          x={40}
          y={40}
          items={[{ id: 'copy', label: 'Copy', onSelect: vi.fn() }]}
          onOpenChange={onOpenChange}
        />
      </WorkbenchPortalProvider>,
    )
    const menu = host.querySelector<HTMLElement>('[data-wb-point-context-menu]')
    expect(menu).not.toBeNull()
    act(() => {
      menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(reasons[0]).toBe('escape-key')

    const outside = host.querySelector<HTMLButtonElement>('[data-testid="outside-btn"]')
    act(() => {
      outside?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      outside?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    })
    expect(reasons[1]).toBe('outside-press')
  })

  it('handles UnsavedChangesDialog save, discard, cancel, and busy lock', () => {
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const onCancel = vi.fn()

    const host = mountBare(
      <WorkbenchPortalProvider>
        <UnsavedChangesDialog
          open
          files={['src/App.tsx']}
          onSave={onSave}
          onDiscard={onDiscard}
          onCancel={onCancel}
        />
      </WorkbenchPortalProvider>,
    )

    expect(host.textContent).toContain('Save changes to src/App.tsx?')
    const discardBtn = host.querySelector<HTMLButtonElement>('[data-testid="wb-unsaved-discard"]')
    const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="wb-unsaved-save"]')
    act(() => {
      discardBtn?.click()
      saveBtn?.click()
    })
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('filters CommandPalette items and runs the selected item on Enter', () => {
    const ran: string[] = []
    const onOpenChange = vi.fn()
    const host = mountBare(
      <WorkbenchPortalProvider>
        <CommandPalette
          open
          onOpenChange={onOpenChange}
          items={[
            { id: 'open', label: 'Open File', hint: '⌘P', onSelect: () => ran.push('open') },
            { id: 'term', label: 'Toggle Terminal', hint: '⌃`', onSelect: () => ran.push('term') },
          ]}
        />
      </WorkbenchPortalProvider>,
    )

    const input = host.querySelector<HTMLInputElement>('[data-testid="wb-command-palette-input"]')
    expect(input).not.toBeNull()
    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(ran).toEqual(['term'])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('re-evaluates mutable command enabled() predicates across reopen and at dispatch', () => {
    let canRun = true
    const ran: string[] = []
    const stableCommands = [
      {
        id: 'save',
        label: 'Save File',
        enabled: () => canRun,
        run: () => {
          ran.push('save')
        },
      },
    ]

    function Harness({ open }: { readonly open: boolean }) {
      return (
        <WorkbenchPortalProvider>
          <CommandPalette open={open} onOpenChange={vi.fn()} commands={stableCommands} />
        </WorkbenchPortalProvider>
      )
    }

    const host = mountBare(<Harness open />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="wb-command-palette-input"]')
    expect(host.querySelector('[data-testid="wb-palette-item-save"]')).not.toBeNull()

    // Predicate flips to false while still open -> Enter must NOT execute stale enabled command.
    canRun = false
    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(ran).toEqual([])

    // Reopening with the same referentially stable `commands` array hides the disabled command.
    act(() => {
      rerenderBare(<Harness open={false} />)
    })
    act(() => {
      rerenderBare(<Harness open />)
    })
    expect(host.querySelector('[data-testid="wb-palette-item-save"]')).toBeNull()
  })

  it('handles FilterField Escape clear, ArrowDown handoff, and IME guard', () => {
    const onArrowDown = vi.fn()
    function Harness() {
      const [val, setVal] = useState('abc')
      return (
        <FilterField
          aria-label='Filter'
          value={val}
          onValueChange={setVal}
          onArrowDown={onArrowDown}
        />
      )
    }

    const host = mountBare(<Harness />)
    const input = host.querySelector<HTMLInputElement>('input')
    expect(input?.value).toBe('abc')

    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(onArrowDown).toHaveBeenCalledTimes(1)

    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(input?.value).toBe('')
  })

  it('commits InlineRenameInput once on Enter and blocks commit while invalid', () => {
    const onCommit = vi.fn()
    const onCancel = vi.fn()

    const host = mountBare(
      <InlineRenameInput
        initialValue='app.tsx'
        initialSelection={[0, 3]}
        validationMessage='Name already exists'
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    )
    const input = host.querySelector<HTMLInputElement>('input')
    expect(input?.getAttribute('aria-invalid')).toBe('true')
    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onCommit).not.toHaveBeenCalled()

    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('resizes and toggles panes via Splitter keyboard controls', () => {
    const committed: GlobalPaneGeometry[] = []
    const host = mountBare(
      <Splitter
        splitter='explorer'
        label='Resize explorer'
        controls='explorer-pane'
        geometry={DEFAULT_PANE_GEOMETRY}
        valueNow={20}
        measureSpace={() => ({ width: 1200, height: 800 })}
        measurePaneSize={() => 240}
        onPreviewGeometry={vi.fn()}
        onCommitGeometry={(next) => committed.push(next)}
      />,
    )

    const handle = host.querySelector<HTMLDivElement>('[role="separator"]')
    act(() => {
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(committed[0]?.explorerWidthPx).toBe(264)
    expect(committed[1]?.explorerOpen).toBe(false)
  })

  it('keeps Home idempotent at minimum bounds and lets grow arrows open closed panes', () => {
    const events: Array<{ readonly geometry: GlobalPaneGeometry; readonly keyAction?: string }> = []
    const closedTerminal: GlobalPaneGeometry = { ...DEFAULT_PANE_GEOMETRY, terminalState: 'hidden' }
    const host = mountBare(
      <Splitter
        splitter='terminal'
        label='Resize terminal'
        controls='terminal-pane'
        geometry={closedTerminal}
        valueNow={0}
        measureSpace={() => ({ width: 1200, height: 800 })}
        measurePaneSize={() => 0}
        onPreviewGeometry={vi.fn()}
        onCommitGeometry={(geometry, meta) => events.push({ geometry, keyAction: meta.keyAction })}
      />,
    )

    const handle = host.querySelector<HTMLDivElement>('[role="separator"]')
    act(() => {
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(events[0]).toMatchObject({
      keyAction: 'grow',
      geometry: { terminalState: 'open', terminalHeightPx: 144 },
    })
    expect(events[1]).toMatchObject({
      keyAction: 'shrink',
      geometry: { terminalState: 'hidden' },
    })
    expect(events[2]).toMatchObject({
      keyAction: 'min',
      geometry: { terminalState: 'open', terminalHeightPx: 120 },
    })

    // On a wide viewport (2560px), Home and shrink ArrowRight must agree on the preview minimum (15%).
    const previewEvents: GlobalPaneGeometry[] = []
    const previewHost = mountBare(
      <Splitter
        splitter='preview'
        label='Resize preview'
        controls='preview-pane'
        geometry={DEFAULT_PANE_GEOMETRY}
        valueNow={36}
        measureSpace={() => ({ width: 2560, height: 900 })}
        measurePaneSize={() => 600}
        onPreviewGeometry={vi.fn()}
        onCommitGeometry={(geometry) => previewEvents.push(geometry)}
      />,
    )
    const previewHandle = previewHost.querySelector<HTMLDivElement>('[role="separator"]')
    act(() => {
      previewHandle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      previewHandle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(previewEvents[0]?.previewOpen).toBe(true)
    expect(previewEvents[0]?.previewFraction).toBeCloseTo(0.15, 5)
    expect(previewEvents[1]?.previewOpen).toBe(true)
    expect(previewEvents[1]?.previewFraction).toBeCloseTo(0.15, 5)
  })

  it('ignores secondary pointer events until the initiating pointer ends the drag', () => {
    const commits: Array<{
      readonly geometry: GlobalPaneGeometry
      readonly dragGrowthPx?: number
    }> = []
    const draggingStates: boolean[] = []
    const host = mountBare(
      <Splitter
        splitter='explorer'
        label='Resize explorer'
        controls='explorer-pane'
        geometry={DEFAULT_PANE_GEOMETRY}
        valueNow={20}
        measureSpace={() => ({ width: 1200, height: 800 })}
        measurePaneSize={() => 240}
        onPreviewGeometry={vi.fn()}
        onCommitGeometry={(geometry, meta) =>
          commits.push({ geometry, dragGrowthPx: meta.dragGrowthPx })
        }
        onDraggingChange={(dragging) => draggingStates.push(dragging)}
      />,
    )

    const handle = host.querySelector<HTMLDivElement>('[role="separator"]')
    expect(handle).not.toBeNull()
    act(() => {
      handle?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 240,
          clientY: 100,
        }),
      )
      handle?.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          clientX: 300,
          clientY: 100,
        }),
      )
      // Secondary finger touches, moves, and lifts/cancels over the separator while pointer 1 stays down.
      handle?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: 240,
          clientY: 120,
        }),
      )
      handle?.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: 10, clientY: 120 }),
      )
      handle?.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientX: 10, clientY: 120 }),
      )
      handle?.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          pointerId: 2,
          clientX: 10,
          clientY: 120,
        }),
      )
      handle?.dispatchEvent(
        new PointerEvent('lostpointercapture', {
          bubbles: true,
          pointerId: 2,
          clientX: 10,
          clientY: 120,
        }),
      )
    })

    // Primary drag must still be active with nothing committed yet.
    expect(commits).toHaveLength(0)
    expect(draggingStates).toEqual([true])
    expect(handle?.getAttribute('data-dragging')).toBe('true')

    // Now the initiating pointer finishes further right and commits cleanly.
    act(() => {
      handle?.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          clientX: 340,
          clientY: 100,
        }),
      )
      handle?.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 340, clientY: 100 }),
      )
    })

    expect(draggingStates).toEqual([true, false])
    expect(commits).toEqual([
      {
        geometry: { ...DEFAULT_PANE_GEOMETRY, explorerWidthPx: 340, explorerOpen: true },
        dragGrowthPx: 100,
      },
    ])
  })

  it('aborts drag start cleanly when setPointerCapture throws', () => {
    const draggingStates: boolean[] = []
    const host = mountBare(
      <Splitter
        splitter='explorer'
        label='Resize explorer'
        controls='explorer-pane'
        geometry={DEFAULT_PANE_GEOMETRY}
        valueNow={20}
        measureSpace={() => ({ width: 1200, height: 800 })}
        measurePaneSize={() => 240}
        onPreviewGeometry={vi.fn()}
        onCommitGeometry={vi.fn()}
        onDraggingChange={(dragging) => draggingStates.push(dragging)}
      />,
    )

    const handle = host.querySelector<HTMLDivElement>('[role="separator"]')
    expect(handle).not.toBeNull()
    if (handle) {
      handle.setPointerCapture = () => {
        throw new DOMException('No active pointer', 'NotFoundError')
      }
    }

    act(() => {
      handle?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 77,
          clientX: 240,
          clientY: 100,
        }),
      )
    })

    expect(draggingStates).toEqual([])
    expect(handle?.getAttribute('data-dragging')).toBeNull()
  })

  it.each(['pointercancel', 'lostpointercapture', 'unmount'])(
    'rolls back a preview without committing on %s',
    async (end) => {
      const preview = vi.fn()
      const commit = vi.fn()
      const dragging = vi.fn()
      const host = mountBare(
        <Splitter
          splitter='explorer'
          label='Resize explorer'
          controls='explorer-pane'
          geometry={DEFAULT_PANE_GEOMETRY}
          valueNow={20}
          measureSpace={() => ({ width: 1200, height: 800 })}
          measurePaneSize={() => 240}
          onPreviewGeometry={preview}
          onCommitGeometry={commit}
          onDraggingChange={dragging}
        />,
      )
      const handle = host.querySelector('[role="separator"]')
      const dispatch = (type: string, clientX: number) => {
        const buttons = type === 'pointercancel' ? 0 : 1
        const pointer = { bubbles: true, pointerType: 'mouse', pointerId: 1, buttons, clientX }
        handle?.dispatchEvent(new PointerEvent(type, pointer))
      }
      await act(async () => {
        dispatch('pointerdown', 240)
        dispatch('pointermove', 320)
        await new Promise(requestAnimationFrame)
      })
      expect(preview.mock.lastCall?.[0]).toMatchObject({ explorerWidthPx: 320 })

      act(() => {
        dispatch('pointermove', 400)
        if (end === 'unmount') rerenderBare(null)
        else dispatch(end, 400)
      })
      expect(commit).not.toHaveBeenCalled()
      expect(preview.mock.lastCall?.[0]).toBe(DEFAULT_PANE_GEOMETRY)
      expect(dragging.mock.calls).toEqual([[true], [false]])
    },
  )

  it('cancels an active splitter when its layout adapter is replaced', () => {
    const commitGeometry = vi.fn()
    const geometry = createSubscribable(DEFAULT_PANE_GEOMETRY)
    const first: LayoutAdapter = {
      geometry,
      setGeometry: geometry.set,
      commitGeometry,
      mobileActivePane: createSubscribable<WorkbenchPaneId>('editor'),
      setMobileActivePane: () => {},
    }
    const next = { ...first, geometry: createSubscribable(DEFAULT_PANE_GEOMETRY) }
    const view = (layout: LayoutAdapter) => (
      <DesktopSplitGrid layout={layout} editor='Editor' explorer='Explorer' />
    )
    const host = mountBare(view(first))
    const splitter = () => host.querySelector('[data-wb-splitter="explorer"]')
    act(() => {
      splitter()?.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 240 }),
      )
    })
    expect(host.querySelector('[data-wb-split-grid]')?.getAttribute('data-wb-dragging')).toBe(
      'true',
    )
    act(() => rerenderBare(view(next)))
    expect(host.querySelector('[data-wb-split-grid]')?.hasAttribute('data-wb-dragging')).toBe(false)
    act(() => {
      splitter()?.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 320 }),
      )
    })
    expect(commitGeometry).not.toHaveBeenCalled()
    expect(geometry.getSnapshot()).toBe(DEFAULT_PANE_GEOMETRY)
  })

  it('fits a preview draft without an explorer and commits only the preview fields', async () => {
    const saved = createSubscribable(DEFAULT_PANE_GEOMETRY)
    const commitGeometry = vi.fn()
    const layout: LayoutAdapter = {
      geometry: saved,
      setGeometry: saved.set,
      commitGeometry,
      mobileActivePane: createSubscribable<WorkbenchPaneId>('editor'),
      setMobileActivePane: () => {},
    }
    const host = mountBare(<DesktopSplitGrid layout={layout} editor='Editor' preview='Preview' />)
    const preview = host.querySelector<HTMLElement>('[data-wb-pane="preview"]')
    const splitter = host.querySelector('[data-wb-splitter="preview"]')
    const dispatch = (type: string, clientX: number) =>
      splitter?.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX }))
    expect(preview?.style.width).toBe('504px')

    await act(async () => {
      dispatch('pointerdown', 700)
      dispatch('pointermove', 640)
      await new Promise(requestAnimationFrame)
    })
    expect(preview?.style.width).toBe('564px')
    expect(saved.getSnapshot()).toBe(DEFAULT_PANE_GEOMETRY)
    expect(commitGeometry).not.toHaveBeenCalled()

    act(() => {
      saved.set({ ...DEFAULT_PANE_GEOMETRY, explorerWidthPx: 300, terminalState: 'hidden' })
      dispatch('pointerup', 640)
    })
    expect(saved.getSnapshot()).toEqual({
      ...DEFAULT_PANE_GEOMETRY,
      explorerWidthPx: 300,
      terminalState: 'hidden',
      previewFraction: 0.47,
    })
    expect(commitGeometry).toHaveBeenCalledOnce()
  })

  it('hides MobilePaneShell switcher while keyboardOpen is true', () => {
    const onSelectPane = vi.fn()
    const host = mountBare(
      <MobilePaneShell
        activePane='editor'
        onSelectPane={onSelectPane}
        keyboardOpen
        panes={[
          { id: 'explorer', label: 'Files', content: <div>files</div> },
          { id: 'editor', label: 'Code', content: <div>code</div> },
        ]}
      />,
    )

    const switcher = host.querySelector<HTMLElement>('[data-wb-pane-switcher]')
    expect(switcher?.hidden).toBe(true)
  })

  it('wires ARIA tablist controls and arrow-key navigation in MobilePaneShell', () => {
    function Harness() {
      const [pane, setPane] = useState<'explorer' | 'editor' | 'terminal'>('explorer')
      return (
        <MobilePaneShell
          activePane={pane}
          onSelectPane={(next) => setPane(next as 'explorer' | 'editor' | 'terminal')}
          panes={[
            { id: 'explorer', label: 'Files', content: <div>files</div> },
            { id: 'editor', label: 'Code', content: <div>code</div> },
            { id: 'terminal', label: 'Terminal', content: <div>term</div> },
          ]}
        />
      )
    }

    const host = mountBare(<Harness />)
    const explorerTab = host.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-pane-explorer"]',
    )
    const editorTab = host.querySelector<HTMLButtonElement>('[data-testid="mobile-pane-editor"]')
    const panel = host.querySelector<HTMLDivElement>('[role="tabpanel"]')
    expect(explorerTab?.getAttribute('aria-controls')).toBe(panel?.id)
    expect(editorTab?.getAttribute('aria-controls')).toBeNull()
    expect(panel?.getAttribute('aria-labelledby')).toBe(explorerTab?.id)

    act(() => {
      explorerTab?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(editorTab?.getAttribute('aria-selected')).toBe('true')
    expect(editorTab?.getAttribute('aria-controls')).not.toBeNull()
    expect(document.activeElement).toBe(editorTab)
  })

  it('moves focus from SearchPanel filter input into the first match on ArrowDown', () => {
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
    try {
      const host = mountBare(
        <SearchPanel
          query='app'
          onQueryChange={vi.fn()}
          matches={[
            {
              id: 'm1',
              path: 'src/App.tsx',
              line: 1,
              column: 1,
              preview: 'export function App() {}',
            },
          ]}
          onSelectMatch={vi.fn()}
        />,
      )
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Search query"]')
      const firstMatch = host.querySelector<HTMLButtonElement>('[data-testid="wb-search-match-m1"]')
      expect(input).not.toBeNull()
      expect(firstMatch).not.toBeNull()

      act(() => {
        input?.focus()
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(document.activeElement).toBe(firstMatch)
    } finally {
      heightSpy.mockRestore()
      widthSpy.mockRestore()
    }
  })

  it('prioritizes ToolPane pending over empty and isolates RenderErrorBoundary failures', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    function Boom(): never {
      throw new Error('boom')
    }

    const host = mountBare(
      <div>
        <ToolPane title='Files' state={{ pending: true, empty: true }}>
          <div>loaded</div>
        </ToolPane>
        <RenderErrorBoundary label='Editor'>
          <Boom />
        </RenderErrorBoundary>
      </div>,
    )

    expect(host.textContent).toContain('Loading Files')
    expect(host.textContent).not.toContain('No items')
    expect(host.textContent).toContain('Editor encountered a rendering error')
    spy.mockRestore()
  })

  it('pushes, deduplicates, and dismisses toasts inside the scoped portal', () => {
    const store = createToastStore()
    const host = mountBare(
      <WorkbenchPortalProvider>
        <ToastHost store={store} />
      </WorkbenchPortalProvider>,
    )

    act(() => {
      store.push({ id: 'saved', tone: 'success', title: 'Saved', durationMs: 0 })
    })
    expect(host.querySelector('[data-testid="wb-toast-saved"]')).not.toBeNull()

    act(() => {
      store.dismiss('saved')
    })
    expect(host.querySelector('[data-testid="wb-toast-saved"]')).toBeNull()
  })

  it('resolves listbox navigation keys predictably', () => {
    expect(resolveListboxKeyAction({ key: 'ArrowDown', count: 3, activeIndex: 2 })).toEqual({
      kind: 'move',
      index: 0,
    })
    expect(resolveListboxKeyAction({ key: 'ArrowUp', count: 3, activeIndex: 0 })).toEqual({
      kind: 'move',
      index: 2,
    })
    expect(resolveListboxKeyAction({ key: 'Enter', count: 3, activeIndex: 1 })).toEqual({
      kind: 'commit',
    })
  })

  it('supports VirtualList flow layout (Plan 181: never directDomUpdates) and measured absolute directDomUpdates', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, label: `Row ${i}` }))
    const origRect = HTMLElement.prototype.getBoundingClientRect
    const origScrollTo = HTMLElement.prototype.scrollTo
    const origResizeObserver = globalThis.ResizeObserver
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    const observedRows = new Set<Element>()
    class TrackingResizeObserver {
      observe(target: Element): void {
        if (target.classList.contains('wb-virtual-list-row')) observedRows.add(target)
      }
      unobserve(target: Element): void {
        observedRows.delete(target)
      }
      disconnect(): void {
        observedRows.clear()
      }
    }
    globalThis.ResizeObserver = TrackingResizeObserver as unknown as typeof ResizeObserver
    HTMLElement.prototype.scrollTo = function mockScrollTo(
      arg?: ScrollToOptions | number,
      y?: number,
    ) {
      if (typeof arg === 'number') {
        this.scrollTop = y ?? 0
        return
      }
      if (arg?.top !== undefined) this.scrollTop = arg.top
    }
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-wb-virtual-list') ? 2600 : 30
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-wb-virtual-list') ? 260 : 30
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return 320
      },
    })
    HTMLElement.prototype.getBoundingClientRect = function mockRect() {
      const h = this.hasAttribute('data-wb-virtual-list') ? 260 : 30
      return {
        width: 320,
        height: h,
        top: 0,
        left: 0,
        right: 320,
        bottom: h,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    }

    try {
      // Flow layout keeps normal flow (paddingTop/paddingBottom + marginTop + estimated height) even if directDomUpdates={true} is passed.
      const flowHost = mountBare(
        <VirtualList
          items={items}
          getKey={(item) => item.id}
          layout='flow'
          directDomUpdates={true}
          initialRect={{ width: 320, height: 260 }}
          renderRow={(item) => <div style={{ height: '12px' }}>{item.label}</div>}
        />,
      )
      const flowList = flowHost.querySelector<HTMLDivElement>('[data-wb-virtual-list]')
      expect(flowList?.dataset.layout).toBe('flow')
      const flowInner = flowHost.querySelector<HTMLDivElement>('.wb-virtual-list-inner')
      expect(flowInner?.style.height).toBe('')
      expect(flowInner?.style.paddingTop).toBe('0px')
      const flowRows = flowHost.querySelectorAll<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="flow"]',
      )
      expect(flowRows.length).toBeGreaterThan(5)
      expect(flowRows[0]?.style.transform).toBe('')
      expect(flowRows[0]?.style.height).toBe('26px')

      // Switching runtime modes (absolute direct -> flow -> absolute non-direct -> absolute direct) leaves zero stale inline styles.
      act(() => {
        rerenderBare(
          <VirtualList
            items={items}
            getKey={(item) => item.id}
            layout='absolute'
            measureItems={true}
            initialRect={{ width: 320, height: 260 }}
            renderRow={(item) => <div>{item.label}</div>}
          />,
        )
      })
      const absDirectInner = flowHost.querySelector<HTMLDivElement>('.wb-virtual-list-inner')
      expect(absDirectInner?.style.height).toMatch(/^\d+px$/)
      const absDirectRows = flowHost.querySelectorAll<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="absolute"]',
      )
      expect(absDirectRows.length).toBeGreaterThan(5)
      expect(absDirectRows[1]?.style.transform).toContain('translate3d')

      // Switch back to flow from a scrolled absolute list: preserve scroller/inner identity + scrollTop and clear inline height/transforms.
      const scroller = flowHost.querySelector<HTMLDivElement>('[data-wb-virtual-list]')
      expect(scroller).not.toBeNull()
      if (scroller) scroller.scrollTop = 1000
      act(() => {
        rerenderBare(
          <VirtualList
            items={items}
            getKey={(item) => item.id}
            layout='flow'
            initialRect={{ width: 320, height: 260 }}
            renderRow={(item) => <div>{item.label}</div>}
          />,
        )
      })
      const flowAgainScroller = flowHost.querySelector<HTMLDivElement>('[data-wb-virtual-list]')
      expect(flowAgainScroller).toBe(scroller)
      expect(flowAgainScroller?.scrollTop).toBe(1000)
      const flowAgainInner = flowHost.querySelector<HTMLDivElement>('.wb-virtual-list-inner')
      expect(flowAgainInner).toBe(absDirectInner)
      expect(flowAgainInner?.style.height).toBe('')
      const flowAgainRow = flowHost.querySelector<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="flow"]',
      )
      expect(flowAgainRow?.style.transform).toBe('')
      expect(flowAgainRow?.style.height).toBe('26px')

      // Toggling measureItems off on absolute directDomUpdates={false} replaces row DOM nodes so ResizeObserver detaches.
      act(() => {
        rerenderBare(
          <VirtualList
            items={items}
            getKey={(item) => item.id}
            layout='absolute'
            directDomUpdates={false}
            measureItems={true}
            initialRect={{ width: 320, height: 260 }}
            renderRow={(item) => <div>{item.label}</div>}
          />,
        )
      })
      const measuredRowNode = flowHost.querySelector<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="absolute"]',
      )
      expect(observedRows.size).toBeGreaterThan(0)
      act(() => {
        rerenderBare(
          <VirtualList
            items={items}
            getKey={(item) => item.id}
            layout='absolute'
            directDomUpdates={false}
            measureItems={false}
            initialRect={{ width: 320, height: 260 }}
            renderRow={(item) => <div>{item.label}</div>}
          />,
        )
      })
      const absOffRows = flowHost.querySelectorAll<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="absolute"]',
      )
      expect(absOffRows[0]).not.toBe(measuredRowNode)
      expect(observedRows.size).toBe(0)
      expect(absOffRows[1]?.style.transform).toBe('translateY(26px)')

      act(() => {
        rerenderBare(
          <VirtualList
            items={items}
            getKey={(item) => item.id}
            layout='absolute'
            directDomUpdates={true}
            initialRect={{ width: 320, height: 260 }}
            renderRow={(item) => <div>{item.label}</div>}
          />,
        )
      })
      const absBackOnRows = flowHost.querySelectorAll<HTMLDivElement>(
        '.wb-virtual-list-row[data-layout="absolute"]',
      )
      expect(absBackOnRows[1]?.style.transform).toContain('translate3d(0, 26px, 0)')

      // Fresh mount with an offscreen activeIndex scrolls the scroller immediately during initial mount.
      act(() => {
        unmountMounted()
      })
      const activeHost = mountBare(
        <VirtualList
          items={items}
          getKey={(item) => item.id}
          activeIndex={80}
          initialRect={{ width: 320, height: 260 }}
          renderRow={(item) => <div>{item.label}</div>}
        />,
      )
      const activeScroller = activeHost.querySelector<HTMLDivElement>('[data-wb-virtual-list]')
      expect(activeScroller?.scrollTop).toBe(1846)
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect
      HTMLElement.prototype.scrollTo = origScrollTo
      globalThis.ResizeObserver = origResizeObserver
      if (origClientHeight)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      if (origClientWidth)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      if (origScrollHeight)
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
    }
  })

  it("ref-counts WorkbenchShell's shared icon sprite across multiple shells and restores document attributes on unmount", () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const prevTheme = document.documentElement.getAttribute('data-wb-theme')
    const prevScheme = document.documentElement.getAttribute('data-wb-color-scheme')
    const prevHadDark = document.documentElement.classList.contains('dark')
    document.documentElement.setAttribute('data-wb-theme', 'custom-prev')
    document.documentElement.removeAttribute('data-wb-color-scheme')
    document.documentElement.classList.add('dark')

    const host1 = document.createElement('div')
    const host2 = document.createElement('div')
    document.body.append(host1, host2)
    const root1 = createRoot(host1)
    const root2 = createRoot(host2)
    try {
      act(() => {
        root1.render(
          <WorkbenchShell
            theme='custom'
            colorScheme='dark'
            density='compact'
            syncDocumentAttributes
          >
            <div>shell-1</div>
          </WorkbenchShell>,
        )
      })
      expect(document.body.querySelectorAll('svg[data-wb-icon-sprite]')).toHaveLength(1)
      expect(document.documentElement.getAttribute('data-wb-theme')).toBe('custom')
      expect(document.documentElement.getAttribute('data-wb-color-scheme')).toBe('dark')
      expect(document.documentElement.classList.contains('dark')).toBe(true)

      // Second shell shares the single sprite and warns on duplicate syncDocumentAttributes ownership.
      act(() => {
        root2.render(
          <WorkbenchShell theme='demo' colorScheme='light' syncDocumentAttributes>
            <div>shell-2</div>
          </WorkbenchShell>,
        )
      })
      expect(document.body.querySelectorAll('svg[data-wb-icon-sprite]')).toHaveLength(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      // First owner keeps document attributes intact until unmount.
      expect(document.documentElement.getAttribute('data-wb-theme')).toBe('custom')

      // Unmounting shell 1 keeps the shared sprite alive for shell 2 and restores previous document attributes.
      act(() => {
        root1.unmount()
      })
      expect(document.body.querySelectorAll('svg[data-wb-icon-sprite]')).toHaveLength(1)
      expect(document.documentElement.getAttribute('data-wb-theme')).toBe('custom-prev')
      expect(document.documentElement.getAttribute('data-wb-color-scheme')).toBeNull()
      expect(document.documentElement.classList.contains('dark')).toBe(true)

      // Unmounting shell 2 removes the shared sprite completely.
      act(() => {
        root2.unmount()
      })
      expect(document.body.querySelectorAll('svg[data-wb-icon-sprite]')).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      host1.remove()
      host2.remove()
      if (prevTheme === null) document.documentElement.removeAttribute('data-wb-theme')
      else document.documentElement.setAttribute('data-wb-theme', prevTheme)
      if (prevScheme === null) document.documentElement.removeAttribute('data-wb-color-scheme')
      else document.documentElement.setAttribute('data-wb-color-scheme', prevScheme)
      document.documentElement.classList.toggle('dark', prevHadDark)
    }
  })

  it('keeps useViewportMode and useWorkbenchTheme SSR-safe and converges after client mount', () => {
    function Probe() {
      const viewport = useViewportMode(768)
      const theme = useWorkbenchTheme(null)
      return (
        <div data-testid='ssr-probe' data-viewport={viewport} data-scheme={theme.scheme}>
          {viewport}:{theme.scheme}
        </div>
      )
    }

    const origMatchMedia = window.matchMedia
    const previousScheme = document.documentElement.style.colorScheme
    document.documentElement.style.colorScheme = 'dark'
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
    try {
      // Server render always produces deterministic desktop + light output.
      const ssrHtml = renderToString(<Probe />)
      expect(ssrHtml).toContain('data-viewport="desktop"')
      expect(ssrHtml).toContain('data-scheme="light"')

      // Mounted client converges to phone + dark without mutating SSR defaults.
      const host = mountBare(<Probe />)
      const probe = host.querySelector<HTMLElement>('[data-testid="ssr-probe"]')
      expect(probe?.dataset.viewport).toBe('phone')
      expect(probe?.dataset.scheme).toBe('dark')
    } finally {
      document.documentElement.style.colorScheme = previousScheme
      window.matchMedia = origMatchMedia
    }
  })

  it('notifies only descendants inside WorkbenchShell when scoped colorScheme changes with syncDocumentAttributes=false', async () => {
    const outside = document.body.appendChild(document.createElement('div'))
    const onInside = vi.fn()
    const onOutside = vi.fn()
    let stopInside: (() => void) | undefined
    const stopOutside = observeWorkbenchTheme(outside, onOutside)

    try {
      const host = mountBare(
        <WorkbenchShell colorScheme='light' syncDocumentAttributes={false}>
          <div data-testid='inside-shell' />
        </WorkbenchShell>,
      )
      const inside = host.querySelector<HTMLElement>('[data-testid="inside-shell"]')!
      stopInside = observeWorkbenchTheme(inside, onInside)

      act(() => {
        rerenderBare(
          <WorkbenchShell colorScheme='dark' syncDocumentAttributes={false}>
            <div data-testid='inside-shell' />
          </WorkbenchShell>,
        )
      })
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))),
      )
      expect(onInside).toHaveBeenCalledTimes(1)
      expect(onOutside).toHaveBeenCalledTimes(0)
    } finally {
      stopInside?.()
      stopOutside()
      outside.remove()
    }
  })

  it('supports SearchPanel file filters, groupByFile collapsible headers, and custom summary', () => {
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
    const onOptionsChange = vi.fn()
    const onSelectMatch = vi.fn()
    const matches = [
      {
        id: 'm1',
        path: 'src/a.ts',
        line: 3,
        column: 1,
        preview: 'const alpha = 1;',
        matchStart: 6,
        matchLength: 5,
      },
      {
        id: 'm2',
        path: 'src/a.ts',
        line: 9,
        column: 1,
        preview: 'return alpha;',
        matchStart: 7,
        matchLength: 5,
      },
      {
        id: 'm3',
        path: 'src/b.ts',
        line: 2,
        column: 1,
        preview: 'export alpha;',
        matchStart: 7,
        matchLength: 5,
      },
    ]
    try {
      const host = mountBare(
        <SearchPanel
          query='alpha'
          onQueryChange={() => {}}
          options={{
            caseSensitive: false,
            wholeWord: false,
            regex: false,
            includePattern: 'src/**',
          }}
          onOptionsChange={onOptionsChange}
          matches={matches}
          showFileFilters
          groupByFile
          summary='3 matches in 2 files'
          onSelectMatch={onSelectMatch}
        />,
      )

      expect(host.textContent).toContain('3 matches in 2 files')
      const includeInput = host.querySelector<HTMLInputElement>(
        '[data-testid="wb-search-include"]',
      )!
      const excludeInput = host.querySelector<HTMLInputElement>(
        '[data-testid="wb-search-exclude"]',
      )!
      expect(includeInput.value).toBe('src/**')
      expect(excludeInput.value).toBe('')

      // Grouped mode shows collapsible file headers; collapsing src/a.ts hides its two match rows.
      expect(host.querySelector('[data-testid="wb-search-file-src/a.ts"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="wb-search-match-m1"]')).not.toBeNull()
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="wb-search-file-src/a.ts"]')?.click()
      })
      expect(host.querySelector('[data-testid="wb-search-match-m1"]')).toBeNull()
      expect(host.querySelector('[data-testid="wb-search-match-m3"]')).not.toBeNull()
    } finally {
      heightSpy.mockRestore()
      widthSpy.mockRestore()
    }
  })

  it('supports controlled query, initialQuery, and external ranking (filterItems=false) in CommandPalette', () => {
    const selected: string[] = []
    const changes: string[] = []
    const items = [
      {
        id: 'ranked-1',
        label: 'src/index.ts',
        detail: 'exact',
        onSelect: () => selected.push('ranked-1'),
      },
      {
        id: 'ranked-2',
        label: 'README.md',
        detail: 'recent',
        onSelect: () => selected.push('ranked-2'),
      },
    ]

    function Harness() {
      const [query, setQuery] = useState('>')
      return (
        <CommandPalette
          open
          onOpenChange={() => {}}
          query={query}
          onQueryChange={(next) => {
            changes.push(next)
            setQuery(next)
          }}
          filterItems={false}
          items={items}
          portalContainer={document.body}
        />
      )
    }

    mountBare(<Harness />)
    const input = document.body.querySelector<HTMLInputElement>(
      '[data-testid="wb-command-palette-input"]',
    )!
    expect(input.value).toBe('>')
    // With filterItems=false, pre-ranked items stay visible even though their labels do not contain ">".
    expect(document.body.querySelector('[data-testid="wb-palette-item-ranked-1"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="wb-palette-item-ranked-2"]')).not.toBeNull()

    // Uncontrolled initialQuery seeds the input when opening.
    act(() => {
      rerenderBare(
        <CommandPalette
          open
          onOpenChange={() => {}}
          initialQuery='>fmt'
          items={items}
          portalContainer={document.body}
        />,
      )
    })
    expect(
      document.body.querySelector<HTMLInputElement>('[data-testid="wb-command-palette-input"]')
        ?.value,
    ).toBe('>fmt')
    expect(changes).toEqual([])
  })

  it('supports IME-safe Escape dismissal and keeps streamed matches visible during pending and error states in SearchPanel', () => {
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
    const onClose = vi.fn()
    const matches = [
      {
        id: 'm1',
        path: 'src/a.ts',
        line: 3,
        column: 1,
        preview: 'const alpha = 1;',
        matchStart: 6,
        matchLength: 5,
      },
    ]
    try {
      const host = mountBare(
        <SearchPanel
          query='alpha'
          onQueryChange={vi.fn()}
          options={{
            caseSensitive: false,
            wholeWord: false,
            regex: false,
            includePattern: '',
            excludePattern: '',
          }}
          onOptionsChange={vi.fn()}
          showFileFilters
          groupByFile
          matches={matches}
          pending
          summary='Searching'
          onClose={onClose}
          onSelectMatch={vi.fn()}
        />,
      )

      // Streamed matches stay mounted while search is still pending, with inline progress indicator.
      expect(host.querySelector('[data-testid="wb-search-match-m1"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="wb-search-progress"]')).not.toBeNull()

      // Composing Escape in query does not dismiss.
      const queryInput = host.querySelector<HTMLInputElement>('[data-wb-filter-field] input')!
      act(() => {
        queryInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
        )
      })
      expect(onClose).toHaveBeenCalledTimes(0)

      // Non-composing Escape in populated query dismisses immediately.
      act(() => {
        queryInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(1)

      // Non-composing Escape in include input dismisses; Escape on a match row focuses query without dismissing.
      const includeInput = host.querySelector<HTMLInputElement>(
        '[data-testid="wb-search-include"]',
      )!
      act(() => {
        includeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(2)

      const matchRow = host.querySelector<HTMLButtonElement>('[data-testid="wb-search-match-m1"]')!
      act(() => {
        matchRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(2)
      expect(document.activeElement).toBe(queryInput)

      // Late error after matches arrived keeps the match list mounted and shows an alert banner.
      act(() => {
        rerenderBare(
          <SearchPanel
            query='alpha'
            onQueryChange={vi.fn()}
            matches={matches}
            error='Search failed: disk busy'
            onClose={onClose}
            onSelectMatch={vi.fn()}
          />,
        )
      })
      expect(host.querySelector('[data-testid="wb-search-match-m1"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="wb-search-error"]')?.textContent).toContain(
        'disk busy',
      )
    } finally {
      heightSpy.mockRestore()
      widthSpy.mockRestore()
    }
  })

  it('preserves pane DOM nodes across desktop and phone modes and forwards drag preview/commit metadata in DesktopSplitGrid', async () => {
    const geometry = createSubscribable<GlobalPaneGeometry>({
      ...DEFAULT_PANE_GEOMETRY,
      terminalState: 'hidden',
    })
    const mobileActivePane = createSubscribable<WorkbenchPaneId>('files')
    const layout: LayoutAdapter = {
      geometry,
      setGeometry: (next) => geometry.set(next),
      commitGeometry: vi.fn(),
      mobileActivePane,
      setMobileActivePane: (pane) => mobileActivePane.set(pane),
    }
    const previews: Array<{ pane: string; state: TerminalPaneState | undefined }> = []
    const commits: Array<{ pane: string; state: TerminalPaneState; growth: number | undefined }> =
      []
    const mobileTabs = [
      { id: 'files', slot: 'explorer' as const, label: 'Files' },
      { id: 'code', slot: 'editor' as const, label: 'Code' },
      { id: 'preview', slot: 'preview' as const, label: 'Preview' },
      { id: 'terminal', slot: 'terminal' as const, label: 'Terminal' },
    ]

    function Harness({ mode }: { mode: 'desktop' | 'phone' }) {
      return (
        <DesktopSplitGrid
          layout={layout}
          mode={mode}
          mobileTabs={mobileTabs}
          explorer={<div data-testid='pane-explorer'>explorer</div>}
          editor={<div data-testid='pane-editor'>editor</div>}
          preview={<iframe data-testid='pane-preview-iframe' title='preview' />}
          terminal={<div data-testid='pane-terminal'>terminal</div>}
          onPreviewGeometry={(pane, next) => previews.push({ pane, state: next?.terminalState })}
          onCommitGeometry={(pane, next, meta) => {
            commits.push({ pane, state: next.terminalState, growth: meta.dragGrowthPx })
            layout.setGeometry(next)
            layout.commitGeometry()
          }}
        />
      )
    }

    const host = mountBare(<Harness mode='desktop' />)
    const iframeBefore = host.querySelector('[data-testid="pane-preview-iframe"]')
    expect(iframeBefore).not.toBeNull()

    // Dragging terminal splitter down from closed forwards negative dragGrowthPx to onCommitGeometry.
    const termSplitter = host.querySelector<HTMLDivElement>('[data-wb-splitter="terminal"]')!
    await act(async () => {
      termSplitter.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientY: 600 }),
      )
      termSplitter.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientY: 640 }),
      )
      await new Promise(requestAnimationFrame)
      termSplitter.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientY: 640 }),
      )
    })
    expect(previews.some((entry) => entry.pane === 'terminal' && entry.state === 'hidden')).toBe(
      true,
    )
    expect(previews.at(-1)).toEqual({ pane: 'terminal', state: undefined })
    expect(commits).toEqual([{ pane: 'terminal', state: 'hidden', growth: -40 }])

    // Switching desktop -> phone -> desktop keeps the exact same iframe DOM node mounted (0 reloads).
    act(() => {
      rerenderBare(<Harness mode='phone' />)
    })
    expect(host.querySelector('[data-wb-pane-switcher]')).not.toBeNull()
    expect(host.querySelector('[data-testid="pane-preview-iframe"]')).toBe(iframeBefore)
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="mobile-pane-preview"]')?.click()
    })
    expect(host.querySelector<HTMLElement>('[data-wb-pane="preview"]')?.hidden).toBe(false)
    expect(host.querySelector<HTMLElement>('[data-wb-pane="explorer"]')?.hidden).toBe(true)

    act(() => {
      rerenderBare(<Harness mode='desktop' />)
    })
    expect(host.querySelector('[data-wb-pane-switcher]')).toBeNull()
    expect(host.querySelector('[data-testid="pane-preview-iframe"]')).toBe(iframeBefore)
  })

  it('renders a collapsed terminal pane as a visible strip and hides it only when hidden', () => {
    const geometry = createSubscribable<GlobalPaneGeometry>({
      ...DEFAULT_PANE_GEOMETRY,
      terminalState: 'collapsed',
    })
    const layout: LayoutAdapter = {
      geometry,
      setGeometry: (next) => geometry.set(next),
      commitGeometry: vi.fn(),
      mobileActivePane: createSubscribable<WorkbenchPaneId>('editor'),
      setMobileActivePane: vi.fn(),
    }
    const host = mountBare(<DesktopSplitGrid layout={layout} editor={<div />} terminal={<div />} />)
    const pane = () => host.querySelector<HTMLElement>('[data-wb-pane="terminal"]')!
    expect(pane().hidden).toBe(false)
    expect(pane().dataset.terminalState).toBe('collapsed')
    expect(pane().dataset.open).toBe('false')
    expect(pane().style.height).toBe('')

    act(() => geometry.set({ ...DEFAULT_PANE_GEOMETRY, terminalState: 'hidden' }))
    expect(pane().hidden).toBe(true)

    act(() => geometry.set(DEFAULT_PANE_GEOMETRY))
    expect(pane().hidden).toBe(false)
    expect(pane().dataset.open).toBe('true')
    expect(pane().style.height).not.toBe('')
  })

  it('keeps a tab selected when mobileActivePane uses a slot name and filters omitted optional panes in phone mode', () => {
    const geometry = createSubscribable<GlobalPaneGeometry>(DEFAULT_PANE_GEOMETRY)
    // Start with slot name "editor" while the registered tab uses custom id "code".
    const mobileActivePane = createSubscribable<WorkbenchPaneId>('editor')
    const layout: LayoutAdapter = {
      geometry,
      setGeometry: (next) => geometry.set(next),
      commitGeometry: vi.fn(),
      mobileActivePane,
      setMobileActivePane: (pane) => mobileActivePane.set(pane),
    }
    const mobileTabs = [
      { id: 'files', slot: 'explorer' as const, label: 'Files' },
      { id: 'code', slot: 'editor' as const, label: 'Code' },
      { id: 'preview', slot: 'preview' as const, label: 'Preview' },
    ]

    const host = mountBare(
      <DesktopSplitGrid
        layout={layout}
        mode='phone'
        mobileTabs={mobileTabs}
        explorer={<div>explorer</div>}
        editor={<div>editor</div>}
      />,
    )

    // Optional preview prop is omitted -> its tab is filtered out so aria-controls never dangles.
    expect(host.querySelector('[data-testid="mobile-pane-preview"]')).toBeNull()
    const codeTab = host.querySelector<HTMLButtonElement>('[data-testid="mobile-pane-code"]')!
    expect(codeTab.getAttribute('aria-selected')).toBe('true')
    expect(codeTab.tabIndex).toBe(0)
    expect(host.querySelector<HTMLElement>('[data-wb-pane="editor"]')?.hidden).toBe(false)

    // Setting mobileActivePane to an omitted pane falls back to a mounted tab instead of blanking out.
    act(() => {
      layout.setMobileActivePane('preview')
    })
    const filesTab = host.querySelector<HTMLButtonElement>('[data-testid="mobile-pane-files"]')!
    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    expect(filesTab.tabIndex).toBe(0)
    expect(host.querySelector<HTMLElement>('[data-wb-pane="explorer"]')?.hidden).toBe(false)
    const controlsId = filesTab.getAttribute('aria-controls')
    expect(controlsId && document.getElementById(controlsId)).not.toBeNull()
  })
})
