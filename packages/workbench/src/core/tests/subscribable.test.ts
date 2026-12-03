import { expect, test, vi } from "vitest";
import { createDerivedSubscribable, createSubscribable } from "../subscribable";

test("derived snapshots publish to every subscriber after a synchronous read", () => {
  const source = createSubscribable(0);
  let sourceListeners = 0;
  const derived = createDerivedSubscribable(
    {
      getSnapshot: source.getSnapshot,
      subscribe(listener) {
        const unsubscribe = source.subscribe(listener);
        sourceListeners += 1;
        return () => {
          unsubscribe();
          sourceListeners -= 1;
        };
      },
    },
    (value) => ({ rounded: Math.floor(value / 2) }),
    (a, b) => a.rounded === b.rounded,
  );
  // A consumer earlier in the upstream list can read the next snapshot before publication.
  const unsubscribeReader = source.subscribe(derived.getSnapshot);
  const first = vi.fn(derived.getSnapshot);
  const second = vi.fn(derived.getSnapshot);
  const stopFirst = derived.subscribe(first);
  const stopSecond = derived.subscribe(second);

  source.set(2);
  expect(first).toHaveReturnedWith({ rounded: 1 });
  expect(second).toHaveReturnedWith({ rounded: 1 });
  expect(sourceListeners).toBe(1);

  const snapshot = derived.getSnapshot();
  source.set(3);
  expect(derived.getSnapshot()).toBe(snapshot);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);

  stopFirst();
  source.set(4);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveReturnedWith({ rounded: 2 });
  stopSecond();
  expect(sourceListeners).toBe(0);
  source.set(6);
  expect(derived.getSnapshot()).toEqual({ rounded: 3 });
  expect(second).toHaveBeenCalledTimes(2);
  unsubscribeReader();
});

function countingSource<T>(source: ReturnType<typeof createSubscribable<T>>) {
  const counter = { active: 0 };
  return {
    counter,
    subscribable: {
      getSnapshot: source.getSnapshot,
      subscribe(listener: () => void) {
        const unsubscribe = source.subscribe(listener);
        counter.active += 1;
        return () => {
          unsubscribe();
          counter.active -= 1;
        };
      },
    },
  };
}

test("derived snapshots combine several sources and recompute only when one changes", () => {
  const left = createSubscribable(1);
  const right = createSubscribable("a");
  const project = vi.fn((count: number, label: string) => ({ text: `${label}${count}` }));
  const leftCount = countingSource(left);
  const rightCount = countingSource(right);
  const derived = createDerivedSubscribable(
    [leftCount.subscribable, rightCount.subscribable],
    project,
    (a, b) => a.text === b.text,
  );
  expect(derived.getSnapshot()).toEqual({ text: "a1" });
  const initial = derived.getSnapshot();
  expect(derived.getSnapshot()).toBe(initial);
  expect(project).toHaveBeenCalledTimes(1);

  const listener = vi.fn();
  const stop = derived.subscribe(listener);
  expect(leftCount.counter.active).toBe(1);
  expect(rightCount.counter.active).toBe(1);

  right.set("b");
  expect(listener).toHaveBeenCalledTimes(1);
  expect(derived.getSnapshot()).toEqual({ text: "b1" });
  left.set(2);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(derived.getSnapshot()).toEqual({ text: "b2" });

  stop();
  expect(leftCount.counter.active).toBe(0);
  expect(rightCount.counter.active).toBe(0);
});

test("derived snapshots subscribe once to a source listed twice", () => {
  const source = createSubscribable(3);
  const counted = countingSource(source);
  const derived = createDerivedSubscribable(
    [counted.subscribable, counted.subscribable],
    (a: number, b: number) => a * b,
  );
  const listener = vi.fn();
  const stop = derived.subscribe(listener);
  expect(counted.counter.active).toBe(1);
  source.set(4);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(derived.getSnapshot()).toBe(16);
  stop();
  expect(counted.counter.active).toBe(0);
});

test("derived snapshots keep the sources they were created with when the caller mutates its array", () => {
  const original = createSubscribable(1);
  const replacement = createSubscribable(10);
  const sources = [original];
  const derived = createDerivedSubscribable(sources, (value: number) => value);
  const listener = vi.fn();
  const stop = derived.subscribe(listener);

  sources[0] = replacement;
  replacement.set(20);
  expect(derived.getSnapshot()).toBe(1);
  expect(listener).not.toHaveBeenCalled();

  original.set(2);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(derived.getSnapshot()).toBe(2);
  stop();
});
