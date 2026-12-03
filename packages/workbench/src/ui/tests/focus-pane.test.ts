import { afterEach, expect, test } from "vitest";
import { focusPane } from "../focus-pane";

afterEach(() => {
  document.body.innerHTML = "";
});

function mount(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

test("focuses the active editor group's surface", () => {
  mount(`
    <div data-wb-pane="editor">
      <button>Tab</button>
      <div data-active-group="false"><div class="wb-editor-surface"><textarea id="left"></textarea></div></div>
      <div data-active-group="true"><div class="wb-editor-surface"><textarea id="right"></textarea></div></div>
    </div>`);
  expect(focusPane("editor")).toBe(true);
  expect(document.activeElement?.id).toBe("right");
});

test("focuses the split terminal the user focused, not the first one", () => {
  mount(`
    <section data-wb-pane="terminal">
      <div class="wb-terminal-view" data-position="hidden"><textarea id="hidden"></textarea></div>
      <div class="wb-terminal-view" data-position="left"><textarea id="left"></textarea></div>
      <div class="wb-terminal-view" data-position="right" data-split-focused="true"><textarea id="right"></textarea></div>
    </section>`);
  expect(focusPane("terminal")).toBe(true);
  expect(document.activeElement?.id).toBe("right");
});

test("a collapsed terminal focuses its selected tab, not the hidden stage", () => {
  mount(`
    <section data-wb-pane="terminal">
      <div class="wb-terminal-header">
        <button role="tab" aria-selected="false" id="other"></button>
        <button role="tab" aria-selected="true" id="selected"></button>
      </div>
      <div class="wb-terminal-stage" style="display: none">
        <div class="wb-terminal-view" data-position="single"><textarea id="stage"></textarea></div>
      </div>
    </section>`);
  expect(focusPane("terminal")).toBe(true);
  expect(document.activeElement?.id).toBe("selected");
});

test("focuses the roving tree row before other explorer controls", () => {
  mount(`
    <aside data-wb-pane="explorer">
      <input id="filter" />
      <div data-wb-tree-row="" tabindex="-1" id="first"></div>
      <div data-wb-tree-row="" tabindex="0" id="current"></div>
    </aside>`);
  expect(focusPane("explorer")).toBe(true);
  expect(document.activeElement?.id).toBe("current");
});

test("a hidden pane reports failure and leaves focus where it was", () => {
  const root = mount(`
    <button id="before"></button>
    <aside data-wb-pane="explorer" hidden><div data-wb-tree-row="" tabindex="0"></div></aside>`);
  root.querySelector<HTMLElement>("#before")!.focus();
  expect(focusPane("explorer")).toBe(false);
  expect(document.activeElement?.id).toBe("before");
});

test("skips candidates that refuse focus and fails when none accept it", () => {
  const root = mount(`
    <section data-wb-pane="preview">
      <button id="refuses"></button>
      <button id="accepts"></button>
    </section>`);
  const refuses = root.querySelector<HTMLElement>("#refuses")!;
  refuses.focus = () => undefined;
  expect(focusPane("preview")).toBe(true);
  expect(document.activeElement?.id).toBe("accepts");

  document.body.innerHTML = "";
  const lone = mount(`<section data-wb-pane="preview"><button id="only"></button></section>`);
  lone.querySelector<HTMLElement>("#only")!.focus = () => undefined;
  expect(focusPane("preview")).toBe(false);
});

test("scopes to root and reports a missing pane", () => {
  mount(`<section data-wb-pane="preview"><button id="outside"></button></section>`);
  const scoped = mount(
    `<section data-wb-pane="preview"><button disabled></button><button id="inside"></button></section>`,
  );
  expect(focusPane("preview", scoped)).toBe(true);
  expect(document.activeElement?.id).toBe("inside");
  expect(focusPane("terminal")).toBe(false);
});

test("focus inside a shadow root counts as landing and stops at the first control", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <section data-wb-pane="preview">
      <button id="first"></button>
      <button id="second"></button>
    </section>`;
  expect(focusPane("preview", shadow)).toBe(true);
  expect(shadow.activeElement?.id).toBe("first");
});
