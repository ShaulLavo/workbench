export interface Subscribable<T> {
  /**
   * Must return a referentially stable value when underlying state has not changed.
   * Returning a fresh object/array per call breaks React.useSyncExternalStore.
   */
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export interface WritableSubscribable<T> extends Subscribable<T> {
  set(next: T | ((previous: T) => T)): void;
}

/** Minimal framework-neutral reactive store compatible with React.useSyncExternalStore. */
export function createSubscribable<T>(
  initial: T,
  equals: (a: T, b: T) => boolean = Object.is,
): WritableSubscribable<T> {
  let value = initial;
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(value) : next;
      if (equals(value, resolved)) return;
      value = resolved;
      for (const listener of listeners) listener();
    },
  };
}

/** Snapshot types of a tuple of subscribables, in order. */
export type SubscribableSnapshots<TSources extends readonly Subscribable<unknown>[]> = {
  readonly [K in keyof TSources]: TSources[K] extends Subscribable<infer TValue> ? TValue : never;
};

/**
 * Memoized derived subscribable over one source or a tuple of sources. It recomputes only when a
 * source snapshot changes identity and only emits when `equals(prev, next)` is false.
 */
export function createDerivedSubscribable<TInput, TOutput>(
  source: Subscribable<TInput>,
  project: (input: TInput) => TOutput,
  equals?: (a: TOutput, b: TOutput) => boolean,
): Subscribable<TOutput>;
export function createDerivedSubscribable<const TSources extends readonly Subscribable<unknown>[], TOutput>(
  sources: TSources,
  project: (...inputs: SubscribableSnapshots<TSources>) => TOutput,
  equals?: (a: TOutput, b: TOutput) => boolean,
): Subscribable<TOutput>;
export function createDerivedSubscribable<TOutput>(
  sourceOrSources: Subscribable<unknown> | readonly Subscribable<unknown>[],
  project: (...inputs: never[]) => TOutput,
  equals: (a: TOutput, b: TOutput) => boolean = Object.is,
): Subscribable<TOutput> {
  // Copy the list once so later caller mutations can't split reads from subscriptions.
  const sources: readonly Subscribable<unknown>[] = isSourceList(sourceOrSources)
    ? sourceOrSources.slice()
    : [sourceOrSources];
  const run = project as (...inputs: unknown[]) => TOutput;
  const lastInputs = sources.map((source) => source.getSnapshot());
  let lastOutput = run(...lastInputs);
  let published = lastOutput;
  let stopSources: readonly (() => void)[] = [];
  const listeners = new Set<() => void>();

  /** Reads every source without allocating; records and reports whether any snapshot changed. */
  const readInputs = (): boolean => {
    let changed = false;
    for (let index = 0; index < sources.length; index += 1) {
      const current = sources[index]!.getSnapshot();
      if (Object.is(current, lastInputs[index])) continue;
      lastInputs[index] = current;
      changed = true;
    }
    return changed;
  };

  const recompute = (): TOutput => {
    if (!readInputs()) return lastOutput;
    const candidate = run(...lastInputs);
    if (!equals(lastOutput, candidate)) lastOutput = candidate;
    return lastOutput;
  };

  const publish = (): void => {
    const next = recompute();
    if (equals(published, next)) return;
    published = next;
    for (const listener of Array.from(listeners)) {
      if (listeners.has(listener)) listener();
    }
  };

  return {
    getSnapshot: recompute,
    subscribe(listener) {
      const notify = () => listener();
      listeners.add(notify);
      if (listeners.size === 1) {
        published = recompute();
        stopSources = Array.from(new Set(sources), (source) => source.subscribe(publish));
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size > 0) return;
        for (const stop of stopSources) stop();
        stopSources = [];
      };
    },
  };
}

function isSourceList(
  value: Subscribable<unknown> | readonly Subscribable<unknown>[],
): value is readonly Subscribable<unknown>[] {
  return Array.isArray(value);
}
