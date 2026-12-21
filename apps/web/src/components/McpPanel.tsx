// The thread's MCP server panel, opened from the thread header: the servers
// the thread's runner loads, where each comes from and its state, with
// Reconnect, Turn off/on (the live run) and Sign in (also a thread that is
// not running). The list is read once each time the panel opens and on
// "Check again", never on a timer: without a live run the runner checks
// every server by connecting to it. Only a sign-in in progress is followed,
// through `?part=login`, which the device answers from its own memory:
// it asks neither the runner nor central (lib/poll-policy.ts).

import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { fetchSessionMcp, postSessionMcp } from "../api";
import { displayError } from "../errors";
import { mcpLoginView, mcpPanelView } from "../lib/mcp-panel";
import { mcpLoginFollowDelay } from "../lib/poll-policy";
import { rateLimitedUntil } from "../lib/rate-limit-cooldown";
import type { SessionMcpAction, SessionMcpInfo, SessionMcpLoginInfo } from "../types";

const TONE_CLASS = {
  ok: "text-[var(--color-status-active)]",
  warn: "text-[var(--color-node-process)]",
  error: "text-[var(--color-danger)]",
  muted: "text-muted-foreground",
} as const;

export function McpPanel({
  sessionId,
  open,
  onContinue,
}: {
  sessionId: string;
  open: boolean;
  // Pokračovat v nové session, offered after a sign-in the running process
  // cannot take over; absent where the thread cannot continue here.
  onContinue?: () => void;
}) {
  const { t } = useTranslation("chat");
  const [info, setInfo] = useState<SessionMcpInfo | null>(null);
  const [login, setLogin] = useState<SessionMcpLoginInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);

  const load = useCallback(() => setGeneration((g) => g + 1), []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchSessionMcp(sessionId).then(
      (next) => {
        if (cancelled) return;
        setInfo(next);
        setLogin(next.login);
        setLoading(false);
      },
      (e: unknown) => {
        if (cancelled) return;
        setError(displayError(e));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, generation]);

  const loginRunning = login?.state === "running";
  useEffect(() => {
    if (!open || !loginRunning) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const follow = () => {
      const delay = mcpLoginFollowDelay({ failures, rateLimitedUntil: rateLimitedUntil(), now: Date.now() });
      timer = setTimeout(() => {
        fetchSessionMcp(sessionId, "login").then(
          (next) => {
            if (cancelled) return;
            failures = 0;
            setLogin(next.login);
            if (next.login?.state === "running") follow();
            else load();
          },
          () => {
            if (cancelled) return;
            failures += 1;
            follow();
          },
        );
      }, delay);
    };
    follow();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [open, loginRunning, sessionId, load]);

  const act = async (action: SessionMcpAction, server?: string) => {
    setPending(`${action}:${server ?? ""}`);
    setError(null);
    try {
      const next = await postSessionMcp(sessionId, action, server);
      setLogin(next.login);
      if (next.source !== "skipped") setInfo(next);
    } catch (e) {
      setError(displayError(e));
    } finally {
      setPending(null);
    }
  };

  const view = info ? mcpPanelView(info, loginRunning, t) : null;
  const loginView = mcpLoginView(login, t);

  return (
    <div className="divide-y text-xs">
      <div className="flex items-center justify-between gap-2 p-3">
        <p className="font-medium">{t(($) => $.mcp.title)}</p>
        <Button variant="ghost" size="xs" onClick={load} disabled={loading}>
          {t(($) => $.mcp.refresh)}
        </Button>
      </div>
      {loginView && (
        <section className="space-y-1.5 p-3">
          <p className={TONE_CLASS[loginView.tone]}>{loginView.text}</p>
          <div className="flex gap-1.5">
            {loginView.running && (
              <Button variant="outline" size="xs" onClick={() => void act("cancel_login")} disabled={pending !== null}>
                {t(($) => $.mcp.action.cancel_login)}
              </Button>
            )}
            {loginView.offerNewSession && onContinue && (
              <Button variant="outline" size="xs" onClick={onContinue}>
                {t(($) => $.header.continue)}
              </Button>
            )}
          </div>
        </section>
      )}
      <section className="space-y-2 p-3">
        {loading && !info && <p className="text-muted-foreground">{t(($) => $.mcp.loading)}</p>}
        {error && <p className="text-[var(--color-danger)]">{t(($) => $.mcp.failed, { error })}</p>}
        {view?.note && <p className="text-muted-foreground">{view.note}</p>}
        {view?.rows.map((row) => (
          <div key={row.name} className="space-y-1">
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate" title={row.name}>
                {row.name}
                <span className="ml-1.5 text-muted-foreground">{row.origin}</span>
              </span>
              <span className={`shrink-0 ${TONE_CLASS[row.tone]}`}>{row.status}</span>
            </div>
            {row.managed && <p className="text-muted-foreground">{t(($) => $.mcp.managed)}</p>}
            {row.error && <p className="break-words text-muted-foreground">{row.error}</p>}
            {row.actions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {row.actions.map(({ action, label }) => (
                  <Button
                    key={action}
                    variant="outline"
                    size="xs"
                    disabled={pending !== null || loading}
                    onClick={() => void act(action, row.name)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        ))}
        {view?.togglesLive && view.rows.some((r) => !r.managed) && (
          <p className="text-muted-foreground">{t(($) => $.mcp.toggle_note)}</p>
        )}
      </section>
    </div>
  );
}
