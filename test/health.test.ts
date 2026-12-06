// GET /health reports the revision deploy/release.sh waits for after a
// restart (PORTUNI_REVISION from the release's revision.env).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { healthBody } from "../apps/server/api/health.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("healthBody", () => {
  const rows: Array<[string, Record<string, string>, object]> = [
    ["no revision set (dev server, desktop)", {}, { status: "ok" }],
    ["a full SHA", { PORTUNI_REVISION: SHA }, { status: "ok", revision: SHA }],
    ["a full SHA with a newline", { PORTUNI_REVISION: `${SHA}\n` }, { status: "ok", revision: SHA }],
    ["empty", { PORTUNI_REVISION: "" }, { status: "ok" }],
    ["a short SHA", { PORTUNI_REVISION: SHA.slice(0, 7) }, { status: "ok" }],
    ["not a SHA", { PORTUNI_REVISION: "<script>" }, { status: "ok" }],
  ];
  for (const [name, env, body] of rows) {
    it(name, () => {
      assert.deepEqual(healthBody(env), body);
    });
  }
});
