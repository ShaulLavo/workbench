import type { DragEvent, MouseEvent, PointerEvent, ReactNode } from 'react'
import type { GitStatusCode } from '../../core/index'
import { FileTypeIcon, StrokeIcon } from '../../icons/react'
import { cx } from '../../ui/index'
import { TreeNameInput } from './tree-name-input'
import type { TreeDraftField } from './use-draft-field'
import type { SelectionPillEdge, TreeEntryRow } from '../tree-model'
import { splitFilename } from '../paths'

const GIT_BADGE_LETTER: Readonly<Record<GitStatusCode, string>> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  ignored: 'I',
  conflict: '!',
}

export interface FileTreeRowProps {
  readonly row: TreeEntryRow
  readonly draftField?: TreeDraftField
  readonly selected: boolean
  readonly focused: boolean
  readonly selectionEdge?: SelectionPillEdge
  readonly activeParentPath: string | undefined
  readonly dropTargetDirectory: string | undefined
  readonly dropTargetSegment: string | undefined
  readonly canDrag: boolean
  readonly siblingNames: ReadonlySet<string>
  readonly isTabStop: boolean
  readonly active?: boolean
  readonly loading?: boolean
  readonly decoration?: ReactNode
  readonly focusSeq?: number
  /** Runs before the row takes the focus that `focusSeq` asks for. `false` leaves focus alone. */
  readonly onBeforeFocus?: (row: HTMLElement) => boolean
  readonly onFocusHandled?: (seq: number) => void
  readonly onRowElementChange?: (path: string, element: HTMLElement | null) => void
  readonly onRowFocus?: (row: TreeEntryRow) => void
  readonly onActivate: (row: TreeEntryRow, event: MouseEvent<HTMLElement>) => void
  readonly onDoubleClickRename?: (row: TreeEntryRow, targetPath?: string) => void
  readonly onToggleDirectory: (dirPath: string) => void
  readonly onSegmentClick: (
    row: TreeEntryRow,
    segmentPath: string,
    event: MouseEvent<HTMLButtonElement>,
  ) => void
  readonly onContextMenu: (row: TreeEntryRow, event: MouseEvent<HTMLElement>) => void
  readonly onCommitRename: (fromPath: string, nextName: string) => void
  readonly onCancelDraft: () => void
  readonly onHoverPrefetch?: (path: string) => void
  readonly onRowDragStart?: (row: TreeEntryRow, event: DragEvent<HTMLElement>) => void
  readonly onRowDragOver?: (
    row: TreeEntryRow,
    segmentPath: string | undefined,
    event: DragEvent<HTMLElement>,
  ) => void
  readonly onRowDrop?: (
    row: TreeEntryRow,
    segmentPath: string | undefined,
    event: DragEvent<HTMLElement>,
  ) => void
  readonly onRowDragEnd?: () => void
  readonly onTouchPointerDown?: (row: TreeEntryRow, event: PointerEvent<HTMLElement>) => void
  readonly onTouchPointerMove?: (event: PointerEvent<HTMLElement>) => void
  readonly onTouchPointerUp?: (event: PointerEvent<HTMLElement>) => void
  readonly onTouchPointerCancel?: (event: PointerEvent<HTMLElement>) => void
}

/** Renders one virtualized file or folder row with indent guides, compact segments, git status, and inline rename. */
export function FileTreeRow({
  row,
  draftField,
  selected,
  focused,
  selectionEdge,
  activeParentPath,
  dropTargetDirectory,
  dropTargetSegment,
  canDrag,
  siblingNames,
  isTabStop,
  active = false,
  loading = false,
  decoration,
  focusSeq,
  onBeforeFocus,
  onFocusHandled,
  onRowElementChange,
  onRowFocus,
  onActivate,
  onDoubleClickRename,
  onToggleDirectory,
  onSegmentClick,
  onContextMenu,
  onCommitRename,
  onCancelDraft,
  onHoverPrefetch,
  onRowDragStart,
  onRowDragOver,
  onRowDrop,
  onRowDragEnd,
  onTouchPointerDown,
  onTouchPointerMove,
  onTouchPointerUp,
  onTouchPointerCancel,
}: FileTreeRowProps) {
  const isDirectory = row.kind === 'directory'
  const isDropHighlight =
    isDirectory && dropTargetSegment === undefined && dropTargetDirectory === row.path
  const split = isDirectory ? null : splitFilename(row.name)
  const accessibleName =
    row.segments && row.segments.length > 1
      ? row.segments.map((seg) => seg.name).join('/')
      : row.name
  const gitLetter =
    row.gitStatus && row.gitStatus !== 'ignored' ? GIT_BADGE_LETTER[row.gitStatus] : undefined

  let chevronContent: ReactNode = null
  if (isDirectory) {
    chevronContent = row.loading ? (
      <span className='wb-tree-spinner' />
    ) : (
      <StrokeIcon name='chevron' />
    )
  }

  let labelContent: ReactNode
  if (row.editing && draftField) {
    labelContent = (
      <TreeNameInput
        field={draftField}
        currentName={row.name}
        ariaLabel={`Rename ${row.name}`}
        siblingNames={siblingNames}
        onCommit={(nextName) => onCommitRename(row.path, nextName)}
        onCancel={onCancelDraft}
      />
    )
  } else if (row.segments && row.segments.length > 1) {
    labelContent = (
      <span className='wb-tree-segments'>
        {row.segments.map((seg, idx) => (
          <span key={seg.path} className='wb-tree-segment-wrap'>
            {idx > 0 ? (
              <span className='wb-tree-segment-sep' aria-hidden='true'>
                /
              </span>
            ) : null}
            <button
              type='button'
              tabIndex={-1}
              className='wb-tree-segment'
              data-wb-drop-segment={seg.path}
              data-drop-active={dropTargetSegment === seg.path ? 'true' : undefined}
              data-testid={`wb-tree-segment-${seg.path}`}
              onClick={(event) => {
                event.stopPropagation()
                onSegmentClick(row, seg.path, event)
              }}
              onDoubleClick={(event) => {
                event.stopPropagation()
                if (!onDoubleClickRename) return
                if (
                  typeof window !== 'undefined' &&
                  window.matchMedia?.('(pointer: coarse)').matches
                ) {
                  return
                }
                onDoubleClickRename(row, seg.path)
              }}
              onDragOver={(event) => {
                event.stopPropagation()
                onRowDragOver?.(row, seg.path, event)
              }}
              onDrop={(event) => {
                event.stopPropagation()
                onRowDrop?.(row, seg.path, event)
              }}
            >
              {seg.name}
            </button>
          </span>
        ))}
      </span>
    )
  } else if (split) {
    labelContent = (
      <span className='wb-tree-name'>
        <span className='wb-tree-stem'>{split.stem}</span>
        {split.ext ? <span className='wb-tree-ext'>{split.ext}</span> : null}
      </span>
    )
  } else {
    labelContent = (
      <span className='wb-tree-name'>
        <span className='wb-tree-stem'>{row.name}</span>
      </span>
    )
  }

  let gitIndicator: ReactNode = null
  if (gitLetter) {
    gitIndicator = (
      <span
        className='wb-tree-git-badge'
        data-status={row.gitStatus}
        aria-label={`Git ${row.gitStatus}`}
      >
        {gitLetter}
      </span>
    )
  } else if (row.hasChangedDescendant) {
    gitIndicator = (
      <span className='wb-tree-git-dot' data-wb-git-dot='true' aria-label='Contains Git changes' />
    )
  }

  return (
    <div
      ref={(el) => {
        onRowElementChange?.(row.path, el)
        if (el && focusSeq !== undefined) {
          if (onBeforeFocus?.(el) ?? true) el.focus()
          onFocusHandled?.(focusSeq)
        }
        return () => {
          onRowElementChange?.(row.path, null)
        }
      }}
      role='treeitem'
      aria-label={accessibleName}
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-current={active ? 'true' : undefined}
      aria-expanded={isDirectory ? row.expanded : undefined}
      tabIndex={isTabStop ? 0 : -1}
      draggable={canDrag && !row.editing}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onRowFocus?.(row)
      }}
      data-wb-tree-row=''
      data-path={row.path}
      data-kind={row.kind}
      data-selected={selected ? 'true' : 'false'}
      data-active={active ? 'true' : undefined}
      data-loading={loading ? 'true' : undefined}
      data-selection-edge={selectionEdge}
      data-focused={focused ? 'true' : 'false'}
      data-ignored={row.ignored ? 'true' : undefined}
      data-context-only={row.contextOnly ? 'true' : undefined}
      data-drop-target={isDropHighlight ? 'true' : undefined}
      data-testid={`wb-tree-row-${row.path}`}
      title={row.path}
      className={cx('wb-tree-row', row.gitStatus && `wb-tree-git-${row.gitStatus}`)}
      style={{ paddingLeft: `calc(${row.depth} * var(--wb-tree-indent) + 0.375rem)` }}
      onClick={(event) => {
        if (row.editing) return
        onActivate(row, event)
      }}
      onDoubleClick={() => {
        if (row.editing || !onDoubleClickRename) return
        if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches)
          return
        onDoubleClickRename(row)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onContextMenu(row, event)
      }}
      onPointerEnter={() => {
        if (row.kind === 'file') onHoverPrefetch?.(row.path)
      }}
      onPointerDown={(event) => onTouchPointerDown?.(row, event)}
      onPointerMove={onTouchPointerMove}
      onPointerUp={onTouchPointerUp}
      onPointerCancel={onTouchPointerCancel}
      onDragStart={(event) => onRowDragStart?.(row, event)}
      onDragOver={(event) => onRowDragOver?.(row, undefined, event)}
      onDrop={(event) => onRowDrop?.(row, undefined, event)}
      onDragEnd={onRowDragEnd}
    >
      {row.depth > 0 ? (
        <span className='wb-tree-guides' aria-hidden='true'>
          {row.ancestorPaths.map((ancPath, level) => (
            <span
              key={ancPath}
              className='wb-tree-guide'
              data-guide-level={level}
              data-active-guide={activeParentPath === ancPath ? 'true' : undefined}
              style={{ left: `calc(${level} * var(--wb-tree-indent) + 0.75rem)` }}
            />
          ))}
        </span>
      ) : null}

      <span
        className='wb-tree-chevron'
        data-expanded={isDirectory && row.expanded ? 'true' : undefined}
        aria-hidden='true'
        onClick={(event) => {
          if (!isDirectory) return
          event.stopPropagation()
          onToggleDirectory(row.path)
        }}
      >
        {chevronContent}
      </span>

      <FileTypeIcon entry={{ name: row.name, type: row.kind }} open={row.expanded} sprite />

      {labelContent}

      {decoration ? (
        <span className='wb-tree-decoration' data-wb-tree-decoration=''>
          {decoration}
        </span>
      ) : null}

      {gitIndicator}
    </div>
  )
}
