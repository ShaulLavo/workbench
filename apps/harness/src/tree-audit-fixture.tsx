import { useEffect, useState } from "react";
import {
  createSubscribable,
  type DirectoryLoadState,
  type FileSystemAdapter,
  type LazyInvalidationEvent,
} from "@shaulavo/workbench/core";
import { FileTreeModel, FileTreeView } from "@shaulavo/workbench/tree";
import { createIndexedFixture } from "./tree-fixture";

const WORKSPACE_PATHS = ["dest/", "shared.txt"];

function WorkspaceTrees() {
  const [workspace] = useState(() => ({
    first: createIndexedFixture("tree-audit-first", WORKSPACE_PATHS.concat(["first.txt"])),
    second: createIndexedFixture("tree-audit-second", WORKSPACE_PATHS.concat(["second.txt"]), {
      delayed: true,
    }),
    neighbor: createIndexedFixture("tree-audit-neighbor", WORKSPACE_PATHS),
    model: new FileTreeModel(),
  }));
  const [second, setSecond] = useState(false);

  return (
    <div
      style={{
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) minmax(0, 1fr)",
        flex: 1,
        minHeight: 0,
      }}
    >
      <div>
        <button type="button" className="harness-btn" onClick={() => setSecond(true)}>
          Switch workspace
        </button>
        <button type="button" className="harness-btn" onClick={workspace.second.publish}>
          Load workspace
        </button>
      </div>
      <FileTreeView
        label="Active workspace"
        model={workspace.model}
        adapter={second ? workspace.second.adapter : workspace.first.adapter}
      />
      <FileTreeView label="Neighbor workspace" adapter={workspace.neighbor.adapter} />
    </div>
  );
}

function DeleteTree({ replaceTarget }: { readonly replaceTarget: boolean }) {
  const [fixture] = useState(() => {
    let failed = false;
    return createIndexedFixture("tree-audit-delete", ["alpha.txt", "beta.txt", "gamma.txt"], {
      refreshDeleteSnapshot: true,
      beforeRemove(path, recreate) {
        if (replaceTarget && path === "alpha.txt" && !failed) {
          failed = true;
          recreate(path);
          return;
        }
        if (path !== "beta.txt" || failed) return;
        failed = true;
        recreate("alpha.txt");
        throw new Error("Beta is busy");
      },
    });
  });
  return <FileTreeView label="Delete workspace" adapter={fixture.adapter} />;
}

function createLazyDeleteFixture() {
  const path = "closed/needle.txt";
  const identifiers = new Map([[path, "needle-id"]]);
  const root = createSubscribable<DirectoryLoadState>({
    status: "loaded",
    entries: [{ kind: "directory", name: "closed" }],
  });
  const child = createSubscribable<DirectoryLoadState>({ status: "idle" });
  const invalidations = new Set<(event: LazyInvalidationEvent) => void>();
  const adapter: FileSystemAdapter = {
    workspaceId: "tree-audit-lazy-delete",
    writable: createSubscribable(true),
    listFiles: async () => ["closed/"].concat(Array.from(identifiers.keys())),
    readText: async (file) => (identifiers.has(file) ? "needle" : undefined),
    createFile: async () => {},
    createDirectory: async () => {},
    move: async () => ({ status: "completed" }),
    remove: async () => {},
    checkedDelete: {
      async getIdentities(paths) {
        return new Map(Array.from(identifiers).filter(([file]) => paths.includes(file)));
      },
      async remove(targets) {
        const target = targets[0];
        if (!target || identifiers.get(target.path) !== target.identity) {
          return { status: "failed", count: 0, error: new Error("Target changed") };
        }
        identifiers.delete(target.path);
        for (const listener of invalidations) {
          listener({
            directories: ["closed"],
            reset: false,
            operations: [{ kind: "remove", path: target.path }],
          });
        }
        return { status: "completed" };
      },
    },
    lazy: {
      getDirectoryState: (dir) => (dir === "" ? root : child),
      async loadDirectory() {
        child.set({
          status: "loaded",
          entries: identifiers.has(path) ? [{ kind: "file", name: "needle.txt" }] : [],
        });
      },
      subscribeInvalidation(listener) {
        invalidations.add(listener);
        return () => void invalidations.delete(listener);
      },
    },
  };
  return { adapter, child, model: new FileTreeModel() };
}

function LazyDeleteTree() {
  const [fixture] = useState(createLazyDeleteFixture);
  const [loadStatus, setLoadStatus] = useState("idle");
  useEffect(
    () => fixture.child.subscribe(() => setLoadStatus(fixture.child.getSnapshot().status)),
    [fixture],
  );
  return (
    <>
      <output data-testid="lazy-delete-directory-state">{loadStatus}</output>
      <FileTreeView label="Lazy delete workspace" model={fixture.model} adapter={fixture.adapter} />
    </>
  );
}

function BulkDeleteTree() {
  const [fixture] = useState(() => ({
    ...createIndexedFixture(
      "tree-audit-bulk",
      Array.from({ length: 500 }, (_, index) => `item-${index}.txt`),
    ),
    model: new FileTreeModel(),
  }));
  const [projections, setProjections] = useState(0);
  const [confirmedCount, setConfirmedCount] = useState(500);
  useEffect(() => {
    const { model } = fixture;
    let children = model.index.getChildren("");
    return model.subscribe(() => {
      const next = model.index.getChildren("");
      if (next === children) return;
      children = next;
      setProjections((count) => count + 1);
      setConfirmedCount(model.index.toConfirmedSnapshot().entries.length);
    });
  }, [fixture]);
  return (
    <>
      <output data-testid="bulk-projections">{projections}</output>
      <output data-testid="bulk-confirmed-entries">{confirmedCount}</output>
      <FileTreeView label="Bulk delete workspace" model={fixture.model} adapter={fixture.adapter} />
    </>
  );
}

function ScaleTree() {
  const [model] = useState(
    () =>
      new FileTreeModel({
        paths: ["dest/"].concat(
          Array.from({ length: 50_000 }, (_, index) => `file-${String(index).padStart(5, "0")}.txt`),
        ),
        initialExpanded: ["dest"],
      }),
  );
  return <FileTreeView label="Large workspace" model={model} showFilter={false} />;
}

export function TreeAuditFixture({ scenario }: { readonly scenario: string }) {
  if (scenario === "workspaces") return <WorkspaceTrees />;
  if (scenario === "delete" || scenario === "replacement") {
    return <DeleteTree replaceTarget={scenario === "replacement"} />;
  }
  if (scenario === "lazy-delete") return <LazyDeleteTree />;
  if (scenario === "bulk") return <BulkDeleteTree />;
  return <ScaleTree />;
}
