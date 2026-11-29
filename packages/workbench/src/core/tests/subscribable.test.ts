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
