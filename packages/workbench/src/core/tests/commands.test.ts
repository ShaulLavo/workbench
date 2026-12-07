import { describe, expect, test } from 'vitest'
import { createBrowserDispatcher, keyInputFromKeyboardEvent } from '@shaulavo/hotkeys'
import { createCommandRegistry, createDefaultHotkeyAdapter, createHotkeyAdapter } from '../commands'

describe('commands and default HotkeyAdapter', () => {
  test('registers commands, supports binding overrides, formats hints, and detects EditContext', async () => {
    const registry = createCommandRegistry()
    let ran = 0
    const adapter = createDefaultHotkeyAdapter({
      registry,
      platform: 'mac',
      resolveOverrides: (id) => (id === 'workbench.toggleExplorer' ? ['Mod+Shift+E'] : undefined),
    })

    const unregister = adapter.registerCommands([
      {
        id: 'workbench.toggleExplorer',
        label: 'Toggle Explorer',
        defaultBinding: 'Mod+B',
        run: () => {
          ran += 1
        },
      },
    ])

    expect(adapter.getBindings('workbench.toggleExplorer')).toEqual(['Mod+Shift+E'])
    expect(adapter.formatHint('workbench.toggleExplorer')).toContain('E')
    expect(await registry.execute('workbench.toggleExplorer')).toBe(true)
    expect(ran).toBe(1)

    const editContextHost = document.createElement('div')
    Object.defineProperty(editContextHost, 'editContext', { value: {}, configurable: true })
    expect(adapter.isTextEntryTarget(editContextHost)).toBe(true)

    unregister()
    expect(registry.get('workbench.toggleExplorer')).toBeUndefined()
  })
})

describe('createHotkeyAdapter', () => {
  const keymap = [
    { keys: 'Control+B', command: 'workbench.toggleExplorer' },
    { keys: 'Control+`', command: 'workbench.toggleExplorer' },
    // A user override that turns Control+B into a no-op.
    { keys: 'Control+B', command: null, source: 'user' as const },
    { keys: 'Control+S', command: 'workbench.save' },
    // Context-scoped: static hints keep Control+S.
    { keys: 'Control+S', unbind: 'workbench.save', context: 'Terminal' },
    { keys: 'Control+K Control+S', command: 'workbench.saveAll' },
    { keys: 'Control+P', command: 'workbench.quickOpen' },
    { keys: 'Control+P', unbind: 'workbench.quickOpen' },
    // A default-rank clear can't remove a user binding.
    { keys: 'Control+O', command: 'workbench.open' },
    { keys: 'Control+O', command: null, source: 'default' as const },
    // A clear only drops what it precedes: this user binding comes after the user clear.
    { keys: 'Control+G', command: null, source: 'user' as const },
    { keys: 'Control+G', command: 'workbench.goto' },
  ]

  function setup() {
    const dispatcher = createBrowserDispatcher({ platform: 'linux', keymap, root: document })
    const root = dispatcher.createNode()
    dispatcher.focus(root)
    const adapter = createHotkeyAdapter({ dispatcher, root, keymap, platform: 'linux' })
    const ran: string[] = []
    const unregister = adapter.registerCommands(
      ['workbench.save', 'workbench.saveAll'].map((id) => ({
        id,
        label: id,
        run: () => void ran.push(id),
      })),
    )
    const press = (...strokes: readonly { readonly key: string; readonly ctrlKey?: boolean }[]) => {
      for (const stroke of strokes) {
        const event = new KeyboardEvent('keydown', { ...stroke, bubbles: true, cancelable: true })
        dispatcher.handleKey(keyInputFromKeyboardEvent(event), event)
      }
    }
    return { adapter, dispatcher, root, ran, unregister, press }
  }

  test("hints are the keymap's chords in order, minus context-free removals", () => {
    const { adapter, dispatcher } = setup()
    expect(adapter.getBindings('workbench.toggleExplorer')).toEqual(['Control+`'])
    expect(adapter.getBindings('workbench.save')).toEqual(['Control+S'])
    expect(adapter.getBindings('workbench.saveAll')).toEqual(['Control+K Control+S'])
    expect(adapter.getBindings('workbench.quickOpen')).toEqual([])
    expect(adapter.getBindings('workbench.open')).toEqual(['Control+O'])
    expect(adapter.getBindings('workbench.goto')).toEqual(['Control+G'])
    expect(adapter.getBindings('workbench.unknown')).toEqual([])
    expect(adapter.formatHint('workbench.save')).toBe('Ctrl+S')
    expect(adapter.formatHint('workbench.quickOpen')).toBeUndefined()
    dispatcher.dispose()
  })

  test('context-free hints match what a key press runs from the root', () => {
    const { adapter, dispatcher, ran, press } = setup()
    const runs = (
      id: string,
      ...strokes: readonly { readonly key: string; readonly ctrlKey?: boolean }[]
    ) => {
      const node = dispatcher.createNode({ parent: dispatcher.focused() })
      const seen: string[] = []
      const stop = node.handle(id, () => void seen.push(id))
      dispatcher.focus(node)
      press(...strokes)
      stop()
      node.remove()
      return seen.length > 0
    }
    expect(runs('workbench.toggleExplorer', { key: 'b', ctrlKey: true })).toBe(false)
    expect(runs('workbench.toggleExplorer', { key: '`', ctrlKey: true })).toBe(true)
    expect(runs('workbench.quickOpen', { key: 'p', ctrlKey: true })).toBe(false)
    expect(runs('workbench.open', { key: 'o', ctrlKey: true })).toBe(true)
    expect(runs('workbench.goto', { key: 'g', ctrlKey: true })).toBe(true)
    expect(adapter.getBindings('workbench.toggleExplorer')).toEqual(['Control+`'])
    expect(ran).toEqual([])
    dispatcher.dispose()
  })

  test('a keymap-wide removal drops a context-scoped binding, as dispatch does', () => {
    const scoped = {
      keys: 'Control+S',
      command: 'workbench.save',
      context: 'Terminal',
      source: 'default' as const,
    }
    const removals = [
      { keys: 'Control+S', command: null, source: 'user' as const },
      { keys: 'Control+S', unbind: 'workbench.save', source: 'user' as const },
    ]
    for (const removal of removals) {
      const scopedKeymap = [scoped, removal]
      const dispatcher = createBrowserDispatcher({
        platform: 'linux',
        keymap: scopedKeymap,
        root: document,
      })
      const root = dispatcher.createNode()
      const terminal = dispatcher.createNode({ parent: root, context: 'Terminal' })
      const adapter = createHotkeyAdapter({
        dispatcher,
        root,
        keymap: scopedKeymap,
        platform: 'linux',
      })
      const ran: string[] = []
      adapter.registerCommands([
        { id: 'workbench.save', label: 'Save', run: () => void ran.push('save') },
      ])
      dispatcher.focus(terminal)
      const event = new KeyboardEvent('keydown', {
        key: 's',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      dispatcher.handleKey(keyInputFromKeyboardEvent(event), event)
      expect(ran).toEqual([])
      expect(adapter.getBindings('workbench.save')).toEqual([])
      dispatcher.dispose()
    }
  })

  test('registered commands run through the root, and unregistering stops them', () => {
    const { adapter, ran, press, unregister, dispatcher, root } = setup()
    press({ key: 's', ctrlKey: true })
    press({ key: 'k', ctrlKey: true }, { key: 's', ctrlKey: true })
    expect(ran).toEqual(['workbench.save', 'workbench.saveAll'])
    unregister()
    press({ key: 's', ctrlKey: true })
    expect(ran).toEqual(['workbench.save', 'workbench.saveAll'])
    expect(adapter.getTerminalParentScope?.()).toEqual({ dispatcher, parent: root })
    dispatcher.dispose()
  })
})
