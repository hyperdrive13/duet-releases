# Duet's design system (measured from the source, 2026-12-10)

Source of truth: `src/renderer/theme.css` (the "bench" theme, loaded over `styles.css`), then `styles.css`.
When this file and the CSS disagree, the CSS wins; update this file.

## Character
A graphite instrument panel. Each model is an oscilloscope channel with its own colour: Claude amber,
Gemini cyan, the local model rose. Instrument text (headings, labels, numbers) uses Bahnschrift; reading
text uses Segoe UI. Dense, calm, dark. No gradients on controls, no glass, no glow except the channel colours.

## Colour tokens (bench theme)
| Token | Value | Use |
|---|---|---|
| `--bg` | `#1a1d21` | window background |
| `--sidebar` | `#16191c` | sidebar |
| `--rail` | `#121417` | the far-left rail |
| `--surface` | `#22262b` | cards, panels, inputs |
| `--surface-2` | `#2c3137` | raised surface, selected rows |
| `--hover` | `#262a30` | hover background |
| `--screen` | `#101215` | terminal/code screens |
| `--border` | `rgba(170,190,210,.11)` | hairlines |
| `--border-strong` | `rgba(170,190,210,.22)` | input borders, dividers that matter |
| `--text` | `#e8ebee` | main text |
| `--text-2` | `#b0b9c3` | secondary text |
| `--muted` | `#78828d` | hints, timestamps, only at 12px+ and never for anything the user must read: 4.33:1 on `--bg`, 3.90:1 on `--surface`, 3.36:1 on `--surface-2` (all under 4.5:1) |
| `--ok` | `#6fbf8a` | success |
| `--danger` | `#e2686b` | errors, destructive buttons. As text: 5.18:1 on `--bg`, 4.66:1 on `--surface`, but **4.01:1 on `--surface-2` and 4.41:1 on `--hover`** (under 4.5): put red text on `--bg`/`--surface`, or use it as a border/icon with `--text` for the words |
| `--claude` / `--claude-hi` | `#be851c` / `#e5a640` | Claude channel |
| `--gemini` / `--gemini-hi` | `#2a9fd0` / `#55c3ec` | Gemini channel |
| `--local` / `--local-hi` | `#d9507f` / `#f07ba3` | local model channel |

Model colours mean "this model". Don't reuse them for generic accents. For a generic primary action use the
existing primary button class of the screen you are on.

## Type
- Families: `--ui` (Bahnschrift, Segoe UI Variable Display, Segoe UI) for headings, labels, numbers;
  `--font` (Segoe UI Variable Text, Segoe UI) for reading text; `--mono` (Cascadia Code) for code and paths.
- Sizes actually used (count in styles.css): 12px (30), 13px (24), 12.5px (16), 13.5px (13), 14px (11),
  11.5px (10), 11px (5), 15px (4); 24px and 34px for the rare big headings. New UI picks from
  11.5 / 12 / 13 / 14 / 15 / 24. 11px only for badges.
- Weights: 400 for text, 500–600 for labels and headings. Avoid 700+.

## Shape and spacing
- `--radius` is 10px (bench). Used radii: 9–10px (cards, inputs), 12px (dialogs, big panels), 8px and 6px
  (small chips, code), 99px (pills and toggles).
- Common paddings: 10px 12px (rows, inputs), 12px 14px (cards), 14px 16px (panels), 8px 10px / 6px 10px
  (compact controls), 3px 10px (pills).
- Gaps: 4, 6, 8, 12, 16, 24.

## Motion (current)
Transitions are short: opacity .12–.3s, transform .18s, one width .25s (a panel; avoid copying that).
`prefers-reduced-motion` is handled in `theme.css` (4 rules) and `cyber.css` (1). New motion must add its own
reduced-motion rule.

## Known gaps (fix when you touch the area, don't copy)
- `styles.css` has only one `:focus-visible` rule: many controls show no keyboard focus. New controls must.
- `--muted` is under 4.5:1 on every surface (4.33 / 3.90 / 3.36). For text that matters use `--text-2`
  (8.52:1 on `--bg`, 6.60:1 on `--surface-2`). Measured contrasts: `--text` on `--bg` 14.13:1.
- A few icon buttons rely on `title` only; add `aria-label` too.

## Where things live
- Panels and dialogs: `src/renderer/*-ui.js` render HTML strings; styles in `styles.css` / `theme.css`.
- Escape HTML with the file's own helper (`escH`, `esc`) for any text that came from data.
- Settings rows: `matrix-ui.js` / `control-ui.js` schema arrays (one line per setting) — extend those, don't
  hand-build a new settings form.
