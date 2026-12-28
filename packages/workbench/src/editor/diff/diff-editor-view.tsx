import { useEffect, useMemo, useState } from 'react'
import { observeWorkbenchTheme, type ThemeVersionSource } from '../../tokens/index'
import { createSplitPaneLayout, cx } from '../../ui/index'
import type { EditorTheme } from '@singapore-editor/core'
import {
  createDiffRegionStore,
  createTextDiff,
  type DiffFile,
  type DiffRegionStore,
} from '@singapore-editor/diff'
import {
  createDiffEditorOptions,
  createDiffPlugin,
  type DiffOptions,
  type DiffPaneElements,
} from '@singapore-editor/diff/editor'
import { useEditor } from '@singapore-editor/react'
import { languageIdForPath } from '../utils/language'
import { buildWorkbenchEditorTheme } from '../utils/theme'

export type DiffViewMode = 'split' | 'stacked'

export interface DiffEditorViewProps {
  /** Pre-built `DiffFile` (e.g. from `parseGitPatch`), or omit and supply `originalText` + `modifiedText`. */
  readonly file?: DiffFile | null
  readonly path?: string
  readonly originalText?: string
  readonly modifiedText?: string
  readonly mode?: DiffViewMode
  readonly regions?: DiffRegionStore
  readonly themeVersion?: ThemeVersionSource
  readonly fontSize?: number
  readonly lineHeight?: number
  readonly emptyMessage?: string
  readonly className?: string
}

function createDiffLayout() {
  const render = createSplitPaneLayout({ label: 'Resize diff panes' })
  return ({ original, modified }: DiffPaneElements): HTMLElement => {
    original.classList.add('wb-diff-pane')
    original.dataset.diffSide = 'old'
    original.dataset.testid = 'wb-diff-pane-old'
    modified.classList.add('wb-diff-pane')
    modified.dataset.diffSide = 'new'
    modified.dataset.testid = 'wb-diff-pane-new'
    return render(original, modified)
  }
}

interface DiffSurfaceProps {
  readonly file: DiffFile
  readonly mode: DiffViewMode
  readonly regions: DiffRegionStore
  readonly theme: EditorTheme
  readonly fontSize: number
  readonly lineHeight: number
}

function DiffSurface({ file, mode, regions, theme, fontSize, lineHeight }: DiffSurfaceProps) {
  const [renderSplitPanes] = useState(createDiffLayout)
  const singaporeMode = mode === 'split' ? 'split' : 'unified'

  const diffOptions = useMemo<DiffOptions>(
    () => ({
      mode: singaporeMode,
      source: { kind: 'patch', file },
      regions,
      syntaxHighlight: false,
      splitLayout: {
        renderPanes: renderSplitPanes,
        paneOptions: {
          original: {
            theme,
            fontSize,
            lineHeight,
            inputLabel: `Diff old: ${file.path}`,
          },
          modified: {
            theme,
            fontSize,
            lineHeight,
          },
        },
      },
    }),
    [file, fontSize, lineHeight, regions, renderSplitPanes, singaporeMode, theme],
  )

  const [plugin] = useState(() => createDiffPlugin(diffOptions))

  useEffect(() => {
    plugin.configure(diffOptions)
    plugin.originalEditor?.setTheme(theme)
  }, [diffOptions, plugin, theme])

  const editorOptions = useMemo(() => createDiffEditorOptions(), [])
  const plugins = useMemo(() => [plugin], [plugin])
  const documentSpec = useMemo(
    () => ({
      documentId: `diff:${file.path}`,
      text: '',
      languageId: null,
    }),
    [file.path],
  )

  const { ref: mountRef } = useEditor({
    ...editorOptions,
    document: documentSpec,
    plugins,
    theme,
    fontSize,
    lineHeight,
    inputLabel: `Diff ${mode}: ${file.path}`,
  })

  return (
    <div
      ref={mountRef}
      className={mode === 'stacked' ? 'wb-diff-pane' : 'wb-diff-pane-host'}
      data-diff-side={mode === 'stacked' ? 'stacked' : undefined}
      data-testid={mode === 'stacked' ? 'wb-diff-pane-stacked' : 'wb-diff-pane-host'}
    />
  )
}

/**
 * Shared Singapore diff viewer supporting stacked (unified) and split side-by-side modes over a
 * shared `DiffRegionStore` with synchronized split scroll and reactive `--wb-*` theming.
 */
export function DiffEditorView({
  file: suppliedFile,
  path = 'diff.txt',
  originalText,
  modifiedText,
  mode = 'split',
  regions: suppliedRegions,
  themeVersion,
  fontSize = 13,
  lineHeight = 20,
  emptyMessage = 'No differences to display.',
  className,
}: DiffEditorViewProps) {
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null)
  const [theme, setTheme] = useState<EditorTheme>(() => buildWorkbenchEditorTheme(null))
  const [localRegions] = useState<DiffRegionStore>(() => createDiffRegionStore())
  const regions = suppliedRegions ?? localRegions

  useEffect(() => {
    if (!hostEl) return
    const sync = (): void => setTheme(buildWorkbenchEditorTheme(hostEl))
    sync()
    return observeWorkbenchTheme(hostEl, sync, { themeVersion })
  }, [hostEl, themeVersion])

  const diffFile = useMemo<DiffFile | null>(() => {
    if (suppliedFile !== undefined) return suppliedFile
    if (originalText === undefined && modifiedText === undefined) return null
    const languageId = languageIdForPath(path)
    return createTextDiff({
      oldFile: originalText !== undefined ? { path, text: originalText, languageId } : null,
      newFile: modifiedText !== undefined ? { path, text: modifiedText, languageId } : null,
    })
  }, [modifiedText, originalText, path, suppliedFile])

  return (
    <div
      ref={setHostEl}
      data-wb-diff=''
      data-diff-mode={mode}
      data-testid='wb-diff-view'
      className={cx('editor-diff-view wb-diff-view', className)}
    >
      {diffFile ? (
        <DiffSurface
          file={diffFile}
          mode={mode}
          regions={regions}
          theme={theme}
          fontSize={fontSize}
          lineHeight={lineHeight}
        />
      ) : (
        <div className='wb-editor-state' data-testid='wb-diff-empty'>
          <strong>{emptyMessage}</strong>
        </div>
      )}
    </div>
  )
}
