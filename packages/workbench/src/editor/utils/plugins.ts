import {
  createBracketMatchPlugin,
  createDocumentLinkPlugin,
  createMergeConflictPlugin,
  createOccurrenceHighlightPlugin,
  multiCursor,
  type EditorPlugin,
} from '@singapore-editor/dom'
import type { EditorSyntaxLanguageId } from '@singapore-editor/core'
import { find } from '@singapore-editor/find'
import {
  folding,
  lineNumbers,
  type FoldGutterIcon,
  type FoldGutterSvgIcon,
  type FoldingOptions,
} from '@singapore-editor/gutters'
import {
  createHighlightingPlugin,
  type HighlightingService,
  type HighlightingThemeSource,
} from '@singapore-editor/highlighting'
import { STROKE_ICON_GLYPHS } from '../../icons/stroke-glyphs'
import { cx } from '../../ui/utils/cx'

const foldChevron = {
  kind: 'svg',
  viewBox: '3 3 18 18',
  path: STROKE_ICON_GLYPHS.chevron.paths[0],
} satisfies FoldGutterSvgIcon

export interface WorkbenchEditorPluginOptions {
  readonly languageId?: EditorSyntaxLanguageId | null
  readonly analysisAllowed?: boolean
  /** Keeps line numbers and folding commands without mounting fold buttons. */
  readonly narrowViewport?: boolean
  /** Uses Singapore's built-in highlighting plugin when no custom `highlightingService` is supplied. */
  readonly useDefaultHighlighting?: boolean
  readonly highlightingService?: HighlightingService | null
  readonly highlightingTheme?: HighlightingThemeSource
  readonly foldIcons?: {
    readonly expandedIcon?: FoldGutterIcon
    readonly collapsedIcon?: FoldGutterIcon
  }
  readonly includeMergeConflict?: boolean
  readonly compareMergeConflict?: () => void
  readonly extraPlugins?: readonly EditorPlugin[]
}

function buildSyntaxPlugins(options: WorkbenchEditorPluginOptions): readonly EditorPlugin[] {
  if (options.highlightingService) {
    return [
      createHighlightingPlugin({
        name: 'workbench.syntax',
        service: options.highlightingService,
        theme: options.highlightingTheme,
      }),
    ]
  }
  if (options.useDefaultHighlighting) {
    return [createHighlightingPlugin()]
  }
  return []
}

export function workbenchFoldOptions({
  narrowViewport,
  foldIcons,
}: WorkbenchEditorPluginOptions): FoldingOptions {
  if (narrowViewport) return { gutter: false }
  return {
    width: 16,
    icon: foldChevron,
    buttonClassName: cx(
      'wb-editor-fold-toggle',
      foldIcons?.expandedIcon === undefined && 'wb-fold-default-expanded',
      foldIcons?.collapsedIcon === undefined && 'wb-fold-default-collapsed',
    ),
    expandedIcon: foldIcons?.expandedIcon,
    collapsedIcon: foldIcons?.collapsedIcon,
  }
}

/**
 * Line numbers, multiple cursors and Find stay available for large files.
 * Narrow viewports hide the fold gutter while keeping the keyboard commands.
 */
export function createWorkbenchEditorPlugins(
  options: WorkbenchEditorPluginOptions = {},
): readonly EditorPlugin[] {
  const corePlugins = [lineNumbers(), multiCursor(), find()]
  const extraPlugins = options.extraPlugins ?? []
  if (options.analysisAllowed === false) return corePlugins.concat(extraPlugins)

  const plugins = buildSyntaxPlugins(options).concat(
    corePlugins,
    folding(workbenchFoldOptions(options)),
  )
  if (options.includeMergeConflict !== false) {
    plugins.push(createMergeConflictPlugin({ compare: options.compareMergeConflict }))
  }
  return plugins.concat(
    createBracketMatchPlugin({ style: { backgroundColor: 'var(--wb-row-selected)' } }),
    createOccurrenceHighlightPlugin({ style: { backgroundColor: 'var(--wb-row-hover)' } }),
    createDocumentLinkPlugin(),
    extraPlugins,
  )
}
