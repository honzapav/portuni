import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMinuteClock } from "../apps/web/src/lib/use-minute-now.js";
import { formatRelative, formatRelativeSince } from "../apps/web/src/lib/format.js";

const noop = (): void => undefined;

function fakeWindow(start: number) {
  const env = {
    clock: start,
    hidden: false,
    interval: null as null | (() => void),
    visibility: new Set<() => void>(),
  };
  const deps = {
    now: () => env.clock,
    isHidden: () => env.hidden,
    setInterval: (fn: () => void) => {
      env.interval = fn;
      return 1;
    },
    clearInterval: () => {
      env.interval = null;
    },
    onVisibilityChange: (fn: () => void) => {
      env.visibility.add(fn);
      return () => void env.visibility.delete(fn);
    },
  };
  const tick = () => env.interval?.();
  const setHidden = (h: boolean) => {
    env.hidden = h;
    for (const fn of env.visibility) fn();
  };
  return { env, deps, tick, setHidden };
}

const MIN = 60_000;

describe("the shared minute clock", () => {
  it("catches up the moment a hidden tab is shown, so a fresh change never reads as future", () => {
    const w = fakeWindow(1_000_000);
    const clock = createMinuteClock(w.deps);
    let notified = 0;
    clock.subscribe(() => notified++);

    w.setHidden(true);
    w.env.clock += 10 * MIN;
    w.tick();
    w.tick();
    assert.equal(clock.getSnapshot(), 1_000_000, "hidden ticks are skipped");

    const fileChangedAt = w.env.clock - 2 * MIN;
    assert.match(formatRelative("en", fileChangedAt, clock.getSnapshot()), /^in /);

    const before = notified;
    w.setHidden(false);
    assert.equal(notified, before + 1);
    assert.equal(clock.getSnapshot(), w.env.clock);
    assert.equal(formatRelative("en", fileChangedAt, clock.getSnapshot()), "2 minutes ago");
    assert.equal(formatRelative("cs", fileChangedAt, clock.getSnapshot()), "před 2 minutami");
  });

  it("does not notify when the tab is hidden, and keeps catching up on every return", () => {
    const w = fakeWindow(0);
    const clock = createMinuteClock(w.deps);
    let notified = 0;
    clock.subscribe(() => notified++);
    for (let i = 1; i <= 2; i++) {
      w.env.clock += 5 * MIN;
      w.setHidden(true);
      assert.equal(notified, i - 1);
      w.env.clock += 5 * MIN;
      w.setHidden(false);
      assert.equal(notified, i);
      assert.equal(clock.getSnapshot(), w.env.clock);
    }
  });

  it("drops the interval and the visibility listener with the last subscriber, and restarts fresh", () => {
    const w = fakeWindow(0);
    const clock = createMinuteClock(w.deps);
    const a = clock.subscribe(() => undefined);
    const b = clock.subscribe(() => undefined);
    assert.equal(w.env.visibility.size, 1);
    a();
    assert.equal(w.env.visibility.size, 1);
    b();
    assert.equal(w.env.visibility.size, 0);
    assert.equal(w.env.interval, null);

    w.env.clock = 7 * MIN;
    clock.subscribe(noop);
    assert.equal(clock.getSnapshot(), 7 * MIN);
    assert.equal(w.env.visibility.size, 1);
  });
});

describe("a past instant's relative time", () => {
  it("reads now for a time past the clock, never the future", () => {
    const now = 10 * MIN;
    assert.equal(formatRelativeSince("en", now + 5 * MIN, now), "now");
    assert.equal(formatRelativeSince("en", now - 3 * MIN, now), "3 minutes ago");
  });
});
