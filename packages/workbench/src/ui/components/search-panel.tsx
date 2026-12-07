import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { resolveActivationFocus, type ActivationFocusDecision } from '../../core/index'
import { FileTypeIcon, StrokeIcon } from '../../icons/react'
import { cx } from '../utils/cx'
import { resolveListboxKeyAction } from '../utils/listbox'
import { FilterField, type FilterFieldHandle } from './filter-field'
import { ToolPane } from './tool-pane'
import { VirtualList } from './virtual-list'

export interface SearchQueryOptions {
  readonly caseSensitive: boolean
  readonly wholeWord: boolean
  readonly regex: boolean
  readonly includePattern?: string
  readonly excludePattern?: string
}

export interface SearchMatch {
  readonly id: string
  readonly path: string
  readonly line: number
  readonly column: number
  readonly preview: string
  readonly matchStart?: number
  readonly matchLength?: number
}

export interface SearchPanelProps {
  readonly query: string
  readonly onQueryChange: (query: string) => void
  readonly options?: SearchQueryOptions
  readonly onOptionsChange?: (next: SearchQueryOptions) => void
  readonly matches: readonly SearchMatch[]
  readonly pending?: boolean
  readonly error?: string
  readonly placeholder?: string
  /** Show include/exclude file-filter inputs when `onOptionsChange` is provided. */
  readonly showFileFilters?: boolean
  /** Group matches under collapsible per-file headers inside the virtualized list. */
  readonly groupByFile?: boolean
  /** Optional custom summary string (e.g., `"42 results in 7 files"`). */
  readonly summary?: string
  /** Optional dismissal handler invoked by the header close button and IME-safe Escape in search inputs. */
  readonly onClose?: () => void
  readonly closeLabel?: string
  readonly onSelectMatch: (match: SearchMatch, focus: ActivationFocusDecision) => void
  readonly className?: string
}

type SearchListItem =
  | {
      readonly kind: 'file'
      readonly id: string
      readonly path: string
      readonly count: number
      readonly collapsed: boolean
    }
  | { readonly kind: 'match'; readonly id: string; readonly match: SearchMatch }

function renderSnippet(match: SearchMatch) {
  const { preview, matchStart, matchLength } = match
  if (matchStart === undefined || matchLength === undefined || matchLength <= 0) {
    return preview
  }
  const start = Math.max(0, Math.min(preview.length, matchStart))
  const end = Math.max(start, Math.min(preview.length, start + matchLength))
  return (
    <>
      {preview.slice(0, start)}
      <mark className='wb-search-mark'>{preview.slice(start, end)}</mark>
      {preview.slice(end)}
    </>
  )
}

function buildSearchListItems(
  matches: readonly SearchMatch[],
  groupByFile: boolean,
  collapsedFiles: ReadonlySet<string>,
): readonly SearchListItem[] {
  if (!groupByFile) {
    return matches.map((match) => ({ kind: 'match', id: match.id, match }))
  }
  const byFile = new Map<string, SearchMatch[]>()
  for (const match of matches) {
    let list = byFile.get(match.path)
    if (!list) {
      list = []
      byFile.set(match.path, list)
    }
    list.push(match)
  }
  const items: SearchListItem[] = []
  for (const [path, fileMatches] of byFile) {
    const collapsed = collapsedFiles.has(path)
    items.push({ kind: 'file', id: `\0file:${path}`, path, count: fileMatches.length, collapsed })
    if (collapsed) continue
    for (const match of fileMatches) {
      items.push({ kind: 'match', id: match.id, match })
    }
  }
  return items
}

function renderStatusBanner(
  error: string | undefined,
  pending: boolean,
  summary: string | undefined,
) {
  if (error) {
    return (
      <div
        className='wb-search-status wb-search-status-error'
        role='alert'
        data-testid='wb-search-error'
      >
        <span>{error}</span>
      </div>
    )
  }
  if (pending) {
    return (
      <div
        className='wb-search-status'
        role='status'
        aria-live='polite'
        data-testid='wb-search-progress'
      >
        <span className='wb-spinner' aria-hidden='true' />
        <span>{summary ?? 'Searching…'}</span>
      </div>
    )
  }
  return null
}

/** Workspace search panel with regex/case/word toggles, optional file filters, file grouping, and virtualized rows. */
export function SearchPanel({
  query,
  onQueryChange,
  options,
  onOptionsChange,
  matches,
  pending = false,
  error,
  placeholder = 'Search workspace…',
  showFileFilters = false,
  groupByFile = false,
  summary,
  onClose,
  closeLabel = 'Close search',
  onSelectMatch,
  className,
}: SearchPanelProps) {
  const [activeIndex, setActiveIndex] = useState(0)
  const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set())
  const [focusRequest, setFocusRequest] = useState<{
    readonly index: number
    readonly seq: number
  } | null>(null)
  const filterRef = useRef<FilterFieldHandle | null>(null)

  const currentOptions: SearchQueryOptions = options ?? {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  }

  const listItems = useMemo(
    () => buildSearchListItems(matches, groupByFile, collapsedFiles),
    [matches, groupByFile, collapsedFiles],
  )

  function toggleBooleanOption(key: 'caseSensitive' | 'wholeWord' | 'regex'): void {
    onOptionsChange?.({ ...currentOptions, [key]: !currentOptions[key] })
  }

  function updatePatternOption(key: 'includePattern' | 'excludePattern', value: string): void {
    onOptionsChange?.({ ...currentOptions, [key]: value })
  }

  function toggleFileCollapsed(path: string): void {
    setCollapsedFiles((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function requestRowFocus(index: number): void {
    setActiveIndex(index)
    setFocusRequest((prev) => ({ index, seq: (prev?.seq ?? 0) + 1 }))
  }

  function handleArrowDownFromInput(): void {
    if (listItems.length === 0) return
    requestRowFocus(0)
  }

  function handleMatchClick(
    match: SearchMatch,
    index: number,
    event: MouseEvent<HTMLButtonElement>,
  ): void {
    setActiveIndex(index)
    const decision = resolveActivationFocus(event, 'auto')
    onSelectMatch(match, decision)
  }

  function handleResultKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      filterRef.current?.focus()
      return
    }
    const action = resolveListboxKeyAction({
      key: event.key,
      count: listItems.length,
      activeIndex: index,
      loop: false,
    })
    if (action.kind === 'move') {
      event.preventDefault()
      requestRowFocus(action.index)
    }
  }

  function handleFileInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key !== 'Escape' || !onClose) return
    event.preventDefault()
    event.stopPropagation()
    onClose()
  }

  const safeActiveIndex = listItems.length === 0 ? 0 : Math.min(activeIndex, listItems.length - 1)
  const defaultDetail = query
    ? `${matches.length} ${matches.length === 1 ? 'result' : 'results'}`
    : undefined
  const detail = summary ?? defaultDetail
  const hasMatches = listItems.length > 0

  const subheader = (
    <div className='wb-search-bar'>
      <FilterField
        ref={filterRef}
        aria-label='Search query'
        placeholder={placeholder}
        value={query}
        onValueChange={onQueryChange}
        onArrowDown={handleArrowDownFromInput}
        onEscape={onClose}
        trailing={
          onOptionsChange ? (
            <div className='wb-search-toggles' role='group' aria-label='Search options'>
              <button
                type='button'
                className='wb-search-toggle'
                aria-label='Match case'
                aria-pressed={currentOptions.caseSensitive}
                data-active={currentOptions.caseSensitive ? 'true' : 'false'}
                onClick={() => toggleBooleanOption('caseSensitive')}
              >
                Aa
              </button>
              <button
                type='button'
                className='wb-search-toggle'
                aria-label='Match whole word'
                aria-pressed={currentOptions.wholeWord}
                data-active={currentOptions.wholeWord ? 'true' : 'false'}
                onClick={() => toggleBooleanOption('wholeWord')}
              >
                W
              </button>
              <button
                type='button'
                className='wb-search-toggle'
                aria-label='Use regular expression'
                aria-pressed={currentOptions.regex}
                data-active={currentOptions.regex ? 'true' : 'false'}
                onClick={() => toggleBooleanOption('regex')}
              >
                .*
              </button>
            </div>
          ) : null
        }
      />
      {showFileFilters && onOptionsChange ? (
        <div className='wb-search-file-filters'>
          <input
            type='text'
            className='wb-search-file-input'
            aria-label='Files to include'
            placeholder='Files to include (e.g. src/**)'
            value={currentOptions.includePattern ?? ''}
            data-testid='wb-search-include'
            onChange={(event) => updatePatternOption('includePattern', event.currentTarget.value)}
            onKeyDown={handleFileInputKeyDown}
          />
          <input
            type='text'
            className='wb-search-file-input'
            aria-label='Files to exclude'
            placeholder='Files to exclude (e.g. *.test.ts)'
            value={currentOptions.excludePattern ?? ''}
            data-testid='wb-search-exclude'
            onChange={(event) => updatePatternOption('excludePattern', event.currentTarget.value)}
            onKeyDown={handleFileInputKeyDown}
          />
        </div>
      ) : null}
    </div>
  )

  const closeAction = onClose ? (
    <button
      type='button'
      className='wb-search-close'
      aria-label={closeLabel}
      title={closeLabel}
      data-testid='wb-search-close'
      onClick={onClose}
    >
      <StrokeIcon name='close' />
    </button>
  ) : undefined

  return (
    <ToolPane
      title='Search'
      detail={detail}
      actions={closeAction}
      subheader={subheader}
      scroll={false}
      state={{
        pending: pending && !hasMatches,
        error: Boolean(error) && !hasMatches,
        empty: !pending && !error && query.length > 0 && !hasMatches,
      }}
      errorState={
        error ? (
          <div className='wb-pane-state wb-pane-state-error' role='alert'>
            <span>{error}</span>
          </div>
        ) : undefined
      }
      emptyState={
        <div className='wb-pane-state'>
          <span>No results for &ldquo;{query}&rdquo;</span>
        </div>
      }
      className={cx('wb-search-panel', className)}
    >
      {!hasMatches ? (
        <div className='wb-pane-state'>
          <span>Type to search across files</span>
        </div>
      ) : (
        <div className='wb-search-body'>
          {renderStatusBanner(error, pending, summary)}
          <VirtualList
            items={listItems}
            getKey={(item) => item.id}
            activeIndex={safeActiveIndex}
            estimateSize={(item, _idx, rowHeight) =>
              item.kind === 'file'
                ? Math.max(rowHeight, 28)
                : Math.max(rowHeight, groupByFile ? 28 : 42)
            }
            initialRect={{ width: 320, height: 320 }}
            className='wb-search-results'
            renderRow={(item, index) => {
              const attachFocus =
                focusRequest && focusRequest.index === index
                  ? (node: HTMLButtonElement | null) => {
                      if (!node) return
                      node.focus()
                      setFocusRequest((current) =>
                        current && current.seq === focusRequest.seq ? null : current,
                      )
                    }
                  : undefined

              if (item.kind === 'file') {
                return (
                  <button
                    ref={attachFocus}
                    type='button'
                    className='wb-search-file-header'
                    tabIndex={index === safeActiveIndex ? 0 : -1}
                    aria-expanded={!item.collapsed}
                    data-active={index === safeActiveIndex ? 'true' : 'false'}
                    data-collapsed={item.collapsed ? 'true' : 'false'}
                    data-testid={`wb-search-file-${item.path}`}
                    title={item.path}
                    onKeyDown={(event) => handleResultKeyDown(event, index)}
                    onClick={() => {
                      setActiveIndex(index)
                      toggleFileCollapsed(item.path)
                    }}
                  >
                    <span
                      className='wb-search-file-chevron'
                      data-expanded={item.collapsed ? undefined : 'true'}
                    >
                      <StrokeIcon name='chevron' />
                    </span>
                    <FileTypeIcon entry={{ name: item.path, type: 'file' }} />
                    <span className='wb-search-path'>{item.path}</span>
                    <span className='wb-search-file-count'>{item.count}</span>
                  </button>
                )
              }

              const { match } = item
              return (
                <button
                  ref={attachFocus}
                  type='button'
                  className={cx('wb-search-row', groupByFile && 'wb-search-row-grouped')}
                  tabIndex={index === safeActiveIndex ? 0 : -1}
                  data-active={index === safeActiveIndex ? 'true' : 'false'}
                  data-testid={`wb-search-match-${match.id}`}
                  title={`${match.path}:${match.line}:${match.column}`}
                  onKeyDown={(event) => handleResultKeyDown(event, index)}
                  onClick={(event) => handleMatchClick(match, index, event)}
                >
                  {groupByFile ? (
                    <span className='wb-search-row-line'>
                      <span className='wb-search-loc'>{match.line}</span>
                      <span className='wb-search-preview'>{renderSnippet(match)}</span>
                    </span>
                  ) : (
                    <>
                      <span className='wb-search-row-header'>
                        <FileTypeIcon entry={{ name: match.path, type: 'file' }} />
                        <span className='wb-search-path'>{match.path}</span>
                        <span className='wb-search-loc'>
                          {match.line}:{match.column}
                        </span>
                      </span>
                      <span className='wb-search-preview'>{renderSnippet(match)}</span>
                    </>
                  )}
                </button>
              )
            }}
          />
        </div>
      )}
    </ToolPane>
  )
}
