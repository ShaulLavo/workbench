import {
  compileKeymap,
  detectPlatform,
  formatForDisplay,
  type BrowserDispatcher,
  type CompiledBinding,
  type FocusNode,
  type KeymapEntry,
} from "@shaulavo/hotkeys";
import type { HotkeyAdapter, TerminalHotkeyParentScope, WorkbenchCommand } from "./adapters/hotkeys.js";
import { isEditableTextSurface } from "./focus-policy.js";
import { createSubscribable, type Subscribable } from "./subscribable.js";

export interface CommandRegistry {
  readonly commands: Subscribable<readonly WorkbenchCommand[]>;
  register(commands: readonly WorkbenchCommand[]): () => void;
  get(id: string): WorkbenchCommand | undefined;
  execute(id: string): Promise<boolean>;
}

export function createCommandRegistry(): CommandRegistry {
  const byId = new Map<string, WorkbenchCommand>();
  const store = createSubscribable<readonly WorkbenchCommand[]>([]);

  const emit = (): void => {
    store.set(Array.from(byId.values()));
  };

  return {
    commands: store,
    register(entries) {
      for (const entry of entries) byId.set(entry.id, entry);
      emit();
      return () => {
        let changed = false;
        for (const entry of entries) {
          if (byId.get(entry.id) === entry) {
            byId.delete(entry.id);
            changed = true;
          }
        }
        if (changed) emit();
      };
    },
    get: (id) => byId.get(id),
    async execute(id) {
      const command = byId.get(id);
      if (!command) return false;
      if (command.enabled && !command.enabled()) return false;
      await command.run();
      return true;
    },
  };
}

type HotkeyPlatform = "mac" | "windows" | "linux";

export interface DefaultHotkeyAdapterOptions {
  readonly registry?: CommandRegistry;
  /** Optional per-command binding overrides. */
  readonly resolveOverrides?: (commandId: string) => readonly string[] | undefined;
  readonly platform?: HotkeyPlatform;
  /** Optional parent focus scope for hosted Ghostty terminal hotkey attachment. */
  readonly terminalParentScope?: TerminalHotkeyParentScope;
}

function normalizeBindings(binding: string | readonly string[] | undefined): readonly string[] {
  if (!binding) return [];
  return typeof binding === "string" ? [binding] : binding;
}

/**
 * Default backend-neutral `HotkeyAdapter` built on `@shaulavo/hotkeys` with EditContext-aware
 * text-entry detection for editors where `isContentEditable` is false.
 */
export function createDefaultHotkeyAdapter(options?: DefaultHotkeyAdapterOptions): HotkeyAdapter {
  const registry = options?.registry ?? createCommandRegistry();
  const platform = options?.platform ?? detectPlatform();

  const getBindings = (commandId: string): readonly string[] => {
    const override = options?.resolveOverrides?.(commandId);
    if (override) return override;
    return normalizeBindings(registry.get(commandId)?.defaultBinding);
  };

  return {
    registerCommands: (commands) => registry.register(commands),
    getBindings,
    formatHint: (commandId) => formatBindingHint(getBindings(commandId)[0], platform),
    isTextEntryTarget: (target) => isEditableTextSurface(target),
    getTerminalParentScope: options?.terminalParentScope ? () => options.terminalParentScope : undefined,
  };
}

function formatBindingHint(binding: string | undefined, platform: HotkeyPlatform): string | undefined {
  if (!binding) return undefined;
  try {
    return formatForDisplay(binding, { platform });
  } catch {
    return binding;
  }
}

export interface HotkeyAdapterOptions {
  readonly dispatcher: BrowserDispatcher;
  /** Focus node that runs registered commands; it is also the parent scope for hosted terminals. */
  readonly root: FocusNode<KeyboardEvent>;
  /** The keymap the dispatcher was created with; hints list its chords for each command. */
  readonly keymap: readonly KeymapEntry[];
  readonly platform?: HotkeyPlatform;
}

/**
 * `HotkeyAdapter` over an `@shaulavo/hotkeys` browser dispatcher: commands run when the dispatcher
 * resolves their binding and the key's focus path reaches `root`. Hints are static keymap bindings:
 * each command's chords for the platform, in keymap order, minus chords that a context-free
 * `command: null` or `unbind` entry removes. They do not follow focus or context-scoped entries;
 * focus-aware hints wait on a read-only preview API in `@shaulavo/hotkeys`.
 */
export function createHotkeyAdapter(options: HotkeyAdapterOptions): HotkeyAdapter {
  const { dispatcher, root } = options;
  const platform = options.platform ?? detectPlatform();
  const chordsByCommand = staticChordsByCommand(options.keymap, platform);
  const getBindings = (commandId: string): readonly string[] => chordsByCommand.get(commandId) ?? [];

  return {
    registerCommands(commands) {
      const stops = commands.map((command) =>
        root.handle(command.id, () => {
          if (command.enabled && !command.enabled()) return false;
          void command.run();
          return true;
        }),
      );
      return () => {
        for (const stop of stops) stop();
      };
    },
    getBindings,
    formatHint: (commandId) => formatBindingHint(getBindings(commandId)[0], platform),
    isTextEntryTarget: (target) => isEditableTextSurface(target),
    getTerminalParentScope: () => ({ dispatcher, parent: root }),
  };
}

/** Each command's distinct chords in keymap order, without those a context-free removal drops. */
function staticChordsByCommand(
  keymap: readonly KeymapEntry[],
  platform: HotkeyPlatform,
): ReadonlyMap<string, readonly string[]> {
  const bindings = Array.from(compileKeymap(keymap, platform).bindings, ({ payload }) => payload);
  const removals = bindings.filter((binding) => binding.command === null && binding.predicate === undefined);
  const byCommand = new Map<string, string[]>();
  for (const binding of bindings) {
    if (binding.command === null) continue;
    if (removals.some((removal) => removes(removal, binding))) continue;
    const chords = byCommand.get(binding.command);
    if (!chords) byCommand.set(binding.command, [binding.chord]);
    else if (!chords.includes(binding.chord)) chords.push(binding.chord);
  }
  return byCommand;
}

/**
 * Whether a context-free removal drops a context-free binding of the same chord. Resolution walks
 * higher source ranks first, then later entries, and a removal (a `command: null` clear, or an
 * `unbind` of this command) only drops bindings it comes before.
 */
function removes(removal: CompiledBinding, binding: CompiledBinding): boolean {
  if (removal.chord !== binding.chord || binding.predicate !== undefined) return false;
  if (removal.unbind !== null && removal.unbind !== binding.command) return false;
  return removal.rank > binding.rank || (removal.rank === binding.rank && removal.index > binding.index);
}
