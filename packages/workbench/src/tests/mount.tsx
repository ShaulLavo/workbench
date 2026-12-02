import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WorkbenchPortalProvider } from "../ui/index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

/**
 * Renders `element` as-is into a fresh root on a new host appended to `document.body`. Tears down the previous
 * mount first, so a test that mounts twice never leaves the first root or its host behind.
 */
export function mountBare(element: ReactElement): HTMLDivElement {
  cleanupMounted();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  activeHost = host;
  activeRoot = root;
  act(() => {
    root.render(element);
  });
  return host;
}

/** Like `mountBare`, inside the `WorkbenchPortalProvider` every workbench component expects. */
export function mount(element: ReactElement): HTMLDivElement {
  return mountBare(<WorkbenchPortalProvider>{element}</WorkbenchPortalProvider>);
}

/** Re-renders the mounted root inside `WorkbenchPortalProvider`. Call it inside `act()`. */
export function rerender(element: ReactElement): void {
  rerenderBare(<WorkbenchPortalProvider>{element}</WorkbenchPortalProvider>);
}

/** Re-renders the mounted root with `element` as-is (`null` empties it). Call it inside `act()`. */
export function rerenderBare(element: ReactNode): void {
  activeRoot?.render(element);
}

/** Unmounts the mounted root mid-test and keeps its host until `cleanupMounted`. Call it inside `act()`. */
export function unmountMounted(): void {
  activeRoot?.unmount();
  activeRoot = null;
}

/** Unmounts the mounted root and removes its host; suites call it from `afterEach`. Safe to call when nothing is mounted. */
export function cleanupMounted(): void {
  act(() => {
    unmountMounted();
  });
  activeHost?.remove();
  activeHost = null;
}
