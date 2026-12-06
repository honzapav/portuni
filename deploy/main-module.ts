// Entry check of the deploy scripts (deploy/verify.ts, scripts/backup-turso.ts).

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Is this module the script node was started with? Node resolves symlinks in
 * the path of the main module, and release.sh runs this file through the
 * symlink `current` (current/deploy/verify.mjs), so comparing
 * import.meta.url with argv[1] as written would never match: the check would
 * not run at all and exit 0. Both sides are compared as real paths.
 */
export function isMainModule(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
