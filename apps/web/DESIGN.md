# Design: Cortex

Read this before changing any interface. It records this project's decisions. Where it differs from the shared library, this file wins.

## Principles

1. **Evidence before chrome.** Navigation stays grey. The accent color marks only the selected evidence, links and focus.
2. **One selection, three places.** Selecting evidence highlights it in the answer, the map and the source together. This link is what people should remember.
3. **Say only what the data supports.** Until per-signal ranks exist, the reason is the query, the rank and the score. Label the score "rerank score" and never show it as a percentage.
4. **Recorded means recorded.** Demo pages always show the date, model, cost and time of the original run.

## Direction

`quiet` (Quiet Product). Full specification: `di direction quiet`.

The user's work is the interface; everything else steps back. Each element has an attention budget, and navigation, toolbars and dividers get the smallest share. Hierarchy comes from grey value and weight at one text size, so a dense screen stays calm. What this gives up: it has little brand presence, and it looks unfinished if any state is missing, because there is no decoration to hide behind.

## Theme

- Tokens: `src/styles/tokens.css`, the `quiet` direction only.
- Themes: light and dark, following `prefers-color-scheme`. There is no theme switch and no high-contrast theme.
- Tailwind's default palette and scales are removed: only token classes exist.

## Typography

Sans and display Geist, mono Geist Mono, both through `next/font`. Answers use `text-reading`.

- Use 14px body and 13px label for almost everything. Step from text-primary to text-secondary to text-muted before adding a size.
- Negative tracking starts at 16px and tightens with size, to -0.034em at hero. Body text stays at 0.
- Use mono for identifiers, code and keyboard hints only.
- Use tabular-nums wherever figures align or update.

## Colour and surface

- The primary button is ink, not the accent: the highest-contrast object on the page needs no hue.
- Status colour appears as a small dot, icon or badge, never as a large fill.
- Chrome shares the canvas colour. Content panels are one step lighter.
- Try spacing first, then a divider, and a box last.
- Do not nest a card inside a card.

Density: Compact. 32px controls and 36px rows.

## Motion

- Animate colour and opacity. Content never moves on hover.
- Keyboard-triggered actions such as opening the palette feel instant: keep to the fast duration.

## Components

- Components live in `src/components/ui/`, copied from the author's Design Intelligence library. Reuse or compose them before writing anything new.
- Under Next.js, `buttonVariants` comes from a client module: server components use `<Button asChild>` instead.

## Approved patterns

- app-shell
- command-palette
- data-table
- detail-panel
- filters
- settings

## Do not

- Coloured tiles behind icons
- A row of identical metric cards as the default home
- Grey text below 4.5:1 in the name of calm
- Hiding an action until hover with no other way to reach it
- Dark theme as the only theme
- Hardcode a colour, font size or radius. Check with `di lint apps/web/src`.

## Accessibility

WCAG 2.2 AA. Every control works by keyboard, shows the shared focus ring and has a target of at least 24 by 24 px. Status is never shown by colour alone.

## Project constraints

Next.js App Router and Tailwind 4. Approved interface packages: `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`. Nothing else for graphs, charts or syntax highlighting.

## Recorded deviations

| What | Where | Why | Agreed |
|---|---|---|---|
| No high-contrast theme | `src/styles/tokens.css` | Only light and dark are in scope | UI plan |
| The app shell has no collapse toggle, and no top bar from 768px up | `src/components/app-shell.tsx` | The plan fixes the navigation width per breakpoint, and each page owns its title row | U02 |
