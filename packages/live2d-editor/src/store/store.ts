import { useRef, useSyncExternalStore } from 'react';

/** 不可变状态订阅容器，避免引入外部全局状态库依赖。 */
export interface Store<T> {
  get(): T;
  set(next: T | ((prev: T) => T)): void;
  patch(partial: Partial<T>): void;
  subscribe: (fn: () => void) => () => void;
}

/** 创建轻量级不可变 store。 */
export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    set(next) {
      const val = typeof next === 'function' ? next(state) : next;
      if (val === state) return;
      state = val;
      emit();
    },
    patch(partial) {
      let changed = false;
      for (const key in partial) {
        const cur = (state as Record<string, unknown>)[key];
        const nxt = (partial as Record<string, unknown>)[key];
        if (!Object.is(cur, nxt)) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...partial };
      emit();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** 订阅 store 的指定切片；配合引用相等缓存防止无关字段变化引发重渲染。 */
export function useStore<T, S>(
  store: Store<T>,
  selector: (state: T) => S,
  equals: (a: S, b: S) => boolean = Object.is,
): S {
  const cache = useRef<{ state: T; value: S } | null>(null);
  const getSnapshot = (): S => {
    const state = store.get();
    const prev = cache.current;
    if (prev && prev.state === state) return prev.value;
    const value = selector(state);
    if (prev && equals(prev.value, value)) {
      cache.current = { state, value: prev.value };
      return prev.value;
    }
    cache.current = { state, value };
    return value;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
