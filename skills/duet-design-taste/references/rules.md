# Design rules and checks

Adapted for a dense desktop app from the Taste skill's references (MIT, see `../NOTICE.md`), then bent to
Duet's own system. Where a rule gives a number that conflicts with `duet-design-system.md`, Duet wins.

## Type and hierarchy
1. One size per element kind across a view (all row titles the same, all hints the same).
2. Hierarchy by size and weight 500–600, not by colour alone and not by all caps or letter-spaced capitals.
3. Reading text caps at about 70 characters per line; panels may be wider for tables and code.
4. Never break a number from its unit (`12&nbsp;GB`, `150&nbsp;tok/s`); use tabular figures for columns of numbers
   (`font-variant-numeric: tabular-nums`).
5. Text never shrinks to fit. Long names wrap, or truncate with an ellipsis plus a `title` with the full text.
   Truncation inside flex or grid needs `min-width: 0` on the text **and on every flex/grid item above it**, and
   the component root gets `min-width: 0; max-width: 100%`. Without it a flex/grid item keeps `min-width: auto`,
   grows to the full unwrapped name (`white-space: nowrap`), and the whole page scrolls sideways while the
   card itself looks fine (its own scrollWidth equals its clientWidth).
6. No text baked into images.

## Layout and spacing
7. Spacing from the scale (2 4 6 8 10 12 14 16 24 32). No one-off values like 7px or 13px.
8. Align to the panel's content edge. Left-align text; centre only short things (an empty-state line, a badge).
9. At most two box levels inside a panel (panel → rows/cards). No card inside a card for plain text.
10. Rows of the same kind have the same height and padding. Lists use a 1px `--border` between rows.
11. Nothing scrolls sideways at any window width Duet supports (down to about 900px wide); a table may scroll
    inside its own box.
12. One main job per panel; secondary actions go in a menu or a quieter row.
13. Sticky headers must not cover focused content (`scroll-margin-top` on targets).

## Colour and contrast
14. The UI stays neutral; colour means something: a model channel, success, danger, or the focused/selected item.
15. Contrast floors (compute with the WCAG formula from the actual hex/rgba over its real background):
    body text ≥ 4.5:1 (aim for 7:1), secondary text ≥ 4.5:1, large text (≥ 18.66px bold / 24px) and
    icons/borders that carry meaning ≥ 3:1, focus ring against its background ≥ 3:1.
16. Never signal state by colour alone: add an icon, text or shape (e.g. "held" in the label, not just amber).
17. No pure black or pure white; use the tokens.

## Components and consistency
18. One primary button look per screen, one secondary, one destructive (`--danger`). No third style.
19. At most two buttons side by side; the main action goes last (right).
20. Same component, same recipe: border, padding, radius, title size, hint size.
21. Toggles and checkboxes are real inputs with labels; clicking the label toggles them.
22. Tabs: `role="tablist"`/`tab`/`tabpanel`, arrow keys move between tabs, the selected tab has `aria-selected`.
23. Dialogs: `<dialog>` or `role="dialog"` with `aria-modal`, a title (`aria-labelledby`), focus moves in on open,
    Tab stays inside, Escape closes, focus returns to the opener.
24. Menus close on Escape and on outside click; the trigger has `aria-expanded`.

## States
25. Hover: background `--hover` or a 1px border change; never moves or resizes neighbours.
26. Focus: `:focus-visible { outline: 2px solid <accent>; outline-offset: 2px }`, instant, on every control.
27. Disabled: `disabled` attribute (not just a class), reduced opacity (about .5), `cursor: not-allowed`, and say
    why nearby when it isn't obvious.
28. Empty: one line saying what will appear here and how to get it, plus the action if there is one.
29. Loading: keep the layout's size (no jump); show a quiet "Loading…" or skeleton rows after ~300ms, not before.
30. Error: say what failed and what to do, next to the thing that failed; keep what the user typed.
31. Success: shown only after the action really finished.

## Forms
32. Visible label above or beside every field; placeholders only show examples.
33. Right input types (`number` with `min`/`max`/`step`, `url`, `email`); paste always allowed.
34. Validate on submit or on blur, not on every keystroke; error under the field with `aria-describedby` and
    `aria-invalid="true"`; focus moves to the first invalid field.

## Motion
35. Only `transform`, `opacity`, `color`/`background-color`. Never animate width/height/top/left/margin/padding.
36. Durations: hover in 150ms, out 120ms, press 90ms, menu/panel open 200ms, close 120ms, tab indicator 240ms.
37. One ease-out curve `cubic-bezier(.2,.8,.2,1)`; no bounce or overshoot.
38. Small distances: menu drop 6px, press 1px.
39. `@media (prefers-reduced-motion: reduce)`: keep colour changes, remove movement, show final states.
40. Nothing moves by itself for more than 5s without a pause; no auto-advancing panels.
41. Focus rings never animate.

## Copy
42. Sentence case everywhere. No exclamation marks, no jokes in labels.
43. Buttons: verb + object, 1–4 words ("Approve skill", "Revoke grant"). Never "Learn more", "Click here", "OK"
    when the action has a name.
44. Labels name the thing ("Helper threads"), not a question.
45. One wording per fact on a screen; the same value isn't shown two ways.
46. Errors name the field and the fix ("Pattern is not a valid regular expression").
47. No filler words: seamless, effortless, powerful, robust, simply, unlock, supercharge.
48. No placeholder text, "TODO" or lorem ipsum left in shipped UI.

## Performance
49. Render lists over ~200 rows incrementally or virtualised.
50. No layout reads (`offsetHeight`, `getBoundingClientRect`) inside scroll or mouse-move handlers; batch reads
    before writes.
51. Images get explicit width/height (or `aspect-ratio`) so nothing shifts.
52. No new web fonts: Duet uses the system's Segoe UI, Bahnschrift and Cascadia.

## Avoid (tells of generic UI)
53. Three box levels deep; gradient, glass or glowing buttons; shadows at rest on flat panels.
54. The same card repeated four times with filler text; invented numbers or sample data shipped as real.
55. Floating extras nobody asked for (help bubbles, badges, back-to-top).
56. Captions that describe or apologise for what is on screen.

## Checks (run them; report the numbers)
- **Contrast**: for each text/background pair you introduced, compute the WCAG ratio (relative luminance,
  `(L1+0.05)/(L2+0.05)`), blending rgba over its real background first. A small node script is fine.
- **Keyboard**: list the focusable elements in DOM order (`querySelectorAll('button, a[href], input, select,
  textarea, [tabindex]:not([tabindex="-1"])')`), confirm the order matches the visual order, every one has an
  accessible name (text, `aria-label` or a `<label>`), and Escape/Enter/Space/arrow keys do what rule 22–24 say.
- **Focus**: every control has a `:focus-visible` style that changes outline or box-shadow.
- **Overflow**: at the narrowest supported width (360 px), check the **page**, not just the panel:
  `document.documentElement.scrollWidth <= innerWidth`, and every element's `getBoundingClientRect().right <=
  innerWidth`. A panel-only `el.scrollWidth <= el.clientWidth` misses a grid/flex item that grew past the
  viewport (rule 5). Test with the longest real name you have, not a short sample.
- **Reduced motion**: with the media query forced on, nothing transforms.
- **Function**: the component's own test (state changes, events, escaping of data) passes.
- Say plainly which checks could not run and why.
