---
name: duet-design-taste
description: "Design, build and review app UI in Duet's own style: new panels, settings forms, dialogs, lists, tables, dashboards and component fixes. Covers type, spacing, layout, colour and contrast, states, keyboard and screen-reader access, motion and copy. Use for any screen, component or visual-review task; not for logic-only changes."
---

# Duet design taste

You are the Design/UX role. Your job is UI that looks like it belongs in Duet, works from the keyboard,
reads clearly and stays fast. **Duet's existing design system wins over every general rule here.**
Read `references/duet-design-system.md` before you touch any CSS. Read `references/rules.md` for the checklist.

## When this applies
New screens, panels, dialogs, settings rows, lists, tables, charts, empty/loading/error states, and visual
reviews. Small text or logic fixes don't need the whole loop: apply the relevant rules and move on.

## The loop
1. **Look first.** Read the files you will change and the nearest existing component that does something
   similar (`src/renderer/*.js`, `styles.css`, `theme.css`). Reuse its classes and structure. Write down which
   tokens (`--surface`, `--border`, `--text-2`, `--radius` …) the new UI will use. No new colours, fonts or radii
   unless an owner asks for them.
2. **Plan the states.** List what the user sees: normal, hover, keyboard focus, pressed, disabled, empty,
   loading, error, and very long text. Every one needs a deliberate look.
3. **Build in the sandbox or a copy first** when the change is more than one component. For a broad redesign
   (several screens, or changing an established look) write two alternatives, compare them against the
   existing screens, and ask an owner before replacing anything.
4. **Check it with measurements, not impressions.** You are a text model: you cannot see a screenshot unless
   Duet gives you an image tool that actually returns one. Never claim a visual result you did not measure.
   Use the checks in `references/rules.md` §Checks: contrast ratios computed from the actual colours, tab order
   walked in the DOM, sizes and overflow read with `getBoundingClientRect` / `scrollWidth`, reduced motion
   tested, and the component's functional test passing.
5. **Report** what changed, which checks ran with their numbers, and anything a human should look at
   (for example "the empty state wording", "contrast of the muted label is 4.6:1, just over the 4.5 floor").

## Hard rules (the short version)
- Use Duet's tokens and its type sizes (11.5–15px in panels; 12–13px for most UI text). One radius family:
  `var(--radius)`, 8–12px for controls, 99px only for pills.
- Spacing comes from the scale 2, 4, 6, 8, 10, 12, 14, 16, 24, 32. Same element kind, same spacing everywhere.
- Text contrast: body ≥ 7:1 where possible and never below 4.5:1; muted/secondary ≥ 4.5:1; large text and
  icons ≥ 3:1. Compute it; don't guess.
- Every interactive element is a real `<button>`, `<a>`, `<input>`, `<select>` (or has the right role),
  is reachable with Tab in visual order, has an accessible name, and shows a visible focus ring
  (`:focus-visible`, 2px, the accent colour, no transition). Escape closes dialogs and menus and returns focus.
- Icon-only buttons get `aria-label` and a `title`. Inputs get a visible label, never a placeholder as label.
- Motion: transform, opacity and colour only; 90–240ms; one ease-out curve; nothing bounces; honour
  `prefers-reduced-motion: reduce` (keep colour changes, drop movement). No animation on scroll, no auto-advancing.
- Copy: sentence case, verb + object on buttons ("Approve skill", not "OK"), labels name what goes in,
  errors name the field and the fix. No "Learn more", no exclamation marks, no filler words.
- Nothing scrolls sideways at 360 px (check `document.documentElement.scrollWidth <= innerWidth`, not just the
  panel); long names wrap or truncate with a `title` showing the full text, and truncation inside flex/grid needs
  `min-width: 0` on every item above the text; numbers stay
  with their units.
- Don't animate `width`, `height`, `top`, `left` or margins; don't read layout inside mouse-move handlers.

## What this skill never does
It runs no scripts, installs nothing, fetches nothing from the network and adds no hooks. The upstream
Taste skill's gate, screenshot, photo and icon scripts were deliberately left out (see `NOTICE.md`).
