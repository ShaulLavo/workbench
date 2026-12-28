import { useEffect, useId, useState, type ReactNode } from 'react'
import {
  fitPaneGeometry,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type Space,
  type SplitterId,
  type WorkbenchPaneId,
} from '../../core/index'
import { useSubscribable } from '../../core/react/index'
import { cx } from '../utils/cx'
import { PaneSwitcherBar, type MobilePaneTab } from './mobile-pane-shell'
import { Splitter, type SplitterChangeMeta } from './splitter'
import { TerminalPaneContext, type TerminalCollapseControl } from './terminal-pane-context'

export type DesktopSplitSlot = 'explorer' | 'editor' | 'preview' | 'terminal'

export interface DesktopMobilePaneTab extends MobilePaneTab {
  readonly slot: DesktopSplitSlot
}

export interface DesktopSplitGridProps {
  readonly layout: LayoutAdapter
  readonly explorer?: ReactNode
  readonly editor: ReactNode
  readonly preview?: ReactNode
  readonly previewLabel?: string
  readonly terminal?: ReactNode
  /** Switches between desktop split panes and single-pane phone layout without remounting pane DOM trees. */
  readonly mode?: 'desktop' | 'phone'
  /** Tab metadata for the bottom switcher when `mode === "phone"`. */
  readonly mobileTabs?: readonly DesktopMobilePaneTab[]
  /** Collapses the bottom pane switcher while the mobile soft keyboard is visible. */
  readonly keyboardOpen?: boolean
  readonly switcherLabel?: string
  /** Optional live drag preview notification (receives `undefined` when drag ends or cancels). */
  readonly onPreviewGeometry?: (
    pane: SplitterId,
    next: GlobalPaneGeometry | undefined,
    meta?: SplitterChangeMeta,
  ) => void
  /** Optional commit hook receiving full `SplitterChangeMeta` (defaults to `layout.setGeometry` + `layout.commitGeometry`). */
  readonly onCommitGeometry?: (
    pane: SplitterId,
    next: GlobalPaneGeometry,
    meta: SplitterChangeMeta,
  ) => void
  readonly className?: string
}

function measureElementSpace(el: HTMLElement | null): Space {
  if (!el) return { width: 1200, height: 800 }
  const rect = el.getBoundingClientRect()
  return {
    width: Math.max(320, Math.round(rect.width || 1200)),
    height: Math.max(240, Math.round(rect.height || 800)),
  }
}

function withPaneGeometry(
  geometry: GlobalPaneGeometry,
  pane: SplitterId,
  next: GlobalPaneGeometry,
): GlobalPaneGeometry {
  switch (pane) {
    case 'explorer':
      return { ...geometry, explorerOpen: next.explorerOpen, explorerWidthPx: next.explorerWidthPx }
    case 'preview':
      return { ...geometry, previewOpen: next.previewOpen, previewFraction: next.previewFraction }
    case 'terminal':
      return {
        ...geometry,
        terminalState: next.terminalState,
        terminalHeightPx: next.terminalHeightPx,
      }
  }
}

function filterMountedTabs(
  tabs: readonly DesktopMobilePaneTab[] | undefined,
  hasExplorer: boolean,
  hasPreview: boolean,
  hasTerminal: boolean,
): readonly DesktopMobilePaneTab[] {
  if (!tabs) return []
  return tabs.filter((tab) => {
    if (tab.slot === 'explorer') return hasExplorer
    if (tab.slot === 'preview') return hasPreview
    if (tab.slot === 'terminal') return hasTerminal
    return true
  })
}

function resolveActiveSelection(
  activePane: WorkbenchPaneId,
  mountedTabs: readonly DesktopMobilePaneTab[],
  hasExplorer: boolean,
  hasPreview: boolean,
  hasTerminal: boolean,
): { readonly slot: DesktopSplitSlot; readonly tabId: WorkbenchPaneId | undefined } {
  const byId = mountedTabs.find((tab) => tab.id === activePane)
  if (byId) return { slot: byId.slot, tabId: byId.id }
  const bySlot = mountedTabs.find((tab) => tab.slot === activePane)
  if (bySlot) return { slot: bySlot.slot, tabId: bySlot.id }
  if (mountedTabs[0]) return { slot: mountedTabs[0].slot, tabId: mountedTabs[0].id }
  if (activePane === 'explorer' && hasExplorer) return { slot: 'explorer', tabId: undefined }
  if (activePane === 'preview' && hasPreview) return { slot: 'preview', tabId: undefined }
  if (activePane === 'terminal' && hasTerminal) return { slot: 'terminal', tabId: undefined }
  return { slot: 'editor', tabId: undefined }
}

function tabIdForSlot(
  baseId: string,
  slot: DesktopSplitSlot,
  tabs: readonly DesktopMobilePaneTab[] | undefined,
): string | undefined {
  const matched = tabs?.find((tab) => tab.slot === slot)
  return matched ? `${baseId}-tab-${matched.id}` : undefined
}

/**
 * Resizable desktop workbench grid managing explorer, editor, optional preview, and optional
 * terminal panes. Supports `mode="phone"` so callers can switch between desktop splits and
 * single-pane phone tabs without unmounting or reparenting panes (preserving iframes and canvases).
 */
export function DesktopSplitGrid({
  layout,
  explorer,
  editor,
  preview,
  previewLabel = 'Resize preview',
  terminal,
  mode = 'desktop',
  mobileTabs,
  keyboardOpen = false,
  switcherLabel,
  onPreviewGeometry: onPreviewChange,
  onCommitGeometry: onCommitChange,
  className,
}: DesktopSplitGridProps) {
  const geometry = useSubscribable(layout.geometry)
  const activeMobilePane = useSubscribable(layout.mobileActivePane)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const [space, setSpace] = useState<Space>({ width: 1200, height: 800 })
  const [drafts, setDrafts] = useState<{
    readonly layout: LayoutAdapter
    readonly mode: 'desktop' | 'phone'
    readonly generation: number
    readonly panes: Partial<Record<SplitterId, GlobalPaneGeometry | null>>
  }>({ layout, mode, generation: 0, panes: {} })
  if (drafts.layout !== layout || drafts.mode !== mode) {
    setDrafts({ layout, mode, generation: drafts.generation + 1, panes: {} })
  }
  const drags = drafts.panes
  const isPhone = mode === 'phone'
  const hasExplorer = explorer !== undefined
  const hasPreview = preview !== undefined
  const hasTerminal = terminal !== undefined
  const mountedTabs = filterMountedTabs(mobileTabs, hasExplorer, hasPreview, hasTerminal)
  const { slot: activeSlot, tabId: activeTabId } = resolveActiveSelection(
    activeMobilePane,
    mountedTabs,
    hasExplorer,
    hasPreview,
    hasTerminal,
  )

  const baseId = useId()
  const explorerId = `${baseId}-explorer`
  const editorId = `${baseId}-editor`
  const previewId = `${baseId}-preview`
  const terminalId = `${baseId}-terminal`
  const slotIds: Readonly<Record<DesktopSplitSlot, string>> = {
    explorer: explorerId,
    editor: editorId,
    preview: previewId,
    terminal: terminalId,
  }

  useEffect(() => {
    if (!containerEl) return
    const sync = (): void => setSpace(measureElementSpace(containerEl))
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(containerEl)
    return () => observer.disconnect()
  }, [containerEl])

  let displayed = geometry
  const panes: readonly SplitterId[] = ['explorer', 'preview', 'terminal']
  for (const pane of panes) {
    const draft = drags[pane]
    if (draft) displayed = withPaneGeometry(displayed, pane, draft)
  }
  const effectiveGeometry: GlobalPaneGeometry = {
    ...displayed,
    explorerOpen: explorer !== undefined && displayed.explorerOpen,
    previewOpen: preview !== undefined && displayed.previewOpen,
    terminalState: terminal === undefined ? 'hidden' : displayed.terminalState,
  }
  const terminalState = effectiveGeometry.terminalState
  const fitted = fitPaneGeometry(effectiveGeometry, space)

  function setPaneDraft(pane: SplitterId, next: GlobalPaneGeometry | null | undefined): void {
    setDrafts((previous) => {
      if (previous.layout !== layout || previous.mode !== mode) return previous
      return { ...previous, panes: { ...previous.panes, [pane]: next } }
    })
  }

  /** The one commit path for pane geometry: splitter gestures and the terminal's collapse button. */
  function commitPaneGeometry(
    pane: SplitterId,
    next: GlobalPaneGeometry,
    meta: SplitterChangeMeta,
  ): void {
    const merged = withPaneGeometry(layout.geometry.getSnapshot(), pane, next)
    if (onCommitChange) {
      onCommitChange(pane, merged, meta)
      return
    }
    layout.setGeometry(merged)
    layout.commitGeometry()
  }

  // Phone panes always show the whole terminal, so only the desktop grid owns a collapse state.
  const terminalCollapse: TerminalCollapseControl | null = isPhone
    ? null
    : {
        collapsed: terminalState === 'collapsed',
        toggle() {
          const current = layout.geometry.getSnapshot()
          const next = current.terminalState === 'collapsed' ? 'open' : 'collapsed'
          commitPaneGeometry(
            'terminal',
            { ...current, terminalState: next },
            { source: 'collapse-button' },
          )
        },
      }

  function splitterGeometryProps(pane: SplitterId) {
    return {
      geometry: effectiveGeometry,
      onDraggingChange(active: boolean) {
        setPaneDraft(pane, active ? null : undefined)
        if (!active) onPreviewChange?.(pane, undefined)
      },
      onPreviewGeometry(next: GlobalPaneGeometry, meta: SplitterChangeMeta) {
        setPaneDraft(pane, next)
        onPreviewChange?.(pane, withPaneGeometry(layout.geometry.getSnapshot(), pane, next), meta)
      },
      onCommitGeometry(next: GlobalPaneGeometry, meta: SplitterChangeMeta) {
        commitPaneGeometry(pane, next, meta)
      },
    }
  }

  const measureSpace = (): Space => measureElementSpace(containerEl)
  const explorerPercent = space.width > 0 ? (fitted.explorerPx / space.width) * 100 : 0
  const previewShared = Math.max(1, space.width - fitted.explorerPx)
  const previewPercent = (fitted.previewPx / previewShared) * 100
  const terminalPercent = space.height > 0 ? (fitted.terminalPx / space.height) * 100 : 0

  return (
    <div
      ref={setContainerEl}
      data-wb-split-grid=''
      data-wb-mode={mode}
      data-keyboard-open={isPhone && keyboardOpen ? 'true' : undefined}
      data-wb-dragging={
        !isPhone && panes.some((pane) => drags[pane] !== undefined) ? 'true' : undefined
      }
      className={cx('wb-split-grid', className)}
    >
      <div className='wb-split-main' hidden={isPhone && activeSlot === 'terminal'}>
        {explorer !== undefined ? (
          <>
            <aside
              id={explorerId}
              role={isPhone ? 'tabpanel' : undefined}
              aria-labelledby={isPhone ? tabIdForSlot(baseId, 'explorer', mountedTabs) : undefined}
              data-wb-pane='explorer'
              data-open={effectiveGeometry.explorerOpen ? 'true' : 'false'}
              className='wb-pane wb-pane-explorer'
              style={isPhone ? undefined : { width: `${fitted.explorerPx}px` }}
              hidden={isPhone ? activeSlot !== 'explorer' : !effectiveGeometry.explorerOpen}
            >
              {explorer}
            </aside>
            <Splitter
              key={drafts.generation}
              splitter='explorer'
              label='Resize explorer'
              controls={explorerId}
              {...splitterGeometryProps('explorer')}
              valueNow={explorerPercent}
              measureSpace={measureSpace}
              measurePaneSize={() => fitted.explorerPx}
            />
          </>
        ) : null}

        <div
          id={editorId}
          role={isPhone ? 'tabpanel' : undefined}
          aria-labelledby={isPhone ? tabIdForSlot(baseId, 'editor', mountedTabs) : undefined}
          data-wb-pane='editor'
          className='wb-pane wb-pane-editor'
          hidden={isPhone && activeSlot !== 'editor'}
        >
          {editor}
        </div>

        {preview !== undefined ? (
          <>
            <Splitter
              key={drafts.generation}
              splitter='preview'
              label={previewLabel}
              controls={previewId}
              {...splitterGeometryProps('preview')}
              valueNow={previewPercent}
              measureSpace={measureSpace}
              measurePaneSize={() => fitted.previewPx}
            />
            <section
              id={previewId}
              role={isPhone ? 'tabpanel' : undefined}
              aria-labelledby={isPhone ? tabIdForSlot(baseId, 'preview', mountedTabs) : undefined}
              data-wb-pane='preview'
              data-open={effectiveGeometry.previewOpen ? 'true' : 'false'}
              className='wb-pane wb-pane-preview'
              style={isPhone ? undefined : { width: `${fitted.previewPx}px` }}
              hidden={isPhone ? activeSlot !== 'preview' : !effectiveGeometry.previewOpen}
            >
              {preview}
            </section>
          </>
        ) : null}
      </div>

      {terminal !== undefined ? (
        <>
          <Splitter
            key={drafts.generation}
            splitter='terminal'
            label='Resize terminal'
            controls={terminalId}
            {...splitterGeometryProps('terminal')}
            valueNow={terminalPercent}
            measureSpace={measureSpace}
            measurePaneSize={() => fitted.terminalPx}
          />
          <section
            id={terminalId}
            role={isPhone ? 'tabpanel' : undefined}
            aria-labelledby={isPhone ? tabIdForSlot(baseId, 'terminal', mountedTabs) : undefined}
            data-wb-pane='terminal'
            data-open={terminalState === 'open' ? 'true' : 'false'}
            data-terminal-state={terminalState}
            className='wb-pane wb-pane-terminal'
            style={
              isPhone || terminalState !== 'open' ? undefined : { height: `${fitted.terminalPx}px` }
            }
            hidden={isPhone ? activeSlot !== 'terminal' : terminalState === 'hidden'}
          >
            <TerminalPaneContext value={terminalCollapse}>{terminal}</TerminalPaneContext>
          </section>
        </>
      ) : null}

      {isPhone && mountedTabs.length > 0 ? (
        <PaneSwitcherBar
          baseId={baseId}
          tabs={mountedTabs}
          activePane={activeTabId ?? activeMobilePane}
          onSelectPane={(pane) => layout.setMobileActivePane(pane)}
          getPanelId={(tab) => {
            const matched = mountedTabs.find((entry) => entry.id === tab.id)
            return matched ? slotIds[matched.slot] : undefined
          }}
          hidden={keyboardOpen}
          switcherLabel={switcherLabel}
        />
      ) : null}
    </div>
  )
}
