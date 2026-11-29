import { useLayoutEffect } from "react";
import type { EditorDocumentAdapter, EditorGroupsSnapshot, Subscribable } from "../../core/index";
import { trackOpenDocumentDrafts } from "../utils/draft-store";
import { listGroupNodes } from "./model";

export function useOpenDocumentDrafts(
  adapter: EditorDocumentAdapter,
  groups: Subscribable<EditorGroupsSnapshot>,
): void {
  useLayoutEffect(() => {
    const updateDrafts = trackOpenDocumentDrafts(adapter);
    const sync = () => {
      const leaves = listGroupNodes(groups.getSnapshot().root);
      updateDrafts(new Set(leaves.flatMap((group) => group.tabs.map((tab) => tab.documentId))));
    };
    const stop = groups.subscribe(sync);
    sync();
    return () => {
      stop();
      updateDrafts(new Set());
    };
  }, [adapter, groups]);
}
