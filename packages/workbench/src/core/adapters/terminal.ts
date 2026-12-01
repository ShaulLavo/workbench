import type { ActivationFocusDecision } from "../focus-policy.js";
import type { Subscribable } from "../subscribable.js";

export type TerminalSessionStatus = "starting" | "ready" | "running" | "exited" | "failed" | "disconnected";

export interface TerminalSessionInfo {
  readonly id: string;
  readonly title: string;
  readonly status: TerminalSessionStatus;
  readonly exitCode?: number | null;
  readonly processName?: string | null;
  readonly cwd?: string;
}

export interface TerminalSavedScroll {
  readonly total: number;
  readonly length: number;
  readonly offset: number;
}

/** Ordered wire events for one terminal attachment. Historical scrollback arrives as `replay` between `ready` and `replay-complete`. */
export type TerminalStreamEvent =
  | { readonly type: "ready"; readonly restoredHistory?: boolean }
  | { readonly type: "replay"; readonly data: string | Uint8Array }
  | {
      readonly type: "output";
      readonly data: string | Uint8Array;
      /**
       * Optional per-event VT reply sink bound at receive time:
       * - `undefined`: single-viewer default, routing synchronous VT replies to `attachment.writeBytes ?? attachment.write`.
       * - `null`: observer viewer, suppressing VT replies in every gate phase.
       * - function: multi-viewer reply-granted frame bound to the originating socket and PTY generation.
       */
      readonly sendReply?: ((bytes: Uint8Array) => void) | null;
    }
  | { readonly type: "replay-complete" }
  | { readonly type: "cleared" }
  | { readonly type: "process"; readonly name: string | null }
  | { readonly type: "title"; readonly title: string }
  | { readonly type: "exit"; readonly exitCode: number | null }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "disconnected"; readonly willReconnect: boolean };

export interface TerminalAttachment {
  write(data: string): void;
  /** Optional raw-byte input path preserving non-UTF-8 or binary terminal input without re-encoding. */
  writeBytes?(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Optional hook called after Ghostty paints a frame (for flow control or viewport snapshots). */
  markRendered?(): void;
  /**
   * Detaches this view from the live stream without killing the underlying PTY process.
   * Called when the view is released. A hidden view may retain its attachment.
   */
  detach(): void;
}

export interface TerminalAttachOptions {
  readonly initialSize: { readonly cols: number; readonly rows: number };
  readonly signal: AbortSignal;
  readonly onEvent: (event: TerminalStreamEvent) => void;
}

export interface TerminalAdapter {
  readonly sessions: Subscribable<readonly TerminalSessionInfo[]>;
  readonly activeId: Subscribable<string | undefined>;
  readonly splitId: Subscribable<string | undefined>;
  /** Authoritative `[leftId, rightId]` split pair for adapters that support split terminals (`undefined` when unsplit). */
  readonly splitPair: Subscribable<readonly [leftId: string, rightId: string] | undefined>;

  createSession(options?: { readonly title?: string; readonly cwd?: string }): Promise<string>;
  /** Explicit user kill: terminates the PTY process and removes the session. */
  closeSession(id: string): Promise<void>;
  selectSession(id: string): void;
  renameSession(id: string, title: string): void;
  toggleSplit(id?: string): void;

  /**
   * Attaches a mounted TerminalView to a session and delivers ordered TerminalStreamEvents.
   * Events may arrive before the handle resolves and are processed after the handle is installed.
   * The handle must resolve independently of any frame acknowledgments from this view.
   * Backends without server-side replay emit `ready` then `replay-complete` immediately.
   */
  attach(id: string, options: TerminalAttachOptions): Promise<TerminalAttachment>;

  getSavedScroll?(id: string): TerminalSavedScroll | null;
  saveScroll?(id: string, scroll: TerminalSavedScroll): void;

  resolveFileLink?(rawPath: string): Promise<string | null>;
  openFileLink?(
    path: string,
    location: { readonly line?: number; readonly column?: number } | undefined,
    focus: ActivationFocusDecision,
  ): void;
  openExternalUrl?(url: string): void;
}
