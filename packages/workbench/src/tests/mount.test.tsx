import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupMounted, mountBare, unmountMounted } from "./mount";

const unmountedProbes: string[] = [];

function Probe({ name }: { readonly name: string }) {
  useEffect(() => () => void unmountedProbes.push(name), [name]);
  return <span data-probe={name} />;
}

function probesInDocument(): string[] {
  return Array.from(
    document.querySelectorAll("[data-probe]"),
    (node) => node.getAttribute("data-probe") ?? "",
  );
}

beforeEach(() => {
  unmountedProbes.length = 0;
});

afterEach(() => {
  cleanupMounted();
});

describe("mount helper isolation", () => {
  it("unmounts the first root and removes its host when a test mounts twice", () => {
    const first = mountBare(<Probe name="first" />);
    const second = mountBare(<Probe name="second" />);

    expect(unmountedProbes).toEqual(["first"]);
    expect(first.isConnected).toBe(false);
    expect(second.isConnected).toBe(true);
    expect(probesInDocument()).toEqual(["second"]);
  });

  it("leaves an empty document after the afterEach teardown of a double mount", () => {
    mountBare(<Probe name="first" />);
    mountBare(<Probe name="second" />);

    cleanupMounted();

    expect(unmountedProbes).toEqual(["first", "second"]);
    expect(probesInDocument()).toEqual([]);
    expect(document.body.childElementCount).toBe(0);
  });

  it("removes the emptied host when a test unmounts explicitly and mounts again", () => {
    const first = mountBare(<Probe name="before-remount" />);
    unmountMounted();
    expect(unmountedProbes).toEqual(["before-remount"]);
    expect(first.isConnected).toBe(true);

    mountBare(<Probe name="after-remount" />);
    expect(first.isConnected).toBe(false);
    expect(document.body.childElementCount).toBe(1);
    expect(probesInDocument()).toEqual(["after-remount"]);
  });
});
