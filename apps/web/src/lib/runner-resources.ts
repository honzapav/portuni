// The runner lists as window-level resources (client traffic contract,
// rule 4): every mounted chat and the Settings tab used to ask for the
// runners, the instances, the models and the defaults on their own mount.
// Models and defaults are keyed by runner and instance (and the thread's
// own model for the defaults); the first defaults answer, which may have
// probed the runner, forgets that runner's models once so they are read
// again -- once per window, not per chat. The factory takes its fetchers
// so test/web-resources.test.ts can pin this without a server.

import { createKeyedResource, type KeyedResource } from "./resource";
import type { RunnerCapabilitiesInfo, RunnerDefaultsInfo, RunnerModel } from "./runners";

const SEP = "|";

export function runnerModelsKey(runner: string, instanceId: string | null): string {
  return `${runner}${SEP}${instanceId ?? ""}${SEP}`;
}

// The / menu's list is per runner and account, like the models.
export function runnerCapabilitiesKey(runner: string, instanceId: string | null): string {
  return runnerModelsKey(runner, instanceId);
}

export function runnerDefaultsKey(runner: string, instanceId: string | null, model: string | null): string {
  return `${runner}${SEP}${instanceId ?? ""}${SEP}${model ?? ""}`;
}

// The model is the rest of the key, so a model name may itself carry the
// separator.
export function splitRunnerKey(key: string): { runner: string; instanceId: string | null; model: string | null } {
  const first = key.indexOf(SEP);
  const second = key.indexOf(SEP, first + 1);
  const runner = key.slice(0, first);
  const instance = key.slice(first + 1, second);
  const model = key.slice(second + 1);
  return { runner, instanceId: instance === "" ? null : instance, model: model === "" ? null : model };
}

export type RunnerDefaultsValue = { defaults: RunnerDefaultsInfo | null };
// `fetched_at`: when this window got the answer (the menu reads it again
// once it is old, lib/slash-menu.ts's capabilitiesNeedRefresh).
export type RunnerCapabilitiesValue = RunnerCapabilitiesInfo & { fetched_at: number };

export function createRunnerResources(deps: {
  fetchRunnerModels: (runner: string, instanceId: string | null) => Promise<RunnerModel[]>;
  fetchRunnerDefaults: (
    runner: string,
    instanceId: string | null,
    model: string | null,
  ) => Promise<RunnerDefaultsInfo | null>;
  fetchRunnerCapabilities?: (runner: string, instanceId: string | null) => Promise<RunnerCapabilitiesInfo>;
  now?: () => number;
}): {
  runnerModels: KeyedResource<string, RunnerModel[]>;
  runnerDefaults: KeyedResource<string, RunnerDefaultsValue>;
  runnerCapabilities: KeyedResource<string, RunnerCapabilitiesValue>;
  refreshRunnerCapabilities: (key: string) => Promise<void>;
} {
  const now = deps.now ?? (() => Date.now());
  const runnerModels = createKeyedResource<string, RunnerModel[]>((key) => {
    const { runner, instanceId } = splitRunnerKey(key);
    return deps.fetchRunnerModels(runner, instanceId);
  });
  const runnerDefaults = createKeyedResource<string, RunnerDefaultsValue>(async (key) => {
    const { runner, instanceId, model } = splitRunnerKey(key);
    const defaults = await deps.fetchRunnerDefaults(runner, instanceId, model);
    runnerModels.invalidate(runnerModelsKey(runner, instanceId));
    return { defaults };
  });
  const loadCapabilities = async (key: string): Promise<RunnerCapabilitiesValue> => {
    const { runner, instanceId } = splitRunnerKey(key);
    const answer = deps.fetchRunnerCapabilities
      ? await deps.fetchRunnerCapabilities(runner, instanceId)
      : { commands: [], account: null, limits: null, probed_at: null };
    return { ...answer, fetched_at: now() };
  };
  const runnerCapabilities = createKeyedResource<string, RunnerCapabilitiesValue>(loadCapabilities);
  // A refresh keeps the older list on screen until the new one is there
  // (an invalidation would empty the open menu), one request per key.
  const refreshing = new Set<string>();
  const refreshRunnerCapabilities = async (key: string): Promise<void> => {
    if (refreshing.has(key)) return;
    refreshing.add(key);
    try {
      runnerCapabilities.set(key, await loadCapabilities(key));
    } catch {
      // The older list stays; the next opening asks again.
    } finally {
      refreshing.delete(key);
    }
  };
  return { runnerModels, runnerDefaults, runnerCapabilities, refreshRunnerCapabilities };
}
