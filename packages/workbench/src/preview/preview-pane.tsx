import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type Ref,
} from "react";
import type {
  PreviewAdapter,
  PreviewFrameController,
  PreviewFrameEvent,
  PreviewFrameSnapshot,
  PreviewServerInfo,
} from "../core/index";
import { useSubscribable } from "../core/react/index";
import { cx } from "../ui/index";
import { normalizePreviewPath } from "./controllers";

export type PreviewViewportPreset = "responsive" | "tablet" | "mobile";

/**
 * Default iframe sandbox omitting `allow-same-origin` so same-origin mounted previews stay
 * isolated in an opaque origin and cannot read or modify the workbench DOM.
 */
export const DEFAULT_PREVIEW_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

const ERROR_HISTORY_LIMIT = 50;

interface PreviewSession {
  readonly adapter: PreviewAdapter;
  readonly port: number | undefined;
  readonly id: number;
  readonly initialPath: string;
  readonly hadPort: boolean;
}

interface FrameState {
  readonly session: PreviewSession;
  readonly snapshot?: PreviewFrameSnapshot;
  readonly title: string;
  readonly error: string | null;
  readonly errors: readonly string[];
}

function updateFrameState(
  session: PreviewSession,
  previous: FrameState | null,
  event: Exclude<PreviewFrameEvent, { type: "console" }>,
): FrameState {
  const current = previous?.session === session ? previous : { session, title: "", error: null, errors: [] };
  if (event.type === "title") return { ...current, title: event.title };
  if (event.type === "error") {
    return {
      ...current,
      error: event.message,
      errors: current.errors.concat([event.message]).slice(-ERROR_HISTORY_LIMIT),
    };
  }
  const snapshot = event.snapshot;
  const generation = current.snapshot?.documentGeneration;
  if (generation !== undefined && snapshot.documentGeneration < generation) return current;
  if (generation !== snapshot.documentGeneration) {
    return { session, snapshot, title: "", error: null, errors: [] };
  }
  const error = current.snapshot?.location.path === snapshot.location.path ? current.error : null;
  return { ...current, snapshot, error };
}

export interface PreviewOpenInTabOptions {
  readonly label?: string;
  readonly onOpen?: (url: string) => void;
}

export interface PreviewPaneProps {
  readonly adapter: PreviewAdapter;
  readonly initialPath?: string;
  readonly viewportPreset?: PreviewViewportPreset;
  readonly onViewportPresetChange?: (preset: PreviewViewportPreset) => void;
  /** Disables iframe pointer events with an overlay shield while a parent splitter is dragging. */
  readonly dragging?: boolean;
  /** Pass `null` to omit the `sandbox` attribute (e.g. for cross-origin-isolated service-worker/subdomain previews). */
  readonly sandbox?: string | null;
  readonly allow?: string;
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
  readonly renderEmpty?: (state: {
    readonly booting: boolean;
    readonly bootError: string | null;
  }) => ReactNode;
  readonly banner?: ReactNode;
  /** Rendered pinned outside the scrollable toolbar region, immediately before Open in Tab. */
  readonly toolbarActions?: ReactNode;
  readonly toolbarScrollRef?: Ref<HTMLDivElement>;
  /** When `"toggle"`, accumulates frame errors into a collapsible toolbar counter + list. */
  readonly errorDisplay?: "banner" | "toggle";
  /** Always render a `<select>` port picker whenever at least one server is running. */
  readonly alwaysShowPortSelect?: boolean;
  readonly hideViewportsWhenEmpty?: boolean;
  readonly formatPortLabel?: (server: PreviewServerInfo) => string;
  readonly urlLabel?: string;
  readonly viewportLabels?: {
    readonly responsive?: string;
    readonly tablet?: string;
    readonly mobile?: string;
  };
  readonly renderViewportIcon?: (preset: PreviewViewportPreset) => ReactNode;
  /** Configures the Open in Tab control (default `true`). Pass `false` to hide it. */
  readonly openInTab?: boolean | PreviewOpenInTabOptions;
  readonly onActivePortChange?: (port: number | undefined) => void;
  readonly onConsole?: (entry: { readonly level: "log" | "warn" | "error"; readonly text: string }) => void;
  readonly onFrameError?: (message: string) => void;
  readonly className?: string;
}

const VIEWPORT_OPTIONS: readonly {
  readonly id: PreviewViewportPreset;
  readonly label: string;
}[] = [
  { id: "responsive", label: "Full" },
  { id: "tablet", label: "768" },
  { id: "mobile", label: "390" },
];

function safeExternalHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimmed;
  } catch {
    return undefined;
  }
  return undefined;
}

function disposeFrameController(
  controller: PreviewFrameController | undefined,
  stopReload: (() => void) | undefined,
): void {
  try {
    stopReload?.();
  } finally {
    controller?.dispose();
  }
}

/**
 * Backend-agnostic live preview pane over `PreviewAdapter` + `PreviewFrameController`.
 * Supports per-document `hello` handshakes and remote previews without a bridge,
 * with port switching, URL bar navigation, back/forward/reload,
 * open-in-tab, responsive viewport presets, and an iframe pointer-events drag shield.
 */
export function PreviewPane({
  adapter,
  initialPath = "/",
  viewportPreset: controlledViewport,
  onViewportPresetChange,
  dragging = false,
  sandbox = DEFAULT_PREVIEW_SANDBOX,
  allow,
  emptyTitle = "No preview server running",
  emptyDescription = "Start a dev server in the terminal to preview your app here.",
  renderEmpty,
  banner,
  toolbarActions,
  toolbarScrollRef,
  errorDisplay = "banner",
  alwaysShowPortSelect = false,
  hideViewportsWhenEmpty = false,
  formatPortLabel,
  urlLabel = "Preview URL path",
  viewportLabels,
  renderViewportIcon,
  openInTab = true,
  onActivePortChange,
  onConsole,
  onFrameError,
  className,
}: PreviewPaneProps) {
  const servers = useSubscribable(adapter.servers);
  const [bootState, setBootState] = useState<{
    readonly adapter: PreviewAdapter;
    readonly ready: boolean;
    readonly error: string | null;
  }>(() => ({
    adapter,
    ready: adapter.kind === "none" || servers.length > 0,
    error: null,
  }));
  const [selection, setSelection] = useState<{
    readonly adapter: PreviewAdapter;
    readonly port: number;
    readonly initialPath?: string;
  }>();
  const requested = selection?.adapter === adapter ? selection : undefined;
  const activeServer = servers.find((srv) => srv.port === requested?.port) ?? servers[0];
  const activePort = activeServer?.port;
  const normalizedInitial = normalizePreviewPath(initialPath);
  const [session, setSession] = useState<PreviewSession>(() => ({
    adapter,
    port: activePort,
    id: 0,
    initialPath: normalizedInitial,
    hadPort: activePort !== undefined,
  }));
  const [frameState, setFrameState] = useState<FrameState | null>(null);
  const [attachFailure, setAttachFailure] = useState<{ session: PreviewSession; message: string } | null>(
    null,
  );
  const [draft, setDraft] = useState<{ session: PreviewSession; text: string } | null>(null);
  const [openErrors, setOpenErrors] = useState<{
    session: PreviewSession;
    documentGeneration: number | undefined;
  } | null>(null);
  const [internalViewport, setInternalViewport] = useState<PreviewViewportPreset>("responsive");

  if (session.adapter !== adapter || session.port !== activePort) {
    const firstPort = session.adapter !== adapter || !session.hadPort;
    const selectedPath = requested?.port === activePort ? requested?.initialPath : undefined;
    setSession({
      adapter,
      port: activePort,
      id: session.id + 1,
      initialPath: selectedPath ?? (firstPort ? normalizedInitial : "/"),
      hadPort: activePort !== undefined || (session.adapter === adapter && session.hadPort),
    });
    if (selection && (!requested || requested.port !== activePort)) {
      setSelection(undefined);
    } else if (requested?.initialPath !== undefined) {
      setSelection({ adapter, port: requested.port });
    }
  }

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const controllerRef = useRef<PreviewFrameController | null>(null);

  const emitConsole = useEffectEvent(
    (entry: { readonly level: "log" | "warn" | "error"; readonly text: string }) => {
      onConsole?.(entry);
    },
  );
  const emitFrameError = useEffectEvent((message: string) => {
    onFrameError?.(message);
  });
  const emitActivePort = useEffectEvent((port: number | undefined) => {
    onActivePortChange?.(port);
  });

  const viewportPreset = controlledViewport ?? internalViewport;
  const adapterReady =
    bootState.adapter === adapter ? bootState.ready : adapter.kind === "none" || servers.length > 0;
  const bootError = bootState.adapter === adapter ? bootState.error : null;
  const attachmentError = attachFailure?.session === session ? attachFailure.message : null;
  const currentFrame = frameState?.session === session ? frameState : null;
  const snapshot = currentFrame?.snapshot;
  const committedPath = snapshot?.location.path ?? session.initialPath;
  const pathDraft = draft?.session === session ? draft.text : committedPath;
  const frameTitle = currentFrame?.title ?? "";
  const frameError = currentFrame?.error;
  const frameErrors = currentFrame?.errors ?? [];
  const showErrors =
    openErrors?.session === session && openErrors.documentGeneration === snapshot?.documentGeneration;
  const bridgeStatus = bootError || attachmentError ? "error" : (snapshot?.status ?? "pending");

  useEffect(() => {
    emitActivePort(activePort);
  }, [activePort]);

  useEffect(() => {
    let cancelled = false;
    void adapter
      .whenReady()
      .then(() => {
        if (!cancelled) setBootState({ adapter, ready: true, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const message = cause instanceof Error ? cause.message : "Preview runtime failed to start";
        setBootState({ adapter, ready: false, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [adapter]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const { adapter, port, initialPath } = session;
    if (!frame || !adapterReady || bootError || port === undefined) return;

    let retired = false;
    let controller: PreviewFrameController | undefined;
    let stopReload: (() => void) | undefined;
    let currentFrame: FrameState | null = null;

    function dispose(): void {
      retired = true;
      controllerRef.current = null;
      disposeFrameController(controller, stopReload);
    }

    function handleEvent(event: PreviewFrameEvent): void {
      if (retired) return;
      if (event.type === "console") {
        emitConsole({ level: event.level, text: event.text });
        return;
      }
      if (event.type === "snapshot" && event.snapshot.location.port !== port) return;
      currentFrame = updateFrameState(session, currentFrame, event);
      setFrameState(currentFrame);
      if (event.type === "error") emitFrameError(event.message);
    }

    try {
      controller = adapter.attachFrame(frame, port, handleEvent, { initialPath });
      controllerRef.current = controller;
      stopReload = adapter.onReloadNeeded?.(() => {
        if (!retired) controller?.reload();
      });
      frame.src = adapter.frameUrl(port, initialPath);
    } catch (cause) {
      dispose();
      const message = cause instanceof Error ? cause.message : "Unable to attach preview";
      let ignoreFailure = false;
      queueMicrotask(() => {
        if (ignoreFailure) return;
        setAttachFailure({ session, message });
        emitFrameError(message);
      });
      return () => {
        ignoreFailure = true;
      };
    }

    return dispose;
  }, [session, adapterReady, bootError]);

  function setViewport(next: PreviewViewportPreset): void {
    if (onViewportPresetChange) onViewportPresetChange(next);
    else setInternalViewport(next);
  }

  function handleNavigateSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (activePort === undefined) return;
    const address = pathDraft.trim();
    const located = /^https?:\/\//i.test(address) ? adapter.locate(address) : undefined;
    if (located && located.port !== activePort) {
      if (!servers.some((server) => server.port === located.port)) return;
      setSelection({ adapter, port: located.port, initialPath: normalizePreviewPath(located.path) });
    } else {
      controllerRef.current?.navigate(normalizePreviewPath(located?.path ?? address));
    }
    setDraft(null);
  }

  const openInTabEnabled = openInTab !== false;
  const openInTabLabel =
    (typeof openInTab === "object" ? openInTab.label : undefined) ?? "Open preview in new tab";
  const onOpenInTab = typeof openInTab === "object" ? openInTab.onOpen : undefined;

  const openTabHref =
    openInTabEnabled && activePort !== undefined && adapterReady
      ? safeExternalHref(adapter.tabUrl(activePort, committedPath))
      : undefined;

  const portOptionText = (srv: PreviewServerInfo): string => {
    if (formatPortLabel) return formatPortLabel(srv);
    return srv.label ? `${srv.label} (:${srv.port})` : `:${srv.port}`;
  };

  const showPortSelect = alwaysShowPortSelect ? servers.length > 0 : servers.length > 1;
  const showViewports = !hideViewportsWhenEmpty || activePort !== undefined;

  let portControl: ReactNode = null;
  if (showPortSelect) {
    portControl = (
      <select
        aria-label="Preview server port"
        className="wb-preview-port-select"
        data-testid="wb-preview-port-select"
        value={activePort ?? ""}
        onChange={(event) => {
          const nextPort = Number(event.target.value);
          if (!Number.isFinite(nextPort)) return;
          setSelection({ adapter, port: nextPort, initialPath: "/" });
        }}
      >
        {servers.map((srv) => (
          <option key={srv.port} value={srv.port}>
            {portOptionText(srv)}
          </option>
        ))}
      </select>
    );
  } else if (activeServer) {
    portControl = (
      <span className="wb-preview-port-badge" data-testid="wb-preview-port-badge">
        {activeServer.label ? `${activeServer.label} :${activeServer.port}` : `:${activeServer.port}`}
      </span>
    );
  }

  let openInTabControl: ReactNode = null;
  if (openInTabEnabled && onOpenInTab) {
    openInTabControl = (
      <button
        type="button"
        className="wb-preview-btn wb-preview-external"
        aria-label={openInTabLabel}
        title={openInTabLabel}
        data-testid="wb-preview-open-tab"
        disabled={!openTabHref}
        onClick={() => {
          if (openTabHref) onOpenInTab(openTabHref);
        }}
      >
        ↗
      </button>
    );
  } else if (openInTabEnabled && openTabHref) {
    openInTabControl = (
      <a
        href={openTabHref}
        target="_blank"
        rel="noopener noreferrer"
        className="wb-preview-btn wb-preview-external"
        aria-label={openInTabLabel}
        title={openInTabLabel}
        data-testid="wb-preview-open-tab"
      >
        ↗
      </a>
    );
  }

  let stageContent: ReactNode;
  if (bootError || attachmentError) {
    stageContent = renderEmpty ? (
      renderEmpty({ booting: false, bootError: bootError ?? attachmentError })
    ) : (
      <div className="wb-preview-state" role="alert" data-testid="wb-preview-boot-error">
        <strong>Preview failed to start</strong>
        <p>{bootError ?? attachmentError}</p>
      </div>
    );
  } else if (!adapterReady) {
    stageContent = renderEmpty ? (
      renderEmpty({ booting: true, bootError: null })
    ) : (
      <div className="wb-preview-state" role="status" data-testid="wb-preview-booting">
        <span>Starting preview…</span>
      </div>
    );
  } else if (activePort === undefined) {
    stageContent = renderEmpty ? (
      renderEmpty({ booting: false, bootError: null })
    ) : (
      <div className="wb-preview-state" data-testid="wb-preview-empty">
        <strong>{emptyTitle}</strong>
        <p>{emptyDescription}</p>
      </div>
    );
  } else {
    stageContent = (
      <div className="wb-preview-frame-wrap" data-viewport-preset={viewportPreset}>
        <iframe
          key={session.id}
          ref={frameRef}
          title={frameTitle || `Preview :${activePort}`}
          className="wb-preview-iframe"
          data-testid="wb-preview-iframe"
          sandbox={sandbox ?? undefined}
          allow={allow}
          onLoad={(event) => {
            if (event.currentTarget === frameRef.current) controllerRef.current?.onFrameLoad();
          }}
        />
        {dragging ? (
          <div className="wb-preview-drag-shield" data-testid="wb-preview-drag-shield" aria-hidden="true" />
        ) : null}
      </div>
    );
  }

  return (
    <section
      data-wb-preview=""
      data-preview-kind={adapter.kind}
      data-bridge-state={bridgeStatus}
      data-viewport-preset={viewportPreset}
      aria-label={frameTitle ? `Preview: ${frameTitle}` : "Preview"}
      className={cx("wb-preview-pane", className)}
    >
      <div className="wb-preview-toolbar">
        <div ref={toolbarScrollRef} className="wb-preview-toolbar-scroll" data-fade="">
          <div className="wb-preview-nav-group">
            <button
              type="button"
              className="wb-preview-btn"
              aria-label="Back"
              title="Back"
              data-testid="wb-preview-back"
              disabled={!snapshot?.canGoBack}
              onClick={() => controllerRef.current?.back()}
            >
              ←
            </button>
            <button
              type="button"
              className="wb-preview-btn"
              aria-label="Forward"
              title="Forward"
              data-testid="wb-preview-forward"
              disabled={!snapshot?.canGoForward}
              onClick={() => controllerRef.current?.forward()}
            >
              →
            </button>
            <button
              type="button"
              className="wb-preview-btn"
              aria-label="Reload preview"
              title="Reload preview"
              data-testid="wb-preview-reload"
              disabled={activePort === undefined || !adapterReady || Boolean(attachmentError)}
              onClick={() => controllerRef.current?.reload()}
            >
              ↻
            </button>
          </div>

          {portControl}

          <form className="wb-preview-url-form" onSubmit={handleNavigateSubmit}>
            <input
              type="text"
              aria-label={urlLabel}
              className="wb-preview-url-input"
              data-testid="wb-preview-url-input"
              spellCheck={false}
              autoComplete="off"
              value={activePort === undefined ? "" : pathDraft}
              disabled={activePort === undefined || !adapterReady || Boolean(attachmentError)}
              onBlur={() => setDraft(null)}
              onChange={(event) => setDraft({ session, text: event.target.value })}
            />
          </form>

          {showViewports ? (
            <div className="wb-preview-viewport-group" role="group" aria-label="Viewport size">
              {VIEWPORT_OPTIONS.map((opt) => {
                const ariaLabel = viewportLabels?.[opt.id];
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className="wb-preview-btn"
                    aria-label={ariaLabel}
                    aria-pressed={viewportPreset === opt.id}
                    data-active={viewportPreset === opt.id ? "true" : undefined}
                    data-testid={`wb-preview-viewport-${opt.id}`}
                    onClick={() => setViewport(opt.id)}
                  >
                    {renderViewportIcon ? renderViewportIcon(opt.id) : opt.label}
                  </button>
                );
              })}
            </div>
          ) : null}

          {errorDisplay === "toggle" && frameErrors.length > 0 ? (
            <button
              type="button"
              className="wb-preview-btn wb-preview-errors-toggle"
              data-testid="wb-preview-errors"
              aria-expanded={showErrors}
              aria-label={`Preview errors (${frameErrors.length})`}
              onClick={() =>
                setOpenErrors(
                  showErrors ? null : { session, documentGeneration: snapshot?.documentGeneration },
                )
              }
            >
              <span>{frameErrors.length}</span>
            </button>
          ) : null}
        </div>

        <div className="wb-preview-toolbar-trailing">
          {toolbarActions}
          {openInTabControl}
        </div>
      </div>

      {banner}

      {errorDisplay === "toggle" && showErrors && frameErrors.length > 0 ? (
        <ul className="wb-preview-error-list" data-testid="wb-preview-error-list">
          {frameErrors.map((message, index) => (
            <li key={index}>{message}</li>
          ))}
        </ul>
      ) : null}

      {errorDisplay === "banner" && frameError ? (
        <div className="wb-preview-banner-error" role="alert" data-testid="wb-preview-error">
          {frameError}
        </div>
      ) : null}

      <div className="wb-preview-stage" data-viewport-preset={viewportPreset}>
        {stageContent}
      </div>
    </section>
  );
}
