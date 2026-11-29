import type { PreviewFrameController, PreviewFrameEvent, PreviewLocation } from "../core/index";

export const DEFAULT_PREVIEW_BRIDGE_CHANNEL = "wb:preview:v1";

const BRIDGE_HANDSHAKE_TIMEOUT_MS = 1500;
const NO_HISTORY = { canGoBack: false, canGoForward: false };

/** Normalizes a user-entered preview path so it always starts with `/` and preserves query/hash. */
export function normalizePreviewPath(
  raw: string,
  locate?: (href: string) => PreviewLocation | undefined,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  if (/^https?:\/\//i.test(trimmed)) {
    const located = locate?.(trimmed);
    if (located) return normalizePreviewPath(located.path);
    try {
      const parsed = new URL(trimmed);
      return `${parsed.pathname || "/"}${parsed.search}${parsed.hash}`;
    } catch {
      return "/";
    }
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export interface BridgelessPreviewControllerOptions {
  readonly frame: HTMLIFrameElement;
  readonly port: number;
  readonly frameUrl: (port: number, path: string) => string;
  readonly initialPath?: string;
  readonly onEvent: (event: PreviewFrameEvent) => void;
}

export interface PreviewBridgeControllerOptions extends BridgelessPreviewControllerOptions {
  /** Exact expected origin for incoming postMessages. Use `"null"` for opaque documents. */
  readonly expectedOrigin: string;
  readonly channel?: string;
}

interface BridgeIncomingMessage {
  readonly channel?: unknown;
  readonly type?: unknown;
  readonly token?: unknown;
  readonly path?: unknown;
  readonly title?: unknown;
  readonly navigationId?: unknown;
  readonly canGoBack?: unknown;
  readonly canGoForward?: unknown;
  readonly level?: unknown;
  readonly text?: unknown;
  readonly message?: unknown;
}

type BridgeState =
  | { readonly kind: "unavailable" }
  | { readonly kind: "waiting"; readonly token: string; readonly timeout: number }
  | { readonly kind: "connected"; readonly token: string };

type PendingNavigation =
  | { readonly kind: "address"; readonly id: number; readonly path: string }
  | { readonly kind: "history"; readonly id: number };

let handshakeSequence = 0;

function createHandshakeToken(port: number): string {
  handshakeSequence += 1;
  const nonce =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `wb-hello-${port}-${handshakeSequence}-${nonce}`;
}

function isConsoleLevel(value: unknown): value is "log" | "warn" | "error" {
  return value === "log" || value === "warn" || value === "error";
}

function readFrameTitle(frame: HTMLIFrameElement): string | undefined {
  const sandbox = frame.getAttribute("sandbox");
  if (sandbox !== null && !frame.sandbox.contains("allow-same-origin")) return undefined;
  try {
    return frame.contentDocument?.title;
  } catch {
    return undefined;
  }
}

function createFrameController(
  { frame, port, frameUrl, initialPath = "/", onEvent }: BridgelessPreviewControllerOptions,
  bridge?: { readonly expectedOrigin: string; readonly channel: string },
): PreviewFrameController {
  const targetOrigin = bridge?.expectedOrigin === "null" ? "*" : bridge?.expectedOrigin;
  let disposed = false;
  let generation = 0;
  let bridgeState: BridgeState = { kind: "unavailable" };
  let path = normalizePreviewPath(initialPath);
  let toolbarHistory = [path];
  let navigationSequence = 0;
  let pendingNavigation: PendingNavigation | undefined;
  let cursor = 0;

  function clearBridge(): void {
    if (bridgeState.kind === "waiting") window.clearTimeout(bridgeState.timeout);
    bridgeState = { kind: "unavailable" };
  }

  function publish(status: "pending" | "bridgeless" | "bridged", capabilities = NO_HISTORY): void {
    onEvent({
      type: "snapshot",
      snapshot: { location: { port, path }, documentGeneration: generation, status, ...capabilities },
    });
  }

  function toolbarCapabilities() {
    return { canGoBack: cursor > 0, canGoForward: cursor < toolbarHistory.length - 1 };
  }

  function publishBridgeless(): void {
    publish("bridgeless", toolbarCapabilities());
    const title = readFrameTitle(frame);
    if (title) onEvent({ type: "title", title });
  }

  function loadToolbarVisit(): void {
    clearBridge();
    path = toolbarHistory[cursor] ?? path;
    publish("pending", toolbarCapabilities());
    frame.src = frameUrl(port, path);
  }

  function post(token: string, payload: Record<string, unknown>): void {
    if (!targetOrigin) return;
    frame.contentWindow?.postMessage({ channel: bridge?.channel, token, ...payload }, targetOrigin);
  }

  function resetToolbarPath(next: string): void {
    path = next;
    toolbarHistory = [next];
    cursor = 0;
  }

  function publishBridgeLocation(data: BridgeIncomingMessage): void {
    resetToolbarPath(typeof data.path === "string" ? normalizePreviewPath(data.path) : path);
    publish("bridged", { canGoBack: data.canGoBack === true, canGoForward: data.canGoForward === true });
    if (typeof data.title === "string") onEvent({ type: "title", title: data.title });
  }

  function handleMessage(event: MessageEvent): void {
    if (disposed || bridgeState.kind === "unavailable" || !bridge) return;
    if (event.source !== frame.contentWindow || event.origin !== bridge.expectedOrigin) return;
    const data: BridgeIncomingMessage | null = event.data;
    if (
      !data ||
      typeof data !== "object" ||
      data.channel !== bridge.channel ||
      data.token !== bridgeState.token
    ) {
      return;
    }
    if (data.type === "hello-ack" && bridgeState.kind === "waiting") {
      window.clearTimeout(bridgeState.timeout);
      bridgeState = { kind: "connected", token: bridgeState.token };
      publishBridgeLocation(data);
      return;
    }
    if (bridgeState.kind !== "connected") return;
    if (data.type === "navigate" && typeof data.path === "string") {
      if (data.navigationId !== pendingNavigation?.id) return;
      pendingNavigation = undefined;
      publishBridgeLocation(data);
      return;
    }
    if (data.type === "title" && typeof data.title === "string") {
      onEvent({ type: "title", title: data.title });
      return;
    }
    if (data.type === "console" && isConsoleLevel(data.level) && typeof data.text === "string") {
      onEvent({ type: "console", level: data.level, text: data.text });
      return;
    }
    if (data.type === "error" && typeof data.message === "string") {
      onEvent({ type: "error", message: data.message });
    }
  }

  function step(delta: -1 | 1): void {
    if (disposed || pendingNavigation?.kind === "address") return;
    if (bridgeState.kind === "connected") {
      const id = ++navigationSequence;
      pendingNavigation = { kind: "history", id };
      post(bridgeState.token, { type: delta < 0 ? "back" : "forward", navigationId: id });
      return;
    }
    const next = cursor + delta;
    if (next < 0 || next >= toolbarHistory.length) return;
    cursor = next;
    loadToolbarVisit();
  }

  if (bridge) window.addEventListener("message", handleMessage);

  return {
    onFrameLoad() {
      if (disposed) return;
      generation += 1;
      clearBridge();
      if (pendingNavigation?.kind === "address") resetToolbarPath(pendingNavigation.path);
      pendingNavigation = undefined;
      if (!bridge) {
        publishBridgeless();
        return;
      }
      const token = createHandshakeToken(port);
      const timeout = window.setTimeout(() => {
        clearBridge();
        publishBridgeless();
      }, BRIDGE_HANDSHAKE_TIMEOUT_MS);
      bridgeState = { kind: "waiting", token, timeout };
      publish("pending", toolbarCapabilities());
      post(token, { type: "hello", port });
    },
    navigate(rawPath) {
      if (disposed) return;
      const next = normalizePreviewPath(rawPath);
      if (bridgeState.kind === "connected") {
        const id = ++navigationSequence;
        pendingNavigation = { kind: "address", id, path: next };
        publish("pending");
        post(bridgeState.token, { type: "navigate", path: next, navigationId: id });
        return;
      }
      if (toolbarHistory[cursor] !== next) {
        toolbarHistory.splice(cursor + 1, toolbarHistory.length, next);
        cursor += 1;
      }
      loadToolbarVisit();
    },
    reload() {
      if (disposed) return;
      if (pendingNavigation?.kind === "address") {
        resetToolbarPath(pendingNavigation.path);
        pendingNavigation = undefined;
        loadToolbarVisit();
        return;
      }
      if (bridgeState.kind === "connected") {
        post(bridgeState.token, { type: "reload" });
        return;
      }
      loadToolbarVisit();
    },
    back: () => step(-1),
    forward: () => step(1),
    dispose() {
      if (disposed) return;
      disposed = true;
      clearBridge();
      if (bridge) window.removeEventListener("message", handleMessage);
    },
  };
}

/** Tracks toolbar visits for a frame whose document cannot report its own history. */
export function createBridgelessPreviewController(
  options: BridgelessPreviewControllerOptions,
): PreviewFrameController {
  return createFrameController(options);
}

/**
 * Discovers the bridge on every document load. The document reports its path and available history
 * actions in hello-ack and navigate messages. A navigate report in response to a toolbar
 * navigate, back, or forward command echoes its navigationId, including when the path stays
 * the same. In-document navigation reports omit the ID. A document that does not acknowledge hello uses toolbar history until the next load.
 */
export function createPreviewBridgeController({
  expectedOrigin,
  channel = DEFAULT_PREVIEW_BRIDGE_CHANNEL,
  ...options
}: PreviewBridgeControllerOptions): PreviewFrameController {
  if (!expectedOrigin || expectedOrigin === "*") {
    throw new Error("createPreviewBridgeController requires an explicit expectedOrigin (never '*')");
  }
  return createFrameController(options, { expectedOrigin, channel });
}
