import { useSyncExternalStore } from "react";

export interface MinuteClockDeps {
  now: () => number;
  isHidden: () => boolean;
  setInterval: (fn: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  onVisibilityChange: (fn: () => void) => () => void;
}

export interface MinuteClock {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}

// One shared minute clock for relative times ("2 hours ago"): a list of a
// thousand rows subscribes to one interval, not a thousand. Runs only while
// something is subscribed. The interval skips ticks while the tab is hidden,
// so the clock catches up the moment the tab is shown again; otherwise a file
// changed while the tab was away reads as "in 5 minutes" until the next tick.
export function createMinuteClock(deps: MinuteClockDeps): MinuteClock {
  let now = deps.now();
  const listeners = new Set<() => void>();
  let timer: number | null = null;
  let stopVisibility: (() => void) | null = null;

  function refresh(): void {
    now = deps.now();
    for (const l of listeners) l();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (timer === null) {
      now = deps.now();
      timer = deps.setInterval(() => {
        if (!deps.isHidden()) refresh();
      }, 60_000);
      stopVisibility = deps.onVisibilityChange(() => {
        if (!deps.isHidden()) refresh();
      });
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && timer !== null) {
        deps.clearInterval(timer);
        timer = null;
        stopVisibility?.();
        stopVisibility = null;
      }
    };
  }

  return { subscribe, getSnapshot: () => now };
}

let browserClock: MinuteClock | null = null;

function clock(): MinuteClock {
  browserClock ??= createMinuteClock({
    now: () => Date.now(),
    isHidden: () => document.hidden,
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (id) => window.clearInterval(id),
    onVisibilityChange: (fn) => {
      document.addEventListener("visibilitychange", fn);
      return () => document.removeEventListener("visibilitychange", fn);
    },
  });
  return browserClock;
}

export function useMinuteNow(): number {
  const c = clock();
  return useSyncExternalStore(c.subscribe, c.getSnapshot);
}
