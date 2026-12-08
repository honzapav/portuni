import { z } from "zod";
import { ulid } from "ulid";
import { getDb, type InValue } from "../../infra/db.js";
import { logAudit } from "../../infra/audit.js";
import { EVENT_TYPES, EVENT_STATUSES } from "../../infra/schema.js";
import { EventRow } from "../../shared/types.js";
import {
  EventNotFoundError,
  InvalidEventUpdateError,
  supersedeEventInternal,
  updateEventInternal,
  type UpdateEventResult,
} from "../../domain/events.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { guardListScope } from "../list-scope-gate.js";
import { nodeVisibleTo, filterVisibleNodeIds } from "../../auth/node-access.js";
import { guardNodeWrite } from "../write-gate.js";
import type { SessionCtx } from "../server.js";

export function registerEventTools(server: McpServer, ctx: SessionCtx): void {
  const { scope } = ctx;
  server.tool(
    "portuni_log",
    "Log a time-ordered knowledge event to a node. Log substantive knowledge — real decisions, discoveries, blockers, milestones. Skip operational chatter (mirror moves, file renames, tool actions, narration of recent steps). Events are organizational memory, not an activity log.",
    {
      node_id: z.string().describe("Node ID (ULID) to attach the event to"),
      type: z.enum(EVENT_TYPES).describe("Event type: decision, discovery, blocker, reference, milestone, note, or change"),
      content: z.string().describe("Event content / description"),
      meta: z.record(z.string(), z.unknown()).optional().describe("Optional structured metadata"),
      refs: z.array(z.string()).optional().describe("Optional array of reference IDs (other events, external)"),
      task_ref: z.string().optional().describe("Optional task reference (e.g. TASK-42)"),
      created_at: z.string().optional().describe("Optional event date/time as an ISO string (e.g. 2024-01-15 or 2024-01-15T10:30:00Z); defaults to now. Use this to log an event retroactively — do NOT put the date in `meta`, since created_at is what drives ordering and display."),
    },
    async (args) => {
      const db = getDb();

      // Verify node exists and is visible
      const nodeCheck = await db.execute({
        sql: "SELECT id FROM nodes WHERE id = ?",
        args: [args.node_id],
      });
      if (nodeCheck.rows.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Error: node ${args.node_id} not found` }],
          isError: true,
        };
      }
      if (!(await nodeVisibleTo(db, ctx.identity, args.node_id))) {
        return {
          content: [{ type: "text" as const, text: `Error: node ${args.node_id} not found` }],
          isError: true,
        };
      }
      const logWriteGuard = await guardNodeWrite(scope, args.node_id, ctx.elicit);
      if (logWriteGuard.kind === "error") return logWriteGuard.response;

      // B5: Validate refs -- warn (not error) if any referenced event is missing.
      let refsWarning: string | null = null;
      if (args.refs && args.refs.length > 0) {
        const ph = args.refs.map(() => "?").join(",");
        const found = await db.execute({
          sql: `SELECT id FROM events WHERE id IN (${ph})`,
          args: args.refs,
        });
        const foundIds = new Set(found.rows.map((r) => r.id as string));
        const missing = args.refs.filter((r) => !foundIds.has(r));
        if (missing.length > 0) {
          refsWarning = `Warning: ${missing.length} referenced event(s) not found: ${missing.join(", ")}. Orphan refs may occur from deleted events.`;
        }
      }

      const id = ulid();
      // loggedAt is the immutable technical timestamp (always the real now);
      // createdAt is the event date, which defaults to now but can be set
      // retroactively. Normalize createdAt to ISO so the stored format matches
      // `new Date().toISOString()` (the web DatePicker and grouping slice this
      // string positionally).
      const loggedAt = new Date().toISOString();
      let createdAt = loggedAt;
      if (args.created_at !== undefined) {
        const parsed = new Date(args.created_at);
        if (Number.isNaN(parsed.getTime())) {
          return {
            content: [{ type: "text" as const, text: "Error: invalid created_at; expected ISO datetime (e.g. 2024-01-15 or 2024-01-15T10:30:00Z)" }],
            isError: true,
          };
        }
        createdAt = parsed.toISOString();
      }

      await db.execute({
        sql: `INSERT INTO events (id, node_id, type, content, meta, status, refs, task_ref, created_by, created_at, logged_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id,
          args.node_id,
          args.type,
          args.content,
          args.meta ? JSON.stringify(args.meta) : null,
          "active",
          args.refs ? JSON.stringify(args.refs) : null,
          args.task_ref ?? null,
          ctx.identity.userId,
          createdAt,
          loggedAt,
        ],
      });

      await logAudit(ctx.identity.userId, "log_event", "event", id, {
        node_id: args.node_id,
        type: args.type,
      });

      const result: Record<string, unknown> = {
        id,
        node_id: args.node_id,
        type: args.type,
        status: "active",
      };
      if (refsWarning) result.warning = refsWarning;

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result),
          },
        ],
      };
    },
  );

  server.tool(
    "portuni_resolve",
    "Resolve an active event — use when a question is answered, a blocker is unblocked, or a decision is finalized. Merges optional resolution text into the event's meta. Only active events can be resolved.",
    {
      event_id: z.string().describe("Event ID (ULID) to resolve"),
      resolution: z.string().optional().describe("Optional resolution text"),
    },
    async (args) => {
      const db = getDb();

      const existing = await db.execute({
        sql: "SELECT * FROM events WHERE id = ?",
        args: [args.event_id],
      });
      if (existing.rows.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
          isError: true,
        };
      }

      const row = EventRow.parse(existing.rows[0]);
      // Group-visibility: if the event's node is hidden, deny as not-found.
      if (!(await nodeVisibleTo(db, ctx.identity, row.node_id))) {
        return {
          content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
          isError: true,
        };
      }
      const resolveWriteGuard = await guardNodeWrite(scope, row.node_id, ctx.elicit);
      if (resolveWriteGuard.kind === "error") return resolveWriteGuard.response;
      if (row.status !== "active") {
        return {
          content: [{ type: "text" as const, text: `Error: event ${args.event_id} is not active (status: ${row.status})` }],
          isError: true,
        };
      }

      // Merge resolution into existing meta
      const parsedMeta: unknown = row.meta ? JSON.parse(row.meta) : {};
      const existingMeta: Record<string, unknown> =
        parsedMeta !== null && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)
          ? { ...parsedMeta }
          : {};
      if (args.resolution !== undefined) {
        existingMeta.resolution = args.resolution;
      }

      await db.execute({
        sql: "UPDATE events SET status = ?, meta = ? WHERE id = ?",
        args: ["resolved", JSON.stringify(existingMeta), args.event_id],
      });

      await logAudit(ctx.identity.userId, "resolve_event", "event", args.event_id, {
        resolution: args.resolution ?? null,
        node_id: row.node_id,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ id: args.event_id, status: "resolved" }),
          },
        ],
      };
    },
  );

  server.tool(
    "portuni_supersede",
    "Replace an event with a corrected or updated version — use when an event's content needs to change after it was logged. The old event is marked superseded and the new one references it (refs=[old_event_id]). Prefer this over delete-then-create so the history chain stays intact. For a correction of form that history need not keep (typo, shorter wording, wrong date), use portuni_update_event instead.",
    {
      event_id: z.string().describe("Event ID (ULID) to supersede"),
      new_content: z.string().describe("Content for the replacement event"),
      meta: z.record(z.string(), z.unknown()).optional().describe("Optional new metadata (replaces old meta if provided)"),
    },
    async (args) => {
      const db = getDb();

      // Group-visibility: resolve the event's node first and deny (as
      // not-found) before any mutation if the identity cannot see it.
      const existing = await db.execute({
        sql: "SELECT node_id FROM events WHERE id = ?",
        args: [args.event_id],
      });
      if (existing.rows.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
          isError: true,
        };
      }
      const oldRow = EventRow.pick({ node_id: true }).parse(existing.rows[0]);
      if (!(await nodeVisibleTo(db, ctx.identity, oldRow.node_id))) {
        return {
          content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
          isError: true,
        };
      }
      const supersedeWriteGuard = await guardNodeWrite(scope, oldRow.node_id, ctx.elicit);
      if (supersedeWriteGuard.kind === "error") return supersedeWriteGuard.response;

      let result: Awaited<ReturnType<typeof supersedeEventInternal>>;
      try {
        result = await supersedeEventInternal(db, ctx.identity.userId, {
          eventId: args.event_id,
          newContent: args.new_content,
          meta: args.meta,
        });
      } catch (e) {
        if (e instanceof EventNotFoundError) {
          return {
            content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
            isError: true,
          };
        }
        throw e;
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ ...result, status: "active" }),
          },
        ],
      };
    },
  );

  server.tool(
    "portuni_update_event",
    "Edit an existing event in place: same id, same node, same logged_at. Use it for corrections of form that history does not need to keep -- a typo, a shorter or clearer wording, a wrong type or date, missing meta or refs -- and to change status (e.g. archive an event, or bring a superseded/archived one back to active). When the substance changes (a decision was revised, a fact turned out differently) use portuni_supersede instead, so the history chain records both versions. Pass only the fields to change; meta, refs and task_ref replace the stored value (null clears it).",
    {
      event_id: z.string().describe("Event ID (ULID) to edit"),
      content: z.string().optional().describe("New content (must not be empty)"),
      type: z.enum(EVENT_TYPES).optional().describe("New event type"),
      status: z.enum(EVENT_STATUSES).optional().describe("New status: active, resolved, superseded or archived"),
      created_at: z.string().optional().describe("New event date/time as an ISO string (e.g. 2024-01-15 or 2024-01-15T10:30:00Z)"),
      meta: z.record(z.string(), z.unknown()).nullable().optional().describe("New metadata; replaces the stored meta, null clears it"),
      refs: z.array(z.string()).nullable().optional().describe("New reference IDs; replaces the stored refs, null clears them"),
      task_ref: z.string().nullable().optional().describe("New task reference; null clears it"),
    },
    async (args) => {
      const db = getDb();

      // Group-visibility first: a hidden event answers not-found before any
      // gate or mutation, same as resolve and supersede.
      const existing = await db.execute({
        sql: "SELECT node_id FROM events WHERE id = ?",
        args: [args.event_id],
      });
      const notFound = {
        content: [{ type: "text" as const, text: `Error: event ${args.event_id} not found` }],
        isError: true,
      };
      if (existing.rows.length === 0) return notFound;
      const { node_id: nodeId } = EventRow.pick({ node_id: true }).parse(existing.rows[0]);
      if (!(await nodeVisibleTo(db, ctx.identity, nodeId))) return notFound;
      const updateWriteGuard = await guardNodeWrite(scope, nodeId, ctx.elicit);
      if (updateWriteGuard.kind === "error") return updateWriteGuard.response;

      let result: UpdateEventResult;
      try {
        result = await updateEventInternal(db, ctx.identity.userId, args.event_id, {
          content: args.content,
          type: args.type,
          status: args.status,
          createdAt: args.created_at,
          meta: args.meta,
          refs: args.refs,
          taskRef: args.task_ref,
        });
      } catch (e) {
        if (e instanceof EventNotFoundError) return notFound;
        if (e instanceof InvalidEventUpdateError) {
          return {
            content: [{ type: "text" as const, text: `Error: ${e.message}` }],
            isError: true,
          };
        }
        throw e;
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    },
  );

  server.tool(
    "portuni_list_events",
    "List events from the knowledge graph, optionally filtered by node, type, status, or time range. Returns up to 100 events by default (newest first); pass `limit` to override. With node_id the node must be in session scope; without node_id results are restricted to the current session scope set (empty scope means an empty result), except for connector (interactive_chat) sessions, which have no scope set and see every event on nodes visible to them — see portuni://scope-rules.",
    {
      node_id: z.string().optional().describe("Filter by node ID"),
      type: z.enum(EVENT_TYPES).optional().describe("Filter by event type"),
      status: z.enum(EVENT_STATUSES).optional().describe("Filter by status (active, resolved, superseded, archived)"),
      since: z.string().optional().describe("Filter events created after this ISO datetime"),
      limit: z.number().int().min(1).max(500).optional().describe("Max rows to return (default 100, hard cap 500)"),
    },
    async (args) => {
      const db = getDb();

      const gate = await guardListScope(
        db,
        scope,
        args.node_id,
        ctx.identity.userId,
        ctx.identity,
        ctx.elicit,
      );
      if (gate.kind === "error") return gate.response;

      const conditions: string[] = [];
      const values: InValue[] = [];

      if (args.node_id !== undefined) {
        conditions.push("e.node_id = ?");
        values.push(args.node_id);
      } else if (scope.sessionType === "interactive_chat") {
        // interactive_chat has no in-memory scope set to restrict to (read
        // scope = permissions): fall through with no node filter, and rely
        // on the group-visibility filter below, same as global list_nodes.
      } else {
        // No node filter: restrict to the in-memory scope set so unrelated
        // nodes aren't surfaced as a side channel through cross-cutting
        // filters.
        const inScope = scope.list();
        if (inScope.length === 0) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify([], null, 2) }],
          };
        }
        const placeholders = inScope.map(() => "?").join(",");
        conditions.push(`e.node_id IN (${placeholders})`);
        values.push(...inScope);
      }
      if (args.type !== undefined) {
        conditions.push("e.type = ?");
        values.push(args.type);
      }
      if (args.status !== undefined) {
        conditions.push("e.status = ?");
        values.push(args.status);
      }
      if (args.since !== undefined) {
        conditions.push("e.created_at >= ?");
        values.push(args.since);
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const limit = args.limit ?? 100;

      const result = await db.execute({
        sql: `SELECT e.id, e.node_id, n.name as node_name, e.type, e.content, e.meta, e.status, e.refs, e.task_ref, e.created_at, e.logged_at
              FROM events e
              JOIN nodes n ON e.node_id = n.id
              ${where}
              ORDER BY e.created_at DESC
              LIMIT ?`,
        args: [...values, limit],
      });

      const allEvents = result.rows.map((row): Record<string, unknown> & { node_id: string } => ({
        id: row.id,
        node_id: row.node_id as string,
        node_name: row.node_name,
        type: row.type,
        content: row.content,
        meta: row.meta ? JSON.parse(row.meta as string) : null,
        status: row.status,
        refs: row.refs ? JSON.parse(row.refs as string) : null,
        task_ref: row.task_ref,
        created_at: row.created_at,
        logged_at: row.logged_at,
      }));

      // Filter by group visibility: drop events from hidden nodes.
      const eventNodeIds = [...new Set(allEvents.map((e) => e.node_id))];
      const visibleNodeSet = await filterVisibleNodeIds(db, ctx.identity, eventNodeIds);
      const events = allEvents.filter((e) => visibleNodeSet.has(e.node_id));

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(events, null, 2),
          },
        ],
      };
    },
  );
}
