import type { EditorTheme } from '@singapore-editor/core'
import { resolveColorScheme } from '../../tokens/index'

/** Projects the host's Workbench tokens onto Singapore, preserving CSS color syntax. */
export function buildWorkbenchEditorTheme(host: Element | null): EditorTheme {
  const style = host?.ownerDocument.defaultView?.getComputedStyle(host)
  const read = (name: `--wb-${string}`): string => {
    const value = style?.getPropertyValue(name).trim()
    return value?.length ? value : `var(${name})`
  }

  const background = read('--wb-bg-well')
  const foreground = read('--wb-fg')
  const accent = read('--wb-accent')
  const keyword = read('--wb-syn-keyword')
  const number = read('--wb-syn-number')
  const type = read('--wb-syn-type')

  return {
    type: resolveColorScheme(host),
    backgroundColor: background,
    foregroundColor: foreground,
    gutterBackgroundColor: background,
    gutterForegroundColor: read('--wb-fg-subtle'),
    selectionColor: read('--wb-row-selected'),
    inactiveSelectionColor: read('--wb-row-hover'),
    popupBackgroundColor: read('--wb-bg-elevated'),
    caretColor: accent,
    colors: {
      'lsp.diagnostic.error': foreground,
      'lsp.diagnostic.errorBackground': 'transparent',
      'lsp.diagnostic.errorUnderline': read('--wb-danger'),
      'lsp.diagnostic.warningBackground': `color-mix(in oklab, ${read('--wb-warn')} 20%, transparent)`,
      'lsp.diagnostic.informationBackground': `color-mix(in oklab, ${accent} 16%, transparent)`,
    },
    syntax: {
      comment: read('--wb-syn-comment'),
      keyword,
      keywordDeclaration: keyword,
      keywordImport: keyword,
      string: read('--wb-syn-string'),
      number,
      function: read('--wb-syn-function'),
      namespace: type,
      type,
      typeDefinition: type,
      typeParameter: type,
      variable: read('--wb-syn-variable'),
      variableBuiltin: keyword,
      property: read('--wb-syn-property'),
      constant: number,
      attribute: read('--wb-syn-attr'),
      bracket: read('--wb-syn-punct'),
    },
  }
}
