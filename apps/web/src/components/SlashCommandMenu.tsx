// The composer's / menu (docs/architecture/task-surface-web.md, "The /
// menu"): the rows lib/slash-menu.ts chose, grouped, with one highlighted.
// The keyboard stays in the composer's textarea; this only renders and
// takes a click.

import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { SlashMenuItem } from "../lib/slash-menu";

export function SlashCommandMenu({
  items,
  highlighted,
  loading,
  onChoose,
  onHighlight,
}: {
  items: readonly SlashMenuItem[];
  highlighted: number;
  loading: boolean;
  onChoose: (item: SlashMenuItem) => void;
  onHighlight: (index: number) => void;
}) {
  const { t } = useTranslation("chat");
  const groupLabel = (group: SlashMenuItem["group"]): string =>
    group === "portuni"
      ? t(($) => $.slash_menu.group.portuni)
      : group === "command"
        ? t(($) => $.slash_menu.group.command)
        : t(($) => $.slash_menu.group.skill);
  return (
    <div
      role="listbox"
      aria-label={t(($) => $.slash_menu.label)}
      className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-72 overflow-y-auto rounded-md border border-[var(--color-border-strong)] bg-[var(--color-surface)] py-1 text-[12.5px] shadow-lg"
    >
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {(index === 0 || items[index - 1].group !== item.group) && (
            <div className="px-3 pt-1.5 pb-0.5 text-[11px] font-medium text-[var(--color-text-dim)]">{groupLabel(item.group)}</div>
          )}
          <div
            role="option"
            tabIndex={-1}
            aria-selected={index === highlighted}
            // The textarea keeps the focus: a mousedown here would take it.
            onMouseDown={(e) => {
              e.preventDefault();
              onChoose(item);
            }}
            onMouseEnter={() => onHighlight(index)}
            className={`flex cursor-pointer items-baseline gap-2 px-3 py-1 ${
              index === highlighted ? "bg-[var(--color-accent-soft)] text-[var(--color-text)]" : "text-[var(--color-text-muted)]"
            }`}
          >
            {item.group === "portuni" ? (
              <span className="shrink-0">{item.label}</span>
            ) : (
              <>
                <span className="shrink-0 font-mono text-[var(--color-text)]" translate="no">
                  {`/${item.command.name}`}
                </span>
                {item.command.argument_hint && (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--color-text-dim)]" translate="no">
                    {item.command.argument_hint}
                  </span>
                )}
                <span className="truncate text-[var(--color-text-dim)]" translate="no">
                  {item.command.description}
                </span>
              </>
            )}
          </div>
        </Fragment>
      ))}
      {items.length === 0 && (
        <div className="px-3 py-1.5 text-[var(--color-text-dim)]">
          {loading ? t(($) => $.slash_menu.loading) : t(($) => $.slash_menu.empty)}
        </div>
      )}
      {items.length > 0 && loading && (
        <div className="px-3 py-1 text-[11px] text-[var(--color-text-dim)]">{t(($) => $.slash_menu.loading)}</div>
      )}
    </div>
  );
}
