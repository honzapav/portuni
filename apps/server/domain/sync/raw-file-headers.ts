// Response headers of GET /nodes/:id/file?encoding=raw, the streamed byte
// read the sync agent downloads a file with. The body is the file itself
// (application/octet-stream); what a JSON envelope would carry beside it
// rides in these headers, shared by the central server and the agent's
// CentralClient.
export const RAW_FILE_HEADERS = {
  // The remote's own canonical hash, when its stat reported one before the
  // bytes went out.
  canonicalHash: "x-portuni-canonical-hash",
  // md5 | sha256: the algorithm the receiver computes the canonical hash
  // with when canonicalHash is absent.
  hashAlgo: "x-portuni-hash-algo",
} as const;
