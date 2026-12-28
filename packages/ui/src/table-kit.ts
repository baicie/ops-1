import type { Locale } from '@opsweave/platform-client/core/messages';
import { ageMessage } from '@opsweave/platform-client/age';
import { IDENTITY_MANY_ROWS, identityDisambiguator } from '@opsweave/platform-client/identity';

// ONE breakpoint for the record layout. V5 shipped two: these constants stacked the table at
// 760px while the card CSS in styles.css started at 768px, so 761-768px rendered a table that
// was already display:block with none of the label styling - a column-less stack of bare
// values. 768px now, in both files.
export const RECORD_BREAKPOINT = 768;
export const stackTable = 'max-[768px]:block';
export const stackHead = 'max-[768px]:hidden';
export const stackBody = 'max-[768px]:block';
// py-1.5, not py-2.5: §2.5's card is 12 padding + 20 identity + 8 gap + 3 x 22 facts + 12
// padding + 12 slack - 12 of padding in total, so 6 a side. 10px a side spent the slack the
// three facts needed (measured 142.6 on /admin/jobs). relative: the menu rides the identity line.
export const stackRow = 'max-[768px]:relative max-[768px]:flex max-[768px]:flex-col max-[768px]:px-1 max-[768px]:py-1.5';

/**
 * Column width strategy for the desktop table (table-spec §2.2): the identity earns the
 * spare width, every short fact column shrinks to its content. Auto layout without these
 * classes handed a 500px column to "发生时间" and left the event text at 685px on a 1920
 * screen. `w-full` + `w-px` is the standard auto-layout trick: the grow column absorbs the
 * remainder, a fit column is only as wide as its narrowest unbreakable line.
 */
export const colGrow = 'min-[769px]:w-full';
export const colFit = 'min-[769px]:w-px min-[769px]:min-w-[7rem] min-[769px]:whitespace-nowrap';
/** A time column: wide enough for "刚刚 22:33:59", never allowed to wrap into a vertical stack. */
export const colTime = 'min-[769px]:w-px min-[769px]:min-w-[10rem] min-[769px]:whitespace-nowrap min-[769px]:text-right min-[769px]:tabular-nums';
/** A short numeric fact: revision, replica count, generation. Right-aligned and tabular. */
export const colNum = 'min-[769px]:w-px min-[769px]:min-w-[4.5rem] min-[769px]:whitespace-nowrap min-[769px]:text-right min-[769px]:tabular-nums';
export const colNum6 = 'min-[769px]:w-px min-[769px]:min-w-[6rem] min-[769px]:whitespace-nowrap min-[769px]:text-right min-[769px]:tabular-nums';
/** A fact column whose content is wider than a word (digest, resource sample). */
export const colWide = 'min-[769px]:w-px min-[769px]:min-w-[16rem] min-[769px]:whitespace-nowrap';

/**
 * §2.5 at 390: the card is TWO lines, not five.
 *
 * The five-value card measured 144.6px per row on /admin/jobs (14 rows, 2568px of list, 2.5 rows
 * to a phone screen): the identity line and its qualifier on the left, three label|value rows on
 * the right, and ~150px of nothing between them. The same five values fit on two lines because
 * they are five short values, not a grid:
 *
 *   host-metrics · e273                             ✓ Succeeded  ⌄
 *   r9 · Attempts 1/3 · 64 ms · 1d ago
 *
 * Nothing is deleted to get there. The row is a flex line that wraps once; the identity cell stops
 * generating a box so its two lines can join the two card lines, and `cardLineAfter` marks the
 * cells that continue the qualifier's line. Each fact cell keeps its element, its `data-label` and
 * its value - only the label WORD gives way, and only on the phone, where the line above it is the
 * heading. Opted into per row so a page whose card has a different shape keeps the layout it
 * measured (styles.css, "the two-line card").
 */
export const cardTwoLineRow = 'ow-card-2l';
/** A fact cell that continues the qualifier's line instead of taking a row of its own. */
export const cardLineAfter = 'ow-card-after';

export interface RowAction {
  id: string;
  label: string;
  icon: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  /** Draw a divider above this item. */
  divider?: boolean;
}

/** Above this row count 4 hex characters stop being enough; §2.1 derives 8 for its reason. */
export { IDENTITY_MANY_ROWS };

/**
 * What the row is called: ⟨name⟩ · ⟨disambiguator⟩.
 *
 * The age is deliberately NOT part of the key. It was, and the audit measured it: two rows that
 * the reader cannot tell apart ("host-metrics · 1285 · 18 hours ago" / "host-metrics · 1285 ·
 * 17 hours ago") counted as two distinct identities, so §2.1's uniqueness assertion went green
 * on the one field that is already printed in its own column one cell to the right. An identity
 * key that contains a clock stops being an identity the moment the clock ticks.
 *
 * The age still travels on the Identity (the cell puts it in `title`), just not in the key.
 */
export interface Identity {
  key: string;
  name: string;
  disambiguator: string;
  age: string;
  fullId: string | null;
}

/**
 * §2.1's age, from the one ladder the shell has (lib/age.ts).
 *
 * This used to be `Intl.RelativeTimeFormat`, which is a correct formatter and a second dialect:
 * the same row printed "24m ago" in its Occurred cell (the catalog form) and "3 hours ago" in the
 * span of its run (this form). Two spellings of one fact on one line is the thing §1.4 called out,
 * so the span now reads what the cell reads.
 */
export function relativeAge(locale: string, at?: string | null): string {
  return ageMessage(locale as Locale, at);
}

/**
 * §2.1: the canonical UUID first 4 hex characters, and only when the name is not unique on
 * the page (8 characters above 100 rows). The full id is never displayed - it goes to the
 * title and to the row menu copy item.
 */
export function formatIdentity(options: {
  name: string;
  id?: string | null;
  at?: string | null;
  locale: string;
  nameIsUnique?: boolean;
  rowsOnPage?: number;
}): Identity {
  const { name, id, at, locale, nameIsUnique = true, rowsOnPage = 0 } = options;
  const disambiguator = nameIsUnique ? '' : identityDisambiguator(id, rowsOnPage);
  const age = relativeAge(locale, at);
  return {
    key: [name, disambiguator].filter(Boolean).join(' · '),
    name,
    disambiguator,
    age,
    fullId: id || null,
  };
}

/**
 * §2.1: the full id is one click away - a 36-character UUID cannot be transcribed by eye - and
 * it is the FIRST item of the row menu. One id ('copy-id') for every table, so "does this row
 * offer the copy" is one selector instead of one per page. The hooks let a page keep its own
 * confirmation without re-implementing the write; a refused write is reported, never left as an
 * unhandled rejection.
 */
export function copyIdAction(
  id: string,
  label: string,
  hooks: { onCopied?: () => void; onFailed?: () => void } = {},
): RowAction {
  return {
    id: 'copy-id',
    label,
    icon: 'copy',
    onSelect: () => {
      const write = navigator.clipboard?.writeText(id);
      if (!write) { hooks.onFailed?.(); return; }
      write.then(() => hooks.onCopied?.(), () => hooks.onFailed?.());
    },
  };
}

/**
 * Distinct-value ratio per column over the rows on screen, highest first. §2.2 keeps a
 * column at >= 0.2; §2.5 card keeps the top 3 by the same ranking. Stable: ties keep the
 * caller order, so the card does not reshuffle between renders.
 */
export function rankCardFacts(
  columns: Record<string, Array<string | number | null | undefined>>,
  max = 3,
): string[] {
  return Object.keys(columns)
    .map((key, order) => {
      const values = columns[key].map((value) => (value === null || value === undefined ? '' : String(value)));
      const nonEmpty = values.filter((value) => value !== '');
      const ratio = values.length && nonEmpty.length >= 10 ? new Set(nonEmpty).size / values.length : 0;
      return { key, ratio, order };
    })
    .sort((left, right) => (right.ratio - left.ratio) || (left.order - right.order))
    .slice(0, max)
    .map((entry) => entry.key);
}

/**
 * The desktop-only cell of a demoted column: present in the table, dropped on the card.
 *
 * A class of its own, not the `hidden` utility: .nodes-table/.plugins-table set
 * `display: flex` on tbody td at the same breakpoint (specificity 0,1,2), which outranks every
 * Tailwind utility (0,1,0) - that is why those two tables rendered 6 facts on a card that asks
 * for 3 while /admin/jobs, whose table carries no legacy class, rendered 3.
 */
export function cardCellClass(isCardFact: boolean): string {
  return isCardFact ? 'max-[768px]:block' : 'ow-card-extra';
}

/**
 * §2.5: the row menu rides the identity line at 390 instead of taking a line of its own - that
 * alone was 32 of today's 239px. The cell must not carry a label: a labelled cell is a fact.
 */
export const cardActionCell = 'w-8 ow-row-action max-[768px]:w-auto';
