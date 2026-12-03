import {
  compileKeymap,
  detectPlatform,
  formatForDisplay,
  type BrowserDispatcher,
  type FocusNode,
  type HostedFocusNode,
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
  /** The keymap the dispatcher was created with; it lists the chords each command could use. */
  readonly keymap: readonly KeymapEntry[];
  readonly platform?: HotkeyPlatform;
}

/**
 * `HotkeyAdapter` over an `@shaulavo/hotkeys` browser dispatcher: commands run when the dispatcher
 * resolves their binding and the key's focus path reaches `root`. A command's bindings are the
 * keymap chords that the dispatcher itself resolves to it from its current focus, so hints follow
 * unbinds, `command: null` overrides and context filtering exactly as a key press would. Attach
 * `root` to the document element so it is the focus when nothing more specific is.
 */
export function createHotkeyAdapter(options: HotkeyAdapterOptions): HotkeyAdapter {
  const { dispatcher, root } = options;
  const platform = options.platform ?? detectPlatform();
  const chordsByCommand = groupChordsByCommand(options.keymap, platform);

  const getBindings = (commandId: string): readonly string[] => {
    const chords = chordsByCommand.get(commandId);
    if (!chords || !isOnPath(root, dispatcher.focused())) return [];
    return chords.filter((chord) => dispatcher.explain(chord).active[0]?.command === commandId);
  };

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

/** The distinct chords each command is bound to, in keymap order, before any resolution. */
function groupChordsByCommand(
  keymap: readonly KeymapEntry[],
  platform: HotkeyPlatform,
): ReadonlyMap<string, readonly string[]> {
  const byCommand = new Map<string, string[]>();
  for (const { payload } of compileKeymap(keymap, platform).bindings) {
    if (payload.command === null) continue;
    const chords = byCommand.get(payload.command);
    if (!chords) byCommand.set(payload.command, [payload.chord]);
    else if (!chords.includes(payload.chord)) chords.push(payload.chord);
  }
  return byCommand;
}

/** True when `node` is `focused` or one of its ancestors, so a key there bubbles up to `node`. */
function isOnPath(node: HostedFocusNode, focused: HostedFocusNode | null): boolean {
  for (let current = focused; current; current = current.parent) {
    if (current === node) return true;
  }
  return false;
}
