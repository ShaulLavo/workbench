import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { detectPlatform } from "@shaulavo/hotkeys";
import {
  createReplayGate,
  type HotkeyAdapter,
  type ReplayGate,
  type Subscribable,
  type TerminalAdapter,
  type TerminalAttachment,
  type TerminalSavedScroll,
  type TerminalStreamEvent,
} from "../core/index";
import { observeWorkbenchTheme, type ThemeVersionSource } from "../tokens/index";
import { cx, PointContextMenu, type ContextMenuItem } from "../ui/index";
import { Terminal, type GhosttyRuntime, type GhosttyWebGpuTerminalSubscription } from "ghostty-webgpu";
import { attachTerminalHotkeys } from "ghostty-webgpu/hotkeys";
import { registerTerminalFileLinks } from "./links";
import { getSharedGhosttyRuntime } from "./runtime";
import { TerminalAccessoryBar } from "./terminal-accessory-bar";
import {
  applyTerminalAppearanceToInstance,
  resolveTerminalAppearance,
  terminalCursorOptions,
  type TerminalThemeInput,
} from "./theme";

export interface TerminalViewProps {
  readonly adapter: TerminalAdapter;
  readonly sessionId: string;
  readonly active?: boolean;
  /** Optional typed palette override bypassing CSS token probing. */
  readonly theme?: Subscribable<TerminalThemeInput>;
  /** Optional invalidation signal when consumer updates a stylesheet without mutating attributes. */
  readonly themeVersion?: ThemeVersionSource;
  /** Optional desktop numeric font size or reactive `Subscribable<number>` override. */
  readonly fontSize?: number | Subscribable<number>;
  readonly mobileFontSize?: number;
  readonly backgroundOpacity?: number;
  readonly cursorBlink?: boolean;
  readonly scrollbackLimit?: number;
  readonly lowLatency?: boolean;
  readonly screenReader?: boolean;
  readonly accessibilityLabel?: string;
  /** Changing the padding values reconstructs the renderer and reattaches the session. */
  readonly padding?: NonNullable<Parameters<typeof Terminal.create>[0]>["padding"];
  /** `"auto"` uses `"outline"` on desktop viewports and solid cursor on phones. */
  readonly cursorInactiveStyle?: "outline" | "block" | "bar" | "underline" | "none" | "auto";
  readonly hotkeys?: HotkeyAdapter;
  readonly onHotkeyError?: (cause: unknown, operation: string) => void;
  /** Optional Ghostty runtime loader. Changing its identity reconstructs the renderer. */
  readonly loadRuntime?: (signal: AbortSignal) => Promise<GhosttyRuntime>;
  readonly onPasteFailed?: (reason: "unavailable" | "denied") => void;
  readonly showAccessoryBar?: boolean;
  readonly disableContextMenu?: boolean;
  readonly extraContextMenuItems?: readonly ContextMenuItem[];
  readonly inertWhenNotReady?: boolean;
  readonly canvasHostClassName?: string;
  readonly dataPosition?: "single" | "left" | "right" | "hidden";
  readonly dataSplitFocused?: boolean;
  /** Called when the Ghostty renderer opens, before the stream attachment is ready. */
  readonly onTerminalReady?: (terminal: Terminal) => void;
  /** Called immediately before `TerminalView` disposes a terminal reported via `onTerminalReady`. */
  readonly onBeforeDispose?: (terminal: Terminal, sessionId: string) => void;
  readonly onAttached?: (terminal: Terminal, attachment: TerminalAttachment) => void;
  readonly onReadyChange?: (ready: boolean) => void;
  readonly onFramePainted?: (terminal: Terminal) => void;
  readonly onScrollbackLengthChange?: (length: number) => void;
  readonly onTitleChange?: (title: string) => void;
  readonly onProcessChange?: (process: string | null) => void;
  readonly onExit?: (exitCode: number | null) => void;
  readonly onBell?: () => void;
  readonly onClear?: (terminal: Terminal, attachment: TerminalAttachment | null) => void;
  readonly onContextMenuCapture?: (event: MouseEvent<HTMLDivElement>, terminal: Terminal | null) => void;
  readonly onPointerDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
  readonly renderError?: (message: string) => ReactNode;
  readonly onError?: (message: string, cause?: unknown) => void;
  readonly children?: ReactNode;
  readonly className?: string;
}

function isSubscribableNumber(
  value: number | Subscribable<number> | undefined,
): value is Subscribable<number> {
  return typeof value === "object" && value !== null && typeof value.getSnapshot === "function";
}

interface ContextMenuState {
  readonly open: boolean;
  readonly x: number;
  readonly y: number;
  readonly selectionText: string;
  readonly hints: TerminalMenuHints;
}

interface TerminalMenuHints {
  readonly copy: string | undefined;
  readonly paste: string | undefined;
  readonly selectAll: string | undefined;
  readonly clear: string | undefined;
}

const NO_MENU_HINTS: TerminalMenuHints = {
  copy: undefined,
  paste: undefined,
  selectAll: undefined,
  clear: undefined,
};

/** Read when the menu opens; the state keeps them through the close animation. */
function readMenuHints(hotkeys: HotkeyAdapter | undefined): TerminalMenuHints {
  if (!hotkeys) return NO_MENU_HINTS;
  return {
    copy: hotkeys.formatHint("terminal.copy"),
    paste: hotkeys.formatHint("terminal.paste"),
    selectAll: hotkeys.formatHint("terminal.selectAll"),
    clear: hotkeys.formatHint("terminal.clear"),
  };
}

async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to execCommand copy below when Clipboard API is restricted.
    }
  }
  const helper = document.createElement("textarea");
  helper.value = text;
  helper.style.position = "fixed";
  helper.style.opacity = "0";
  document.body.appendChild(helper);
  helper.select();
  try {
    document.execCommand("copy");
  } finally {
    helper.remove();
  }
}

async function readClipboardWithFeedback(
  isStale: () => boolean,
  onPasteFailed: ((reason: "unavailable" | "denied") => void) | undefined,
): Promise<string | null> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
    if (!isStale()) onPasteFailed?.("unavailable");
    return null;
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    if (!isStale()) onPasteFailed?.("denied");
    return null;
  }
}

export interface TerminalHotkeyBindingOptions {
  readonly hotkeys: HotkeyAdapter | undefined;
  readonly getScreenReader: () => boolean;
  readonly getOnError: () => ((cause: unknown, operation: string) => void) | undefined;
  /** Replaces Ghostty's built-in scrollback clear on the clear key (skipped on the alternate screen). */
  readonly clear?: () => void;
}

/** Attaches hosted or standalone Ghostty hotkeys with live screen-reader and error forwarding. */
export function attachConfiguredTerminalHotkeys(
  terminal: Terminal,
  options: TerminalHotkeyBindingOptions,
): (() => void) | null {
  if (!options.hotkeys) return null;
  const parentScope = options.hotkeys.getTerminalParentScope?.();
  const onError = (cause: unknown, operation: string): void => {
    const handler = options.getOnError();
    if (handler) {
      handler(cause, operation);
      return;
    }
    console.error(operation, cause);
  };
  const screenReaderMode = (): boolean => options.getScreenReader();
  const conn = parentScope
    ? attachTerminalHotkeys(terminal, {
        mode: "hosted",
        dispatcher: parentScope.dispatcher,
        parent: parentScope.parent,
        platform: detectPlatform(),
        screenReaderMode,
        onError,
        clear: options.clear,
      })
    : attachTerminalHotkeys(terminal, {
        mode: "standalone",
        platform: detectPlatform(),
        screenReaderMode,
        onError,
        clear: options.clear,
      });
  return () => conn.dispose();
}

interface TerminalContextMenuProps {
  readonly open: boolean;
  readonly x: number;
  readonly y: number;
  readonly selectionText: string;
  readonly hints: TerminalMenuHints;
  readonly extraItems?: readonly ContextMenuItem[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onCopy: (text: string) => void;
  readonly onPaste: () => void;
  readonly onSelectAll: () => void;
  readonly onClear: () => void;
}

function TerminalContextMenu({
  open,
  x,
  y,
  selectionText,
  hints,
  extraItems,
  onOpenChange,
  onCopy,
  onPaste,
  onSelectAll,
  onClear,
}: TerminalContextMenuProps) {
  const baseItems: readonly ContextMenuItem[] = [
    {
      id: "copy",
      label: "Copy",
      hint: hints.copy,
      disabled: selectionText.length === 0,
      testId: "wb-term-ctx-copy",
      onSelect: () => {
        if (selectionText) onCopy(selectionText);
      },
    },
    {
      id: "paste",
      label: "Paste",
      hint: hints.paste,
      testId: "wb-term-ctx-paste",
      onSelect: onPaste,
    },
    {
      id: "select-all",
      label: "Select all",
      hint: hints.selectAll,
      separatorBefore: true,
      testId: "wb-term-ctx-select-all",
      onSelect: onSelectAll,
    },
    {
      id: "clear",
      label: "Clear terminal",
      hint: hints.clear,
      separatorBefore: true,
      testId: "wb-term-ctx-clear",
      onSelect: onClear,
    },
  ];
  const items = extraItems ? baseItems.concat(extraItems) : baseItems;
  return (
    <PointContextMenu
      open={open}
      x={x}
      y={y}
      items={items}
      label="Terminal actions"
      onOpenChange={onOpenChange}
    />
  );
}

function isSafeExternalUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function waitForDocumentFonts(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.ready) return;
  try {
    await document.fonts.ready;
  } catch {
    // Proceed with fallback metrics if font readiness rejects.
  }
}

function hasTerminalHostSize(host: HTMLElement): boolean {
  return host.clientWidth > 0 && host.clientHeight > 0;
}

function waitForTerminalHost(host: HTMLElement, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted || hasTerminalHostSize(host)) {
      resolve(!signal.aborted);
      return;
    }
    const observer = new ResizeObserver(() => {
      if (hasTerminalHostSize(host)) finish(true);
    });
    const onAbort = () => finish(false);
    function finish(visible: boolean): void {
      observer.disconnect();
      signal.removeEventListener("abort", onAbort);
      resolve(visible);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    observer.observe(host);
  });
}

function exitDetail(exitCode: number | null): string {
  return exitCode === null ? "Process exited" : `Process exited (${exitCode})`;
}

function disposeTerminalResources(disposers: readonly (() => void)[]): void {
  const failures: unknown[] = [];
  for (const dispose of disposers) {
    try {
      dispose();
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Could not release terminal resources");
}

const ECMA48_CAN = new Uint8Array([0x18]);

export type TerminalReplyTarget = ((bytes: Uint8Array) => void) | "attachment" | null;

export interface TerminalStreamTarget {
  readonly gate: ReplayGate;
  readonly terminal: Pick<Terminal, "write" | "writeln" | "reset"> & {
    readonly appearance: { readonly grid: { readonly columns: number; readonly rows: number } };
  };
  readonly onResize: (cols: number, rows: number) => void;
  readonly onProcessChange?: (process: string | null) => void;
  readonly onTitleChange?: (title: string) => void;
  readonly onExit?: (exitCode: number | null) => void;
  /** Optional synchronous write-provenance wrapper for VT reply routing. */
  readonly runWrite?: (replyTarget: TerminalReplyTarget, run: () => void) => void;
  /** Optional per-attachment stream state for ECMA-48 CAN (`0x18`) cancellation and disconnect reply gating. */
  readonly replayState?: { sawReplay: boolean; connected?: boolean; wroteBytes?: boolean };
}

function cancelPendingParser(
  target: TerminalStreamTarget,
  run: (replyTarget: TerminalReplyTarget, fn: () => void) => void,
  onlyReplay: boolean,
): void {
  const state = target.replayState;
  if (!state) return;
  const shouldCancel = onlyReplay ? state.sawReplay : state.sawReplay || Boolean(state.wroteBytes);
  if (!shouldCancel) return;
  state.sawReplay = false;
  state.wroteBytes = false;
  run(null, () => target.terminal.write(ECMA48_CAN));
}

function resolveAccessibilityLabel(label: string | undefined): string {
  return label?.trim() || "Terminal input";
}

/** Dispatches one `TerminalStreamEvent` onto a terminal + `ReplayGate`, keeping reconnects alive. */
export function applyTerminalStreamEvent(event: TerminalStreamEvent, target: TerminalStreamTarget): void {
  const run = (replyTarget: TerminalReplyTarget, fn: () => void): void => {
    if (target.runWrite) target.runWrite(replyTarget, fn);
    else fn();
  };

  if (event.type === "ready") {
    cancelPendingParser(target, run, false);
    if (target.replayState) target.replayState.connected = true;
    target.gate.begin();
    if (event.restoredHistory) {
      run(null, () =>
        target.terminal.writeln("\r\n[Previous output restored. A new terminal process has started.]"),
      );
    }
    const grid = target.terminal.appearance.grid;
    target.onResize(grid.columns, grid.rows);
    return;
  }
  if (event.type === "replay") {
    if (target.replayState) {
      target.replayState.sawReplay = true;
      target.replayState.wroteBytes = true;
    }
    run(null, () => target.terminal.write(event.data));
    return;
  }
  if (event.type === "output") {
    if (target.replayState) target.replayState.wroteBytes = true;
    const isDisconnected = target.replayState?.connected === false;
    const requestedTarget: TerminalReplyTarget =
      event.sendReply === undefined ? "attachment" : event.sendReply;
    const replyTarget: TerminalReplyTarget =
      isDisconnected && requestedTarget === "attachment" ? null : requestedTarget;
    run(replyTarget, () => target.terminal.write(event.data));
    return;
  }
  if (event.type === "replay-complete") {
    cancelPendingParser(target, run, true);
    target.gate.complete();
    return;
  }
  if (event.type === "cleared") {
    if (target.replayState) {
      target.replayState.sawReplay = false;
      target.replayState.wroteBytes = false;
    }
    run(null, () => target.terminal.reset());
    return;
  }
  if (event.type === "process") {
    target.onProcessChange?.(event.name);
    return;
  }
  if (event.type === "title") {
    target.onTitleChange?.(event.title);
    return;
  }
  if (event.type === "exit") {
    run(null, () => {
      target.terminal.writeln("");
      target.terminal.writeln(exitDetail(event.exitCode));
    });
    target.onExit?.(event.exitCode);
    return;
  }
  if (event.type === "error") {
    run(null, () => {
      target.terminal.writeln("");
      target.terminal.writeln(event.message);
    });
    return;
  }
  if (event.type === "disconnected") {
    cancelPendingParser(target, run, false);
    if (target.replayState) target.replayState.connected = false;
    if (event.willReconnect) {
      target.gate.suspend();
    } else {
      target.gate.close();
    }
  }
}

export interface PasteClipboardSnapshotOptions {
  readonly targetTerminal: Pick<Terminal, "paste"> | null;
  readonly getCurrentTerminal: () => Pick<Terminal, "paste"> | null;
  readonly targetSessionId: string;
  readonly getCurrentSessionId: () => string;
  readonly isInputReady: () => boolean;
  readonly readClipboard: () => Promise<string | null>;
}

/**
 * Reads clipboard text and forwards it through Ghostty's `terminal.paste()` (preserving
 * bracketed-paste encoding), aborting if the terminal or active session changed mid-read.
 */
export async function pasteClipboardIntoTerminal(options: PasteClipboardSnapshotOptions): Promise<boolean> {
  if (!options.targetTerminal) return false;
  const text = await options.readClipboard();
  if (!text || !options.isInputReady()) return false;
  if (options.getCurrentTerminal() !== options.targetTerminal) return false;
  if (options.getCurrentSessionId() !== options.targetSessionId) return false;
  options.targetTerminal.paste(text);
  return true;
}

/**
 * Ghostty WebGPU React 19 terminal view with shared borrowed runtime, ordered attach/replay
 * `ReplayGate`, reactive CSS-token and typed-palette theme/font sync across startup races and
 * pane reattachment, capture-phase context menu with selection snapshot, workspace file links,
 * and optional mobile hardware-key accessory bar.
 */
export function TerminalView({
  adapter,
  sessionId,
  active = true,
  theme,
  themeVersion,
  fontSize,
  mobileFontSize,
  backgroundOpacity,
  cursorBlink = false,
  scrollbackLimit,
  lowLatency = false,
  screenReader = false,
  accessibilityLabel,
  padding,
  cursorInactiveStyle,
  hotkeys,
  onHotkeyError,
  loadRuntime,
  onPasteFailed,
  showAccessoryBar = false,
  disableContextMenu = false,
  extraContextMenuItems,
  inertWhenNotReady = false,
  canvasHostClassName,
  dataPosition,
  dataSplitFocused,
  onTerminalReady,
  onBeforeDispose,
  onAttached,
  onReadyChange,
  onFramePainted,
  onScrollbackLengthChange,
  onTitleChange,
  onProcessChange,
  onExit,
  onBell,
  onClear,
  onContextMenuCapture,
  onPointerDown,
  renderError,
  onError,
  children,
  className,
}: TerminalViewProps) {
  // Imperative Ghostty WASM canvas host wrapper: retains terminal across Fast Refresh and async handovers.
  "use no memo";

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const attachmentRef = useRef<TerminalAttachment | null>(null);
  const inputReadyRef = useRef(false);
  const focusedRef = useRef(false);
  const activeRef = useRef(active);
  const pasteGenerationRef = useRef(0);
  const latestScrollRef = useRef<TerminalSavedScroll | null>(null);
  const teardownRef = useRef<(() => void) | null>(null);
  const hotkeyCleanupRef = useRef<(() => void) | null>(null);
  const hasPadding = padding !== undefined;
  const paddingTop = typeof padding === "number" ? padding : padding?.top;
  const paddingRight = typeof padding === "number" ? padding : padding?.right;
  const paddingBottom = typeof padding === "number" ? padding : padding?.bottom;
  const paddingLeft = typeof padding === "number" ? padding : padding?.left;

  useLayoutEffect(() => {
    activeRef.current = active;
    if (!active) pasteGenerationRef.current += 1;
  }, [active]);

  const propsRef = useRef({
    sessionId,
    theme,
    fontSize,
    mobileFontSize,
    backgroundOpacity,
    cursorBlink,
    screenReader,
    accessibilityLabel,
    cursorInactiveStyle,
    hotkeys,
    onHotkeyError,
    onPasteFailed,
    onTerminalReady,
    onBeforeDispose,
    onAttached,
    onReadyChange,
    onFramePainted,
    onScrollbackLengthChange,
    onTitleChange,
    onProcessChange,
    onExit,
    onBell,
    onClear,
    onContextMenuCapture,
    onError,
  });
  useLayoutEffect(() => {
    propsRef.current = {
      sessionId,
      theme,
      fontSize,
      mobileFontSize,
      backgroundOpacity,
      cursorBlink,
      screenReader,
      accessibilityLabel,
      cursorInactiveStyle,
      hotkeys,
      onHotkeyError,
      onPasteFailed,
      onTerminalReady,
      onBeforeDispose,
      onAttached,
      onReadyChange,
      onFramePainted,
      onScrollbackLengthChange,
      onTitleChange,
      onProcessChange,
      onExit,
      onBell,
      onClear,
      onContextMenuCapture,
      onError,
    };
  });

  const [ready, setReady] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<{
    readonly scheme: string;
    readonly opacity: number;
    readonly fontSize: number;
    readonly backend: string;
  }>({
    scheme: "dark",
    opacity: backgroundOpacity ?? 1,
    fontSize: typeof fontSize === "number" ? fontSize : 13,
    backend: "pending",
  });
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({
    open: false,
    x: 0,
    y: 0,
    selectionText: "",
    hints: NO_MENU_HINTS,
  });
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active && contextMenu.open) {
      setContextMenu((prev) => ({ ...prev, open: false }));
    }
  }

  function syncAppearanceNow(): void {
    const terminal = terminalRef.current;
    const host = hostRef.current;
    if (!terminal || !host) return;
    const current = propsRef.current;
    const fontSizeProp = current.fontSize;
    const resolved = resolveTerminalAppearance(host, {
      theme: current.theme?.getSnapshot(),
      fontSizeOverride: isSubscribableNumber(fontSizeProp) ? fontSizeProp.getSnapshot() : undefined,
      fontSize: typeof fontSizeProp === "number" ? fontSizeProp : undefined,
      mobileFontSize: current.mobileFontSize,
      backgroundOpacity: current.backgroundOpacity,
      cursorBlink: current.cursorBlink,
    });
    applyTerminalAppearanceToInstance(terminal, resolved, focusedRef.current);
    setTelemetry({
      scheme: resolved.colorScheme,
      opacity: resolved.backgroundOpacity,
      fontSize: resolved.fontSize,
      backend: terminal.diagnostics.rendererBackend ?? "unknown",
    });
  }

  function applyInactiveCursorStyle(terminal: Terminal | null): void {
    if (!terminal) return;
    const mode = propsRef.current.cursorInactiveStyle;
    if (!mode) return;
    if (mode === "auto") {
      const desktop = typeof matchMedia === "function" && matchMedia("(min-width: 769px)").matches;
      terminal.setCursorInactiveStyle(desktop ? "outline" : undefined);
      return;
    }
    terminal.setCursorInactiveStyle(mode === "none" ? undefined : mode);
  }

  function syncHotkeys(terminal: Terminal): void {
    hotkeyCleanupRef.current?.();
    hotkeyCleanupRef.current = attachConfiguredTerminalHotkeys(terminal, {
      hotkeys: propsRef.current.hotkeys,
      getScreenReader: () => propsRef.current.screenReader,
      getOnError: () => propsRef.current.onHotkeyError,
      // With `onClear`, the clear key takes the same path as the context menu's "Clear terminal".
      clear: propsRef.current.onClear ? handleMenuClear : undefined,
    });
  }

  const hasOnClear = onClear !== undefined;
  useLayoutEffect(() => {
    const terminal = terminalRef.current;
    if (terminal) syncHotkeys(terminal);
  }, [hotkeys, hasOnClear]);

  // Run teardown during layout cleanup while `host` is still connected with live dimensions and
  // `propsRef.current` still holds the outgoing session's callbacks.
  useLayoutEffect(
    () => () => {
      teardownRef.current?.();
    },
    [
      adapter,
      sessionId,
      scrollbackLimit,
      lowLatency,
      loadRuntime,
      hasPadding,
      paddingTop,
      paddingRight,
      paddingBottom,
      paddingLeft,
    ],
  );

  // Primary Ghostty mount + ordered stream attachment lifecycle (StrictMode-safe).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const controller = new AbortController();
    const { signal } = controller;
    let terminal: Terminal | null = null;
    let terminalNotified = false;
    let attachment: TerminalAttachment | null = null;
    let linkCleanup: (() => void) | null = null;
    let pendingEvents: TerminalStreamEvent[] | null = [];
    const subs: GhosttyWebGpuTerminalSubscription[] = [];
    const inputDecoder = new TextDecoder();
    const replyDecoder = new TextDecoder();
    const writeStack: TerminalReplyTarget[] = [];
    const replayState = { sawReplay: false, connected: true, wroteBytes: false };

    const writeToAttachment = (bytes: Uint8Array, textDecoder: TextDecoder): void => {
      if (!attachment) return;
      if (attachment.writeBytes) {
        attachment.writeBytes(bytes);
        return;
      }
      const text = textDecoder.decode(bytes, { stream: true });
      if (text) attachment.write(text);
    };

    const runWrite = (replyTarget: TerminalReplyTarget, run: () => void): void => {
      writeStack.push(replyTarget);
      try {
        run();
      } finally {
        writeStack.pop();
      }
    };

    setReady(false);
    setErrorMessage(null);
    inputReadyRef.current = false;
    latestScrollRef.current = null;

    const resize = (cols: number, rows: number): void => {
      if (hasTerminalHostSize(host) && cols > 0 && rows > 0) attachment?.resize(cols, rows);
    };

    const open = async (): Promise<void> => {
      await waitForDocumentFonts();
      if (signal.aborted || (!hasTerminalHostSize(host) && !(await waitForTerminalHost(host, signal))))
        return;
      const runtime = await (loadRuntime ? loadRuntime(signal) : getSharedGhosttyRuntime());
      if (signal.aborted) return;

      const current = propsRef.current;
      const accessibleLabel = resolveAccessibilityLabel(current.accessibilityLabel);
      const nextTerminal = await Terminal.create({
        runtime: { kind: "borrowed", runtime },
        renderWhenOffscreen: true,
        presentation: lowLatency ? "immediate" : "frame",
        accessibleLabel,
        accessibility: current.screenReader ? {} : false,
        padding: hasPadding
          ? { top: paddingTop, right: paddingRight, bottom: paddingBottom, left: paddingLeft }
          : undefined,
        links: {
          activateUri: (uri: string) => {
            if (signal.aborted || !isSafeExternalUri(uri)) return;
            if (adapter.openExternalUrl) {
              adapter.openExternalUrl(uri);
            } else {
              window.open(uri, "_blank", "noopener,noreferrer");
            }
          },
        },
        appearance: {
          backgroundOpacity: current.backgroundOpacity ?? (current.theme ? 0 : 1),
          cursor: { blink: false, style: "outline" },
          scrollbackLimit,
        },
      });
      if (signal.aborted) {
        nextTerminal.dispose();
        return;
      }

      terminal = nextTerminal;
      if (!hasTerminalHostSize(host) && !(await waitForTerminalHost(host, signal))) return;
      await nextTerminal.open(host);
      if (signal.aborted) return;

      terminalRef.current = terminal;

      // Read latest appearance at async handover BEFORE first paint so startup races never stick.
      syncAppearanceNow();
      applyInactiveCursorStyle(terminal);
      terminal.setAccessibilityEnabled(propsRef.current.screenReader);
      terminal.textarea?.setAttribute(
        "aria-label",
        resolveAccessibilityLabel(propsRef.current.accessibilityLabel),
      );

      syncHotkeys(terminal);

      if (adapter.resolveFileLink && adapter.openFileLink) {
        const resolveFileLink = adapter.resolveFileLink.bind(adapter);
        const openFileLink = adapter.openFileLink.bind(adapter);
        const reg = registerTerminalFileLinks(terminal, {
          resolveFileLink,
          openFileLink,
        });
        linkCleanup = () => reg.dispose();
      }

      const gate = createReplayGate({
        terminal: {
          scrollBy: (delta) => {
            terminal?.scrollBy(delta);
          },
          refresh: (startRow, endRow) => {
            terminal?.refresh(startRow, endRow);
          },
          getRowCount: () => terminal?.appearance.grid.rows ?? 0,
        },
        getSavedScroll: () => adapter.getSavedScroll?.(sessionId) ?? null,
        onReadyChange: (isReady) => {
          if (signal.aborted) return;
          inputReadyRef.current = isReady;
          setReady(isReady);
          propsRef.current.onReadyChange?.(isReady);
        },
      });

      subs.push(
        terminal.onFrame(() => {
          if (signal.aborted || !terminal) return;
          if (attachment) {
            gate.paint();
            attachment.markRendered?.();
          }
          propsRef.current.onFramePainted?.(terminal);
        }),
      );

      subs.push(
        terminal.onData(({ bytes, origin }) => {
          if (bytes.byteLength === 0 || signal.aborted) return;
          if (origin === "reply" && writeStack.length > 0) {
            const replyTarget = writeStack[writeStack.length - 1];
            if (replyTarget === null) return;
            if (typeof replyTarget === "function") {
              replyTarget(bytes);
              return;
            }
            if (replayState.connected) writeToAttachment(bytes, replyDecoder);
            return;
          }
          if (!inputReadyRef.current || !attachment) return;
          writeToAttachment(bytes, origin === "reply" ? replyDecoder : inputDecoder);
        }),
      );

      subs.push(terminal.onResize(({ cols, rows }) => resize(cols, rows)));

      subs.push(
        terminal.on("scroll", ({ scrollbar, scrollbackLength }) => {
          latestScrollRef.current = {
            total: scrollbar.total,
            length: scrollbar.length,
            offset: scrollbar.offset,
          };
          propsRef.current.onScrollbackLengthChange?.(scrollbackLength);
        }),
      );

      subs.push(
        terminal.on("title", (title) => {
          propsRef.current.onTitleChange?.(title);
        }),
      );

      subs.push(
        terminal.on("bell", () => {
          propsRef.current.onBell?.();
        }),
      );

      const handleStreamEvent = (event: TerminalStreamEvent): void => {
        if (signal.aborted || !terminal) return;
        applyTerminalStreamEvent(event, {
          gate,
          terminal,
          onResize: resize,
          onProcessChange: (process) => propsRef.current.onProcessChange?.(process),
          onTitleChange: (title) => propsRef.current.onTitleChange?.(title),
          onExit: (exitCode) => propsRef.current.onExit?.(exitCode),
          runWrite,
          replayState,
        });
      };

      const notifyReady = propsRef.current.onTerminalReady;
      if (notifyReady) {
        terminalNotified = true;
        notifyReady(terminal);
      }
      if (signal.aborted || (!hasTerminalHostSize(host) && !(await waitForTerminalHost(host, signal))))
        return;
      const grid = terminal.appearance.grid;
      if (grid.columns <= 0 || grid.rows <= 0) throw new Error("Terminal host has no usable grid");
      const nextAttachment = await adapter.attach(sessionId, {
        initialSize: { cols: grid.columns, rows: grid.rows },
        signal,
        onEvent(event) {
          if (signal.aborted) return;
          if (pendingEvents) pendingEvents.push(event);
          else handleStreamEvent(event);
        },
      });
      if (signal.aborted) {
        nextAttachment.detach();
        return;
      }
      attachment = nextAttachment;
      attachmentRef.current = nextAttachment;
      // Re-sync appearance after async attach resolves so mid-boot theme toggles are reflected.
      syncAppearanceNow();
      const latestGrid = terminal.appearance.grid;
      if (latestGrid.columns !== grid.columns || latestGrid.rows !== grid.rows) {
        resize(latestGrid.columns, latestGrid.rows);
      }
      propsRef.current.onAttached?.(terminal, nextAttachment);
      for (const event of pendingEvents ?? []) handleStreamEvent(event);
      pendingEvents = null;
    };

    const teardown = (): void => {
      if (signal.aborted) return;
      if (teardownRef.current === teardown) teardownRef.current = null;
      controller.abort();
      pendingEvents = null;
      const savedScroll = latestScrollRef.current;
      const hotkeyCleanup = hotkeyCleanupRef.current;
      hotkeyCleanupRef.current = null;
      attachmentRef.current = null;
      const terminalToDispose = terminal;
      terminal = null;
      terminalRef.current = null;
      const wasReady = inputReadyRef.current;
      inputReadyRef.current = false;
      const { onBeforeDispose, onReadyChange } = propsRef.current;
      const disposers = subs.map((sub) => () => sub.dispose());
      subs.length = 0;
      disposers.push(
        () => {
          if (savedScroll) adapter.saveScroll?.(sessionId, savedScroll);
        },
        () => hotkeyCleanup?.(),
        () => linkCleanup?.(),
        () => attachment?.detach(),
        () => {
          if (terminalNotified && terminalToDispose) onBeforeDispose?.(terminalToDispose, sessionId);
        },
        () => terminalToDispose?.dispose(),
        () => host.replaceChildren(),
        () => {
          if (!wasReady) return;
          setReady(false);
          onReadyChange?.(false);
        },
      );
      disposeTerminalResources(disposers);
    };
    teardownRef.current = teardown;
    void open().catch((cause: unknown) => {
      if (signal.aborted) return;
      const msg = cause instanceof Error ? cause.message : "Unable to initialize terminal";
      let failure = cause;
      try {
        teardown();
      } catch (cleanupError) {
        failure = new AggregateError([cause, cleanupError], msg);
      }
      setErrorMessage(msg);
      propsRef.current.onError?.(msg, failure);
    });
    return teardown;
  }, [
    adapter,
    sessionId,
    scrollbackLimit,
    lowLatency,
    loadRuntime,
    hasPadding,
    paddingTop,
    paddingRight,
    paddingBottom,
    paddingLeft,
  ]);

  // Reactive theme, viewport font size, and optional typed-override subscriptions.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const stopTheme = observeWorkbenchTheme(host, syncAppearanceNow, { themeVersion });
    const stopOverride = theme?.subscribe(syncAppearanceNow);
    const stopFont = isSubscribableNumber(fontSize) ? fontSize.subscribe(syncAppearanceNow) : undefined;
    const media = typeof matchMedia === "function" ? matchMedia("(max-width: 768px)") : undefined;
    const onMediaChange = (): void => {
      syncAppearanceNow();
      applyInactiveCursorStyle(terminalRef.current);
    };
    media?.addEventListener("change", onMediaChange);
    syncAppearanceNow();
    applyInactiveCursorStyle(terminalRef.current);
    return () => {
      stopTheme();
      stopOverride?.();
      stopFont?.();
      media?.removeEventListener("change", onMediaChange);
    };
  }, [theme, themeVersion, fontSize, mobileFontSize, backgroundOpacity, cursorBlink, cursorInactiveStyle]);

  // Re-read and reapply current appearance whenever a pane becomes active again after collapse/switch.
  useEffect(() => {
    if (!active) return;
    syncAppearanceNow();
    const terminal = terminalRef.current;
    if (terminal && terminal.appearance.grid.rows > 0) {
      terminal.refresh(0, terminal.appearance.grid.rows - 1);
    }
  }, [active]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.setAccessibilityEnabled(screenReader);
    terminal.textarea?.setAttribute("aria-label", resolveAccessibilityLabel(accessibilityLabel));
  }, [screenReader, accessibilityLabel]);

  function handleFocus(): void {
    focusedRef.current = true;
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.setCursor(terminalCursorOptions(true, cursorBlink));
  }

  function handleBlur(event: FocusEvent<HTMLDivElement>): void {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    focusedRef.current = false;
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.setCursor(terminalCursorOptions(false, cursorBlink));
  }

  // Capture phase intercepts contextmenu before Ghostty's target-phase handler and snapshots selection.
  function handleContextMenuCapture(event: MouseEvent<HTMLDivElement>): void {
    if (!activeRef.current) return;
    const terminal = terminalRef.current;
    if (disableContextMenu) {
      propsRef.current.onContextMenuCapture?.(event, terminal);
      return;
    }
    if (!terminal) return;
    event.preventDefault();
    event.stopPropagation();
    propsRef.current.onContextMenuCapture?.(event, terminal);
    const selectionText = terminal.getSelection() ?? "";
    setContextMenu({
      open: true,
      x: event.clientX,
      y: event.clientY,
      selectionText,
      hints: readMenuHints(propsRef.current.hotkeys),
    });
  }

  function handleMenuCopy(text: string): void {
    void writeClipboardText(text);
  }

  function handleMenuPaste(): void {
    if (!activeRef.current || !inputReadyRef.current) return;
    const targetTerminal = terminalRef.current;
    const targetSessionId = propsRef.current.sessionId;
    const pasteGeneration = pasteGenerationRef.current;
    const isStale = (): boolean =>
      !activeRef.current ||
      pasteGenerationRef.current !== pasteGeneration ||
      !inputReadyRef.current ||
      terminalRef.current !== targetTerminal ||
      propsRef.current.sessionId !== targetSessionId;
    void pasteClipboardIntoTerminal({
      targetTerminal,
      getCurrentTerminal: () => terminalRef.current,
      targetSessionId,
      getCurrentSessionId: () => propsRef.current.sessionId,
      isInputReady: () => !isStale(),
      readClipboard: () => readClipboardWithFeedback(isStale, propsRef.current.onPasteFailed),
    });
  }

  function handleMenuSelectAll(): void {
    terminalRef.current?.selectAll();
  }

  function handleMenuClear(): void {
    const terminal = terminalRef.current;
    if (!terminal) return;
    if (propsRef.current.onClear) {
      propsRef.current.onClear(terminal, attachmentRef.current);
      return;
    }
    terminal.reset();
  }

  let errorOverlay: ReactNode = null;
  if (errorMessage) {
    errorOverlay = renderError ? (
      renderError(errorMessage)
    ) : (
      <div className="wb-terminal-error" role="alert" data-testid="wb-terminal-error">
        {errorMessage}
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      data-wb-terminal=""
      data-session-id={sessionId}
      data-position={dataPosition}
      data-split-focused={dataSplitFocused ? "true" : undefined}
      data-ready={ready ? "true" : "false"}
      data-color-scheme={telemetry.scheme}
      data-background-opacity={String(telemetry.opacity)}
      data-font-size={String(telemetry.fontSize)}
      data-renderer-backend={telemetry.backend}
      className={cx("wb-terminal-view", telemetry.opacity === 0 && "wb-terminal-transparent", className)}
      onPointerDown={onPointerDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onContextMenuCapture={handleContextMenuCapture}
    >
      <div
        ref={hostRef}
        className={cx("wb-terminal-canvas-host", canvasHostClassName)}
        data-testid={`wb-terminal-host-${sessionId}`}
        inert={inertWhenNotReady && !ready ? true : undefined}
      />
      {errorOverlay}
      {children}
      {showAccessoryBar ? (
        <TerminalAccessoryBar
          terminalRef={hostRef}
          onSendText={(text) => {
            if (inputReadyRef.current) attachmentRef.current?.write(text);
          }}
        />
      ) : null}
      {!disableContextMenu && active ? (
        <TerminalContextMenu
          open={contextMenu.open}
          x={contextMenu.x}
          y={contextMenu.y}
          selectionText={contextMenu.selectionText}
          hints={contextMenu.hints}
          extraItems={extraContextMenuItems}
          onOpenChange={(open) => setContextMenu((prev) => ({ ...prev, open }))}
          onCopy={handleMenuCopy}
          onPaste={handleMenuPaste}
          onSelectAll={handleMenuSelectAll}
          onClear={handleMenuClear}
        />
      ) : null}
    </div>
  );
}
