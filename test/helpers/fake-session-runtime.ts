// A SessionRuntime whose every method fails with "not used in this test".
// Tests spread it and override only what the route under test calls, so the
// fake is a complete SessionRuntime without a cast.

import type { SessionRuntime } from "../../apps/server/domain/runner/session-runtime.js";

function unused(name: string): never {
  throw new Error(`SessionRuntime.${name} not used in this test`);
}

export function unusedSessionRuntime(): SessionRuntime {
  return {
    startTask: async () => unused("startTask"),
    createDraft: async () => unused("createDraft"),
    getSession: async () => unused("getSession"),
    sendMessage: async () => unused("sendMessage"),
    answer: async () => unused("answer"),
    interrupt: async () => unused("interrupt"),
    setModelAndEffort: async () => unused("setModelAndEffort"),
    renameSession: async () => unused("renameSession"),
    refreshDraftRunner: async () => unused("refreshDraftRunner"),
    closeSession: async () => unused("closeSession"),
    handoff: async () => unused("handoff"),
    startFromHandoff: async () => unused("startFromHandoff"),
    continueSession: async () => unused("continueSession"),
    subscribe: () => unused("subscribe"),
    sessionSignals: async () => unused("sessionSignals"),
    pendingQuestion: () => unused("pendingQuestion"),
    listEvents: async () => unused("listEvents"),
    subscriberCount: () => unused("subscriberCount"),
    checkIdleRunsOnce: async () => unused("checkIdleRunsOnce"),
  };
}
