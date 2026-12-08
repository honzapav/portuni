// Test doubles for the Claude Agent SDK surface the claude adapter consumes.

import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

// Message ids are typed as UUIDs; fixtures use short readable labels.
type UUID = `${string}-${string}-${string}-${string}-${string}`;

type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends UUID
    ? string
  : T extends readonly (infer U)[]
    ? DeepPartial<U>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

// An SDK message as the adapter tests script it: only the fields the adapter
// reads are present, and those are checked against the SDK's own types. The
// SDK's messages carry many more required fields (usage, ids, model, ...)
// that the adapter never looks at; this single assertion states that the
// fixture is deliberately partial.
export type SdkMessageFixture = DeepPartial<SDKMessage>;

export function sdkMessage(message: SdkMessageFixture): SDKMessage {
  return message as SDKMessage;
}

type QueryControls = Omit<Query, keyof AsyncGenerator<SDKMessage, void>>;

function unused(name: string): never {
  throw new Error(`Query.${name} not used in this test`);
}

// An SDK message stream that ends at once, for a Query only its controls
// are asked of (a models probe).
export async function* noMessages(): AsyncGenerator<SDKMessage, void> {
  yield* [];
}

// A complete Query: iteration is the given generator, the control methods
// are `controls`, and every control a test does not supply fails with "not
// used in this test" (rejecting, for the async ones).
export function queryFrom(messages: AsyncGenerator<SDKMessage, void>, controls: Partial<QueryControls> = {}): Query {
  const query: Query = {
    next: (...args) => messages.next(...args),
    return: (value) => messages.return(value),
    throw: (err) => messages.throw(err),
    [Symbol.asyncIterator]: () => query,
    [Symbol.asyncDispose]: () => messages[Symbol.asyncDispose](),
    interrupt: async () => unused("interrupt"),
    setPermissionMode: async () => unused("setPermissionMode"),
    setMcpPermissionModeOverride: async () => unused("setMcpPermissionModeOverride"),
    setModel: async () => unused("setModel"),
    setMaxThinkingTokens: async () => unused("setMaxThinkingTokens"),
    applyFlagSettings: async () => unused("applyFlagSettings"),
    updateSettings: async () => unused("updateSettings"),
    initializationResult: async () => unused("initializationResult"),
    reinitialize: async () => unused("reinitialize"),
    supportedCommands: async () => unused("supportedCommands"),
    supportedModels: async () => unused("supportedModels"),
    supportedAgents: async () => unused("supportedAgents"),
    mcpServerStatus: async () => unused("mcpServerStatus"),
    getContextUsage: async () => unused("getContextUsage"),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
      unused("usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"),
    readFile: async () => unused("readFile"),
    reloadPlugins: async () => unused("reloadPlugins"),
    reloadSkills: async () => unused("reloadSkills"),
    reloadOutputStyles: async () => unused("reloadOutputStyles"),
    accountInfo: async () => unused("accountInfo"),
    rewindFiles: async () => unused("rewindFiles"),
    seedReadState: async () => unused("seedReadState"),
    reconnectMcpServer: async () => unused("reconnectMcpServer"),
    toggleMcpServer: async () => unused("toggleMcpServer"),
    readMcpResource: async () => unused("readMcpResource"),
    setMcpServers: async () => unused("setMcpServers"),
    streamInput: async () => unused("streamInput"),
    stopTask: async () => unused("stopTask"),
    backgroundTasks: async () => unused("backgroundTasks"),
    close: () => unused("close"),
    ...controls,
  };
  return query;
}
