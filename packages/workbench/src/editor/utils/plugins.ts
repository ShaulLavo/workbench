import {
  createBracketMatchPlugin,
  createDocumentLinkPlugin,
  createMergeConflictPlugin,
  createOccurrenceHighlightPlugin,
  type EditorPlugin,
} from '@singapore-editor/dom'
import type { EditorSyntaxLanguageId } from '@singapore-editor/core'
import { createEditorFindPlugin } from '@singapore-editor/find'
import {
  createFoldGutterPlugin,
  createLineGutterPlugin,
  type FoldGutterIcon,
  type FoldGutterSvgIcon,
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
  /** Collapses the fold gutter to 0px on narrow/phone viewports while preserving line numbers. */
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

function buildSyntaxPlugins(
  options: WorkbenchEditorPluginOptions,
  analysisAllowed: boolean,
): readonly EditorPlugin[] {
  if (!analysisAllowed) return []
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

/**
 * Builds the baseline Singapore plugin stack.
 * Always mounts line gutter and find; collapses fold gutter on narrow viewports; disables
 * syntax/bracket/occurrence/merge-conflict analysis above large-file thresholds.
 */
export function createWorkbenchEditorPlugins(
  options: WorkbenchEditorPluginOptions = {},
): readonly EditorPlugin[] {
  const analysisAllowed = options.analysisAllowed ?? true
  const narrow = options.narrowViewport ?? false
  const includeMergeConflict = options.includeMergeConflict ?? true

  const syntaxPlugins = buildSyntaxPlugins(options, analysisAllowed)

  const corePlugins: readonly EditorPlugin[] = [createLineGutterPlugin(), createEditorFindPlugin()]

  const analysisPlugins: readonly EditorPlugin[] = analysisAllowed
    ? [
        createFoldGutterPlugin({
          width: narrow ? 0 : 16,
          icon: foldChevron,
          buttonClassName: cx(
            'wb-editor-fold-toggle',
            options.foldIcons?.expandedIcon === undefined && 'wb-fold-default-expanded',
            options.foldIcons?.collapsedIcon === undefined && 'wb-fold-default-collapsed',
          ),
          expandedIcon: options.foldIcons?.expandedIcon,
          collapsedIcon: options.foldIcons?.collapsedIcon,
        }),
      ].concat(
        includeMergeConflict
          ? [createMergeConflictPlugin({ compare: options.compareMergeConflict })]
          : [],
        [
          createBracketMatchPlugin({
            style: { backgroundColor: 'var(--wb-row-selected)' },
          }),
          createOccurrenceHighlightPlugin({
            style: { backgroundColor: 'var(--wb-row-hover)' },
          }),
          createDocumentLinkPlugin(),
        ],
      )
    : []

  return syntaxPlugins.concat(corePlugins, analysisPlugins, options.extraPlugins ?? [])
}
