import { useState } from "react";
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

function DeleteTree() {
  const [fixture] = useState(() => {
    let failed = false;
    return createIndexedFixture("tree-audit-delete", ["alpha.txt", "beta.txt", "gamma.txt"], {
      beforeRemove(path, recreate) {
        if (path !== "beta.txt" || failed) return;
        failed = true;
        recreate("alpha.txt");
        throw new Error("Beta is busy");
      },
    });
  });
  return <FileTreeView label="Delete workspace" adapter={fixture.adapter} />;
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
  if (scenario === "delete") return <DeleteTree />;
  return <ScaleTree />;
}
