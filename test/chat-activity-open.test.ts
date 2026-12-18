import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ACTIVITY_OPEN_CAP, loadActivityOpen, saveActivityOpen } from "../apps/web/src/lib/settings.js";

// settings.ts reads window.localStorage; workspace-storage falls back to the
// unscoped key outside Tauri, which is what a browser build uses too.
function withFakeWindow<T>(fn: (map: Map<string, string>) => T): T {
  const map = new Map<string, string>();
  const original = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  };
  try {
    return fn(map);
  } finally {
    if (original === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = original;
  }
}

describe("the chat activity's open state per thread", () => {
  it("is closed until the user clicks, and writes nothing before that", () => {
    withFakeWindow((map) => {
      assert.equal(loadActivityOpen("ses-a"), false);
      assert.equal(map.size, 0);
    });
  });

  it("is one value for the whole thread, read back by every later mount", () => {
    withFakeWindow(() => {
      // A click on one group's header; every group of the thread, an
      // existing one or one a later turn adds, reads the same value.
      saveActivityOpen("ses-a", true);
      assert.equal(loadActivityOpen("ses-a"), true);
      assert.equal(loadActivityOpen("ses-a"), true);
      // Another thread keeps its own (default) state.
      assert.equal(loadActivityOpen("ses-b"), false);
      // Closing it again is remembered as well, not reset to a default.
      saveActivityOpen("ses-a", false);
      assert.equal(loadActivityOpen("ses-a"), false);
      saveActivityOpen("ses-a", true);
      assert.equal(loadActivityOpen("ses-a"), true);
    });
  });

  it("keeps at most the cap, dropping the thread set longest ago", () => {
    withFakeWindow((map) => {
      saveActivityOpen("first", true);
      saveActivityOpen("second", true);
      for (let i = 0; i < ACTIVITY_OPEN_CAP - 2; i++) saveActivityOpen(`t${i}`, true);
      // Setting "first" again makes it the most recent one.
      saveActivityOpen("first", true);
      saveActivityOpen("overflow", true);
      assert.equal(loadActivityOpen("first"), true);
      assert.equal(loadActivityOpen("overflow"), true);
      assert.equal(loadActivityOpen("second"), false);
      const stored: unknown = JSON.parse([...map.values()][0] ?? "null");
      assert.ok(Array.isArray(stored));
      assert.equal(stored.length, ACTIVITY_OPEN_CAP);
    });
  });

  it("treats a corrupt stored value as closed and recovers on the next click", () => {
    withFakeWindow((map) => {
      map.set("portuni:chatActivityOpen", "{not json");
      assert.equal(loadActivityOpen("ses-a"), false);
      saveActivityOpen("ses-a", true);
      assert.equal(loadActivityOpen("ses-a"), true);
      map.set("portuni:chatActivityOpen", JSON.stringify({ "ses-a": true }));
      assert.equal(loadActivityOpen("ses-a"), false);
    });
  });
});
