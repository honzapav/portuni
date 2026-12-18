// Tests for apps/server/domain/session-handoff.ts: writing + hashing the
// handoff at suspend, the suspend/resume round trip, hash-change surfacing
// on resume, and conversation-resumability (including the
// expired-conversation degradation to handoff-only resume).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { openTestDb } from "./helpers/db.js";
import { ulid } from "ulid";
import {
  writeHandoffAndSuspend,
  handoffRelativePath,
  getResumeInfo,
  checkConversationResumable,
  claudeProjectSlug,
  extractHandoffTitle,
  buildRunSummaryContent,
  MAX_TRANSCRIPT_BYTES,
} from "../apps/server/domain/session-handoff.js";
import {
  createSession,
  getSession,
  renameSession,
  transitionSessionState,
} from "../apps/server/domain/sessions.js";
import { registerMirror } from "../apps/server/domain/sync/mirror-registry.js";
import { resetLocalDbForTests } from "../apps/server/domain/sync/local-db.js";
import { ensureSchemaOn } from "../apps/server/infra/schema.js";
import { makeSharedDb, type SharedDb } from "./helpers/shared-db.js";
import { insertIgnore } from "../apps/server/infra/sql.js";

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

let workspace: string;
let shared: SharedDb;
let mirrorRoot: string;

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), "portuni-session-handoff-"));
  process.env.PORTUNI_WORKSPACE_ROOT = workspace;
  resetLocalDbForTests();
  shared = await makeSharedDb();
  mirrorRoot = join(workspace, "mirror");
  await mkdir(mirrorRoot, { recursive: true });
  await registerMirror("U1", shared.nodeId, mirrorRoot);
});

after(async () => {
  resetLocalDbForTests();
  delete process.env.PORTUNI_WORKSPACE_ROOT;
  await rm(workspace, { recursive: true, force: true });
});

describe("writeHandoffAndSuspend", () => {
  it("writes the handoff file at the fixed path, hashes it independently, and suspends the session", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });

    const result = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "# Handoff\n\nDid X, next do Y.",
      "claude-conv-abc",
    );

    assert.equal(result.handoffPath, handoffRelativePath(session.id));
    assert.equal(result.handoffHash, sha256("# Handoff\n\nDid X, next do Y."));
    assert.equal(result.session.state, "suspended");
    assert.equal(result.session.handoff_path, result.handoffPath);
    assert.equal(result.session.handoff_hash, result.handoffHash);
    assert.equal(result.session.agent_session_id, "claude-conv-abc");

    const onDisk = await readFile(join(mirrorRoot, result.handoffPath), "utf8");
    assert.equal(onDisk, "# Handoff\n\nDid X, next do Y.");

    // Persisted, not just returned.
    const fetched = await getSession(shared.db, session.id);
    assert.equal(fetched?.state, "suspended");
    assert.equal(fetched?.handoff_hash, result.handoffHash);
  });

  it("suspend/resume round trip: transitioning back to running preserves the handoff pointer", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "headless",
    });
    const suspended = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "round trip content",
    );
    assert.equal(suspended.session.state, "suspended");

    const resumed = await transitionSessionState(shared.db, "U1", session.id, "running");
    assert.equal(resumed.state, "running");
    // Resuming (a plain state transition) does not touch the handoff record --
    // it stays available for inspection even after the session is live again.
    assert.equal(resumed.handoff_path, suspended.handoffPath);
    assert.equal(resumed.handoff_hash, suspended.handoffHash);
  });

  it("re-suspending an already-suspended session updates the handoff (RALPH loop iteration)", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "headless",
    });
    const first = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "iteration 1",
    );
    const second = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "iteration 2",
    );
    assert.notEqual(first.handoffHash, second.handoffHash);
    assert.equal(second.session.state, "suspended");
    const onDisk = await readFile(join(mirrorRoot, second.handoffPath), "utf8");
    assert.equal(onDisk, "iteration 2");
  });

  it("suspend atomicity (#204): still transitions to suspended when the upload fails (no remote routing)", async () => {
    // A DB with no remote/routing configured at all -- storeFile's
    // resolveRemote throws "No remote routing configured" before it does
    // anything else. The local write and the state transition must not
    // depend on that upload succeeding.
    const db = await openTestDb();
    await ensureSchemaOn(db);
    await db.execute({
      sql: insertIgnore(db.dialect, "INSERT OR IGNORE INTO users (id, email, name) VALUES (?, ?, ?)"),
      args: ["U1", "a@b", "A"],
    });
    const noRouteNodeId = ulid();
    await db.execute({
      sql: "INSERT INTO nodes (id,type,name,sync_key,created_by) VALUES (?,?,?,?,?)",
      args: [noRouteNodeId, "project", "No Route", "no-route", "U1"],
    });
    const noRouteMirror = await mkdtemp(join(tmpdir(), "portuni-noroute-mirror-"));
    try {
      const session = await createSession(db, "U1", {
        node_id: noRouteNodeId,
        session_type: "headless",
      });

      const result = await writeHandoffAndSuspend(
        db,
        "U1",
        { id: session.id, nodeId: noRouteNodeId, mirrorRoot: noRouteMirror },
        "handoff content with no remote to push to",
      );

      assert.equal(result.session.state, "suspended");
      const fetched = await getSession(db, session.id);
      assert.equal(fetched?.state, "suspended");
      assert.equal(fetched?.handoff_hash, result.handoffHash);
      const onDisk = await readFile(join(noRouteMirror, result.handoffPath), "utf8");
      assert.equal(onDisk, "handoff content with no remote to push to");
    } finally {
      await rm(noRouteMirror, { recursive: true, force: true });
    }
  });
});

describe("extractHandoffTitle", () => {
  it("returns the first H1 heading, trimmed", () => {
    assert.equal(extractHandoffTitle("# Fixed the sync bug\n\nDetails..."), "Fixed the sync bug");
    assert.equal(extractHandoffTitle("#   Padded title  \n\nbody"), "Padded title");
  });

  it("finds an H1 that isn't the first line", () => {
    assert.equal(extractHandoffTitle("Some preamble\n\n# The real title\n\nbody"), "The real title");
  });

  it("returns null when there is no H1 heading", () => {
    assert.equal(extractHandoffTitle("Just plain text, no heading."), null);
    assert.equal(extractHandoffTitle("## Only an H2\n\nbody"), null);
    assert.equal(extractHandoffTitle(""), null);
  });

  it("caps an absurdly long heading", () => {
    const long = "x".repeat(500);
    const title = extractHandoffTitle(`# ${long}`);
    assert.equal(title?.length, 200);
  });
});

describe("writeHandoffAndSuspend: name enrichment from the handoff title", () => {
  it("enriches the default name with the handoff's H1 title", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    assert.equal(session.name_is_custom, 0);

    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "# Migrated the sync engine\n\nDetails...",
    );
    assert.equal(suspended.name, "Migrated the sync engine");
  });

  it("leaves the name alone when the handoff has no H1 title", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "no heading here",
    );
    assert.equal(suspended.name, session.name);
  });

  it("never overwrites a name the user has explicitly renamed", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const renamed = await renameSession(shared.db, "U1", session.id, "My custom title");
    assert.equal(renamed.name_is_custom, 1);

    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "# Would-be enriched title\n\nbody",
    );
    assert.equal(suspended.name, "My custom title");
  });
});

describe("getResumeInfo: hash-change surfacing", () => {
  it("handoffChanged is false right after suspend (nothing edited)", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "unedited content",
    );
    const info = await getResumeInfo(suspended, mirrorRoot);
    assert.equal(info.handoffChanged, false);
    assert.equal(info.currentHandoffHash, info.storedHandoffHash);
  });

  it("handoffChanged is true when the file was edited after suspend", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended, handoffPath } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "original content",
    );
    // A human (or another agent) edits the handoff on disk after suspend --
    // a legitimate steering channel per the spec, which must be visible.
    await writeFile(join(mirrorRoot, handoffPath), "edited content", "utf8");

    const info = await getResumeInfo(suspended, mirrorRoot);
    assert.equal(info.handoffChanged, true);
    assert.equal(info.currentHandoffHash, sha256("edited content"));
    assert.notEqual(info.currentHandoffHash, info.storedHandoffHash);
  });

  it("handoffChanged is true when the file is now missing entirely", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended, handoffPath } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "will be deleted",
    );
    await rm(join(mirrorRoot, handoffPath));

    const info = await getResumeInfo(suspended, mirrorRoot);
    assert.equal(info.currentHandoffHash, null);
    assert.equal(info.handoffChanged, true);
  });

  it("degrades gracefully (currentHandoffHash null) when there is no mirror on this machine", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "some content",
    );
    const info = await getResumeInfo(suspended, null);
    assert.equal(info.currentHandoffHash, null);
    assert.equal(info.conversationResumable, false);
  });

  it("#204: a missing mirror is 'unknown', not 'changed' -- handoffCheckable false and handoffChanged false", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "some content",
    );
    const info = await getResumeInfo(suspended, null);
    assert.equal(info.handoffCheckable, false);
    assert.equal(info.handoffChanged, false);
  });

  it("#204: handoffCheckable is true when a mirror exists, whether or not the handoff changed", async () => {
    const session = await createSession(shared.db, "U1", {
      node_id: shared.nodeId,
      session_type: "interactive_task",
    });
    const { session: suspended } = await writeHandoffAndSuspend(
      shared.db,
      "U1",
      { id: session.id, nodeId: shared.nodeId, mirrorRoot },
      "unedited",
    );
    const info = await getResumeInfo(suspended, mirrorRoot);
    assert.equal(info.handoffCheckable, true);
    assert.equal(info.handoffChanged, false);
  });
});

describe("checkConversationResumable: expired-conversation degradation to handoff path", () => {
  it("false for any non-Claude CLI, even with a real conversation id and cwd", async () => {
    assert.equal(await checkConversationResumable("codex", "some-id", "/tmp/x"), false);
    assert.equal(await checkConversationResumable(null, "some-id", "/tmp/x"), false);
  });

  it("false when agent_session_id or cwd is missing", async () => {
    assert.equal(await checkConversationResumable("claude", null, "/tmp/x"), false);
    assert.equal(await checkConversationResumable("claude", "some-id", null), false);
  });

  it("false (degrades to handoff-resume) when the conversation transcript does not exist", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "portuni-fakehome-"));
    try {
      const resumable = await checkConversationResumable("claude", "missing-conv", "/some/cwd", fakeHome);
      assert.equal(resumable, false);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("true when the conversation transcript exists at the expected path", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "portuni-fakehome-"));
    try {
      const cwd = "/Users/test/mirrors/some-project";
      const projectDir = join(fakeHome, ".claude", "projects", claudeProjectSlug(cwd));
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "conv-123.jsonl"), "{}\n", "utf8");

      const resumable = await checkConversationResumable("claude", "conv-123", cwd, fakeHome);
      assert.equal(resumable, true);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("#204: a configDir override (profile CLAUDE_CONFIG_DIR) replaces the default <homeDir>/.claude location", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "portuni-fakehome-"));
    const profileConfigDir = await mkdtemp(join(tmpdir(), "portuni-profile-config-"));
    try {
      const cwd = "/Users/test/mirrors/some-project";
      // Nothing under the default location -- only under the profile's dir.
      const profileProjectDir = join(profileConfigDir, "projects", claudeProjectSlug(cwd));
      await mkdir(profileProjectDir, { recursive: true });
      await writeFile(join(profileProjectDir, "conv-profiled.jsonl"), "{}\n", "utf8");

      const withoutConfigDir = await checkConversationResumable("claude", "conv-profiled", cwd, fakeHome);
      assert.equal(withoutConfigDir, false, "not found at the default location");

      const withConfigDir = await checkConversationResumable(
        "claude",
        "conv-profiled",
        cwd,
        fakeHome,
        profileConfigDir,
      );
      assert.equal(withConfigDir, true, "found once the profile's config dir is checked");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
      await rm(profileConfigDir, { recursive: true, force: true });
    }
  });

  it("getResumeInfo surfaces conversationResumable: true end to end when the transcript exists", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "portuni-fakehome-"));
    try {
      const session = await createSession(shared.db, "U1", {
        node_id: shared.nodeId,
        session_type: "interactive_task",
      });
      const { session: suspended } = await writeHandoffAndSuspend(
        shared.db,
        "U1",
        { id: session.id, nodeId: shared.nodeId, mirrorRoot },
        "content",
        "conv-live",
      );
      const projectDir = join(fakeHome, ".claude", "projects", claudeProjectSlug(mirrorRoot));
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "conv-live.jsonl"), "{}\n", "utf8");

      // cli is null on this session (not yet tracked by createSession's
      // input in this test) -- conversationResumable is always false
      // without it, matching "Claude first" / degrade-safe-by-default.
      const infoNoCle = await getResumeInfo(suspended, mirrorRoot, { homeDir: fakeHome });
      assert.equal(infoNoCle.conversationResumable, false);

      const withCli = { ...suspended, cli: "claude" };
      const info = await getResumeInfo(withCli, mirrorRoot, { homeDir: fakeHome });
      assert.equal(info.conversationResumable, true);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});

// The messages section has two shapes: the preview a handoff file carries
// (Předat, Pokračovat v nové session: the last few messages, first line
// each) and the transcript a resume without the CLI conversation hands the
// agent (Digital Support 1218987479165349: the preview kept only the
// subject line of a drafted e-mail, and the agent continued without its
// body).
describe("buildRunSummaryContent: preview vs. transcript", () => {
  const multiLine = "Subject: Team update\nHello team,\nThis is the approved email body.";
  const base = {
    nodeName: null,
    sessionName: "Thread",
    reason: "run_ended" as const,
    writeSet: [],
    readSet: [],
    lastActiveAt: "2026-09-26 08:05:00",
  };
  const user = (text: string) => ({ kind: "user_message", payload: { text, source: "chat" } });
  const agent = (text: string) => ({ kind: "assistant_message", payload: { text } });

  it("the preview keeps the first line of each of the last messages, as the handoff file always did", () => {
    const out = buildRunSummaryContent({ ...base, events: [user(multiLine), agent("Draft ready.")] });
    assert.match(out, /^## Recent messages\n- \*\*User:\*\* Subject: Team update\n- \*\*Agent:\*\* Draft ready\.$/m);
    assert.doesNotMatch(out, /approved email body/);
  });

  it("the transcript keeps every message whole, newlines included, and more than the preview's six", () => {
    const events = [
      ...Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? user(`message ${i + 1}`) : agent(`answer ${i + 1}`))),
      agent("Draft ready."),
      user(multiLine),
    ];
    const out = buildRunSummaryContent({ ...base, events, messages: "transcript" });
    assert.ok(out.includes(`**User:**\n${multiLine}`), "the whole multi-line message, not its first line");
    assert.match(out, /^## Conversation$/m);
    assert.doesNotMatch(out, /## Recent messages/);
    assert.match(out, /message 1/, "the oldest message is still there: no MAX_SUMMARY_MESSAGES window");
    assert.ok(out.indexOf("message 1") < out.indexOf("Draft ready."), "oldest first");
    assert.doesNotMatch(out, /left out/);
  });

  it("the transcript drops the oldest messages whole once it would pass the cap, and says how many", () => {
    const big = "x".repeat(Math.floor(MAX_TRANSCRIPT_BYTES * 0.6));
    const events = [user(big), agent("the middle answer"), user(big), agent("the latest answer")];
    const out = buildRunSummaryContent({ ...base, events, messages: "transcript" });
    assert.ok(Buffer.byteLength(out, "utf8") < MAX_TRANSCRIPT_BYTES + 4096, "bounded by the cap plus the headings");
    assert.equal(out.split(big).length - 1, 1, "one of the two big messages fits, the older one is gone");
    assert.match(out, /the middle answer/);
    assert.match(out, /the latest answer/);
    assert.match(out, /Earlier messages left out to fit the 1 MB cap: 1/);
  });

  it("a slash command's output is no agent message", () => {
    const command = { kind: "assistant_message", payload: { text: "Total cost: $0", command: { name: "usage" } } };
    const out = buildRunSummaryContent({ ...base, events: [user("/usage"), command, agent("Done.")] });
    assert.equal(out.includes("Total cost"), false);
    assert.match(out, /\*\*Agent:\*\* Done\./);
  });

  it("the transcript in Czech", () => {
    const out = buildRunSummaryContent({ ...base, events: [user(multiLine)], messages: "transcript", locale: "cs" });
    assert.match(out, /^## Konverzace$/m);
    assert.ok(out.includes(`**Uživatel:**\n${multiLine}`));
  });
});
