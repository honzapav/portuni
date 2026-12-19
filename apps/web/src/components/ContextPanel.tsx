// The context ring's panel, opened by a click on the ring: the live run's
// context by category and the account's plan limits. Two requests each
// time it opens, one per half, nothing while closed: the numbers are a
// snapshot the reader asked for, not a live view, and a limits probe that
// takes seconds never holds back the breakdown. The header line is the
// ring's own (ContextContentHeader), so the last known numbers show even
// when a request fails.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Progress } from "@/components/ui/progress";
import { ContextContentHeader } from "@/components/ai-elements/context";
import { fetchSessionContext } from "../api";
import { displayError } from "../errors";
import { contextPanelView } from "../lib/context-panel";
import { useLocale } from "../lib/use-locale";
import type { SessionContextInfo, SessionContextPart } from "../types";

type Half = { info: SessionContextInfo } | { error: string };

function useContextHalf(sessionId: string, open: boolean, part: SessionContextPart): Half | null {
  const [loaded, setLoaded] = useState<{ sessionId: string; half: Half } | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoaded(null);
    fetchSessionContext(sessionId, part).then(
      (info) => {
        if (!cancelled) setLoaded({ sessionId, half: { info } });
      },
      (e: unknown) => {
        if (!cancelled) setLoaded({ sessionId, half: { error: displayError(e) } });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, part]);
  return loaded && loaded.sessionId === sessionId ? loaded.half : null;
}

export function ContextPanel({ sessionId, open }: { sessionId: string; open: boolean }) {
  const { t } = useTranslation("chat");
  const locale = useLocale();
  const breakdownHalf = useContextHalf(sessionId, open, "breakdown");
  const limitsHalf = useContextHalf(sessionId, open, "limits");

  const breakdown = breakdownHalf && "info" in breakdownHalf ? contextPanelView(breakdownHalf.info, locale, t) : null;
  const limits = limitsHalf && "info" in limitsHalf ? contextPanelView(limitsHalf.info, locale, t) : null;
  const limitsNote = limitsHalf && "error" in limitsHalf ? t(($) => $.context.limits.failed) : limits?.limitsNote;

  return (
    <div className="divide-y text-xs">
      <ContextContentHeader />
      <section className="space-y-1.5 p-3">
        <p className="font-medium">{t(($) => $.context.breakdown.title)}</p>
        {breakdownHalf === null && <p className="text-muted-foreground">{t(($) => $.context.panel.loading)}</p>}
        {breakdownHalf && "error" in breakdownHalf && (
          <p className="text-muted-foreground">{t(($) => $.context.panel.failed, { error: breakdownHalf.error })}</p>
        )}
        {breakdown?.breakdownNote && <p className="text-muted-foreground">{breakdown.breakdownNote}</p>}
        {breakdown?.categories?.map((c) => (
          <div key={c.key} className="flex items-center justify-between gap-3">
            <span className={c.kind === "used" ? "" : "text-muted-foreground"}>{c.label}</span>
            <span className="font-mono">{c.tokens}</span>
          </div>
        ))}
      </section>
      {(limitsHalf === null || limits?.limits || limitsNote) && (
        <section className="space-y-2 p-3">
          <p className="font-medium">{t(($) => $.context.limits.title)}</p>
          {limitsHalf === null && <p className="text-muted-foreground">{t(($) => $.context.panel.loading)}</p>}
          {limitsNote && <p className="text-muted-foreground">{limitsNote}</p>}
          {limits?.limits?.map((w) => (
            <div key={w.id} className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <span>{w.label}</span>
                {w.percent && <span className="font-mono">{w.percent}</span>}
              </div>
              {w.fraction !== null && <Progress className="h-1 bg-muted" value={w.fraction * 100} />}
              {w.resets && <p className="text-muted-foreground">{w.resets}</p>}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
