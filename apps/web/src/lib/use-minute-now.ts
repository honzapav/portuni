import { useSyncExternalStore } from "react";

// One shared minute clock for relative times ("2 hours ago"): a list of a
// thousand rows subscribes to one interval, not a thousand. Runs only while
// something is subscribed.
let now = Date.now();
const listeners = new Set<() => void>();
let timer: number | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    now = Date.now();
    timer = window.setInterval(() => {
      if (document.hidden) return;
      now = Date.now();
      for (const l of listeners) l();
    }, 60_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
}

export function useMinuteNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}
