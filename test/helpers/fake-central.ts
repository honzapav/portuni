// A CentralClient whose every required method fails with "not used in this
// test". Tests spread it and override only the members the code under test
// reaches, so the fake is a complete CentralClient without a cast. Optional
// members (nodeConfigs, changes, listSessionRecordsByIds) stay absent, as on
// a central that does not offer them.

import type { CentralClient } from "../../apps/server/domain/sync/central/client.js";

function unused(name: string): never {
  throw new Error(`CentralClient.${name} not used in this test`);
}

export function unusedCentralClient(): CentralClient {
  return {
    syncInfo: async () => unused("syncInfo"),
    syncInfoBatch: async () => unused("syncInfoBatch"),
    registerFile: async () => unused("registerFile"),
    registerFiles: async () => unused("registerFiles"),
    createFile: async () => unused("createFile"),
    getFileRaw: async () => unused("getFileRaw"),
    putFileRaw: async () => unused("putFileRaw"),
    renameFile: async () => unused("renameFile"),
    moveFileRecord: async () => unused("moveFileRecord"),
    deleteFileRecord: async () => unused("deleteFileRecord"),
    remoteSweep: async () => unused("remoteSweep"),
    dataSources: async () => unused("dataSources"),
    nodeExists: async () => unused("nodeExists"),
    nodeOrganizationId: async () => unused("nodeOrganizationId"),
    invalidateSyncInfo: () => unused("invalidateSyncInfo"),
    getSessionRecord: async () => unused("getSessionRecord"),
    listSessionRecords: async () => unused("listSessionRecords"),
    createSessionRecord: async () => unused("createSessionRecord"),
    createDraftSessionRecord: async () => unused("createDraftSessionRecord"),
    patchSessionRecord: async () => unused("patchSessionRecord"),
    createSessionRun: async () => unused("createSessionRun"),
    patchSessionRun: async () => unused("patchSessionRun"),
    listSessionRuns: async () => unused("listSessionRuns"),
    sessionScopeRecord: async () => unused("sessionScopeRecord"),
    claimHost: async () => unused("claimHost"),
    orientation: async () => unused("orientation"),
  };
}
