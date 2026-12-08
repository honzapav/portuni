import type { DbRow } from "../../infra/db.js";

// "type:name (id)" for each node row, joined -- how tool errors list the
// nodes they refer to.
export function formatNodeRefs(rows: readonly DbRow[]): string {
  return rows.map((r) => `${String(r.type)}:${String(r.name)} (${String(r.id)})`).join("; ");
}
