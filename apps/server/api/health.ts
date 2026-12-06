// GET /health -- public liveness probe. No auth.
//
// `revision` is the commit the process runs, when the host says so:
// deploy/release.sh writes `PORTUNI_REVISION=<sha>` into the release
// (revision.env, loaded by deploy/systemd/portuni.service) and waits for
// /health to answer with that SHA before it keeps a release. Without the
// variable (dev server, desktop sidecar) the field is absent.

import type { ServerResponse } from "node:http";
import { respondJson } from "../http/middleware.js";

const REVISION = /^[0-9a-f]{40}$/;

export function healthBody(env: NodeJS.ProcessEnv = process.env): {
  status: "ok";
  revision?: string;
} {
  const revision = env.PORTUNI_REVISION?.trim();
  return revision && REVISION.test(revision) ? { status: "ok", revision } : { status: "ok" };
}

export function handleHealth(res: ServerResponse): void {
  respondJson(res, 200, healthBody());
}
