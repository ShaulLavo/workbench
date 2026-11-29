import type { Subscribable } from "../subscribable.js";

export interface PreviewServerInfo {
  readonly port: number;
  readonly label?: string;
  readonly url?: string;
}

export interface PreviewLocation {
  readonly port: number;
  readonly path: string;
}

export interface PreviewFrameSnapshot {
  readonly location: PreviewLocation;
  /** Advances on each iframe load, including loads that cannot establish a bridge. */
  readonly documentGeneration: number;
  /** `bridgeless` means the bridge is unavailable and only toolbar visits can be tracked. */
  readonly status: "pending" | "bridged" | "bridgeless";
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export type PreviewFrameEvent =
  | { readonly type: "snapshot"; readonly snapshot: PreviewFrameSnapshot }
  | { readonly type: "title"; readonly title: string }
  | { readonly type: "console"; readonly level: "log" | "warn" | "error"; readonly text: string }
  | { readonly type: "error"; readonly message: string };

export interface PreviewFrameController {
  /** Called on every iframe load event so bridged transports run their per-document hello handshake. */
  onFrameLoad(): void;
  /** Steers via the frame bridge when supported, or falls back to `frame.src` when bridge-less. */
  navigate(path: string): void;
  reload(): void;
  back(): void;
  forward(): void;
  dispose(): void;
}

export interface PreviewAdapter {
  readonly kind: "none" | "mounted" | "isolated" | "remote";
  readonly servers: Subscribable<readonly PreviewServerInfo[]>;
  whenReady(): Promise<void>;
  frameUrl(port: number, path: string): string;
  tabUrl(port: number, path: string): string;
  locate(href: string): PreviewLocation | undefined;
  /**
   * Binds an iframe to a server port. Implementations validate `event.source === frame.contentWindow`
   * and expected origin before forwarding events, encapsulate any postMessage handshake, and
   * publish a snapshot after loads and whenever the current location or navigation capabilities change.
   */
  attachFrame(
    frame: HTMLIFrameElement,
    port: number,
    onEvent: (event: PreviewFrameEvent) => void,
    options?: { readonly initialPath?: string },
  ): PreviewFrameController;
  onReloadNeeded?(listener: () => void): () => void;
}
