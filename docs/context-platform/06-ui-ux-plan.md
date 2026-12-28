# 06. UI/UX plan

Date: 2026-12-23. Status: approved by the author. Self-contained: a new session can start here. Engine tasks (T01 to T30) are in [04](04-implementation-plan.md); gates are in [03](03-product-roadmap.md).

## Goal

A visitor, usually an engineer or hiring manager, understands within a minute why Cortex picked its evidence. They need no account and no wait.

**How we check it:** someone who has never seen Cortex opens the home page and, within 60 seconds, explains why one cited file was chosen. Try it with three people before publishing.

## Decisions made with the author

| # | Decision | Consequence |
|---|---|---|
| 1 | The web UI is for visitors. Daily use stays in Claude Code over MCP | Explaining an answer matters more than power features |
| 2 | The graph is an evidence map, not a dependency graph | No import extraction, no new table |
| 3 | Two tracks: useful pages now, context pack view after Gate 1 | No UI is built on packs before they prove useful |
| 4 | Components are copied from the author's Design Intelligence library | `@di/ui` is not on npm, so Vercel cannot install it |
| 5 | "Quiet Product" direction, light and dark, following the system | The evidence map is the only bold element |
| 6 | The public home page shows recorded answers without sign-in | Works when the API is down; costs nothing per visit |
| 7 | One workspace layout for the demo and for signed-in chat | One set of components, two data sources |
| 8 | Fixed map layout, drawn without a graph library | Same answer, same picture; keyboard access |
| 9 | Eval pages: restyle now, curves after T11 | Charts do not use metrics that are about to be renamed |
| 10 | Repository page becomes a file tree with a source view | The playground is only restyled |

Decision 2 is recorded in [ADR-016](../adr/016-evidence-map-over-dependency-graph.md) and decision 6 in [ADR-017](../adr/017-recorded-public-demo.md). Numbers 007 to 015 are reserved for [05](05-architecture-decisions.md).

## Current state

| Finding | Where |
|---|---|
| Every page builds its own header; there is no shared navigation | `apps/web/src/app/dashboard/**/page.tsx` |
| No page outside the evals section links to it | `apps/web/src/app/dashboard/evals` |
| Citations open GitHub on the default branch, so line numbers can drift | `chat/citations.tsx`, `buildGithubUrl` |
| After a reload, tool steps say only "search_codebase completed" | `chat/page.tsx`, `extractToolCallsFromTrace` |
| No dark styles, design tokens or `DESIGN.md` | `globals.css` |
| A new visitor must sign in, add a repository and wait for indexing | `app/page.tsx`, `dashboard/page.tsx` |

### Data the UI can use

| Data | Available? |
|---|---|
| Path, lines, symbol, score and content per search result | Yes, in `messages.trace` and `eval_results.trace` |
| The same data while an answer streams | No. Only the first three `file:line` strings. Fixed in U03 |
| Vector, keyword and rerank ranks per result | No. Arrives with T10 |
| All file paths of a repository | In `chunks`, but no endpoint returns them. Added in U04 |
| Exact file text | Approximate from chunks until T08 |
| Ranked results for retrieval-only evals | No. `eval:retrieval` prints them and stores nothing. See U12 |
| Trace of a cancelled or failed answer | No. An empty trace is saved, so the map needs an empty state |

## Design

### Principles

1. **Evidence before chrome.** Navigation stays grey. The accent color marks only the selected evidence, links and focus.
2. **One selection, three places.** Selecting evidence highlights it in the answer, the map and the source together. This link is what people should remember.
3. **Say only what the data supports.** Until T10, the reason is the query, the rank and the score. Label the score "rerank score" and never show it as a percentage.
4. **Recorded means recorded.** Demo pages always show the date, model, cost and time of the original run.

### Tokens

Copy the `quiet` direction from the library's generated token file, light and dark. Do not write color values by hand.

| Role | Token |
|---|---|
| Page and chrome | `bg-canvas` |
| Content panes | `bg-surface`, `border-subtle` |
| Text | `text-primary`, `text-secondary`, `text-muted` |
| Selected evidence | `accent-interactive`, `accent-subtle` |
| Status | `status-success`, `status-warning`, `status-danger`, as a dot or badge |
| Chart series | `data-1` to `data-6` |

- **Type:** Geist, already installed, for text. Geist Mono, through `next/font`, only for code, paths and symbols. Body 14px, labels 13px, answers use `text-reading`. Tabular numbers wherever figures line up.
- **Density:** 32px controls, 36px rows. Radius: 7px controls, 10px cards.
- **Motion:** 90 to 140 ms, only in response to an action. Respect `prefers-reduced-motion`.

### Answer workspace

```text
>= 1280px
+--------+---------------------------+----------------------------+
| Cortex | How does Hono's middle-   | [Map] [Source]             |
|        | ware chaining work?       |                            |
| Repos  | 8 steps, 6.3 s         >  | src/                       |
| Evals  |                           |  +- hono-base.ts           |
| Usage  | Every call to app.use()   |  |   +- #addRoute   cited  |
|        | ends in #addRoute         |  +- compose.ts             |
|        | [hono-base.ts:127-168] ---+->|   +- compose     read   |
|        |                           |  +- 42 more files          |
|        | [ Ask about this repo  ]  | Why: 1st of 5 for "..."    |
+--------+---------------------------+----------------------------+
```

| Width | Layout |
|---|---|
| 1280px and up | Navigation, answer, evidence |
| 768 to 1279px | Navigation as a 56px rail; answer above evidence |
| Under 768px | One pane at a time, with tabs: Answer, Map, Source. Navigation in a drawer |

- Each pane scrolls on its own, has a name and can be reached by keyboard.
- Selecting a citation opens Source on desktop. On a phone it switches to the Source tab, with a "Back to answer" button that restores focus.
- Tool steps collapse to one line. Expanded, each step shows its query and results; selecting a step highlights its results on the map.
- Past conversations move from the left column to a menu beside the title.

### Evidence map

```text
Folder            File                  Symbol
src/          --- hono-base.ts      --- #addRoute      cited, 1st
              |                     \-- #dispatch      found, 3rd
              |-- compose.ts        --- compose        cited, read
              \-- 42 more files
src/router/   --- reg-exp-router.ts --- match          found, 5th
```

- Lines mean "contains". They do not mean imports or calls, and the legend says so.
- Three states, each with an icon and a word as well as color: **found** by search, **read** by the agent, **cited** in the answer.
- Order: folders by best rank, then files by best rank, then symbols by line. The same input always gives the same picture.
- Show up to 12 files, then "Show n more". Files that were not retrieved appear only as counts.
- Nodes are HTML buttons in a nested list, and only the connecting lines are SVG. This gives reading order, focus and text truncation without extra work. On a phone the same list becomes an indented tree.

### States every screen needs

| State | Example |
|---|---|
| Loading | Skeleton in the final layout |
| Empty | "No repositories yet. Add a public GitHub repository to ask about its code." |
| No evidence | "This answer did not search the repository." |
| Interrupted | "This answer was stopped, so its evidence was not saved." |
| Citation not retrieved | "The answer cites this file, but no search returned it." |
| Error | What failed and a "Try again" button. Never an empty list in place of an error |
| Daily cap reached | The limit and when it resets (midnight UTC) |

## Constraints

- Start only after the uncommitted T01 and T02 work is committed: it edits the same chat files. Use a separate `feat/ui-*` branch per task.
- Pushing `release` deploys production. Only the author decides that.
- No type or lint suppressions, and no new failures in typecheck, lint or build.
- **Approved new dependencies, all in `apps/web`:** `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`. Nothing for graphs, charts or syntax highlighting.
- T01's test runner covers `*.test.ts` only. Keep logic in plain `.ts` files and test it there; check components in the browser.
- New routes apply `requireAuth`, membership checks and rate limits after `requireAuth`, and are added to the T02 route test.
- Costs are computed only through `packages/shared/src/pricing.ts`.

## Dependency map

```mermaid
flowchart LR
  T["T01, T02 committed"] --> U01 --> U02
  T --> U03 & U04
  U02 & U03 & U04 --> U05 --> U06
  U05 --> U07 & U10
  U02 --> U08
  U06 --> U09
  U09 & U10 --> U11
  T11 & T18 & U11 --> U12
  T20["T20 Gate 1"] & T27 & U06 --> U13
```

U01, U03 and U04 can run in parallel. Sizes: S is one short session, M one full session, L two or more.

---

## Track 1: useful whatever Gate 1 decides

### U01. Design foundation (M)
- Create `apps/web/DESIGN.md` with `di design-md --direction quiet --name Cortex --out apps/web/DESIGN.md`. Add the principles above and a list for recorded deviations.
- Copy the `quiet` tokens into `apps/web/src/styles/tokens.css` and import them in `globals.css`. Dark mode follows `prefers-color-scheme`; adapt the selector if the library uses an attribute.
- Copy into `apps/web/src/components/ui/`: button, icon-button, tabs, select, dropdown-menu, table, tooltip, drawer (with the `dialog/parts` it imports), skeleton, empty-state, badge, field, input, textarea and `lib/`. Record the library commit (`b8fb94d` on 2026-12-23) in a short README there.
- Adapt the library's `.tsx` import paths to this repository. Do not copy stories or tests.
- Replace the fixed colors in `.cortex-md` with tokens.
- **Accept:** build passes from a clean clone without the library folder; text contrast is at least 4.5:1 in both themes.

### U02. App shell and navigation (M)
- `apps/web/src/app/dashboard/layout.tsx`, based on the library's `AppShell`: Repositories, Evals, Usage; workspace switcher; account menu with sign-out.
- Remove the per-page headers and back links. Add a skip link and `aria-current`.
- Move the shell's session check into the layout, but keep the check in each page: layouts do not re-run on every navigation.
- **Accept:** every signed-in page can be reached by keyboard from the shell; the shell works at 320px.

### U03. Evidence model and stream contract (M)
- `packages/agent/src/stream-events.ts`: add `hits` to the `search` summary: `{ filePath, startLine, endLine, symbol, symbolKind, rank, score }[]`. No content. Keep `topFiles` so events from a running answer still parse.
- Fill it in `tool-summary.ts`. Confirm that `loop.ts` and `loop-openai.ts` both use that function; neither loop's logic should change. Update the mirrored types in `use-cortex-chat.ts`.
- `apps/web/src/lib/evidence.ts`, pure functions:
  - `evidenceFromTrace(trace)` for saved answers and `evidenceFromToolCalls(calls)` for live ones, with the same output.
  - `matchCitations(answer, evidence)`: same path and overlapping lines. Unmatched citations are kept and flagged.
  - Normalize `\` to `/` in paths.
- Rebuild full step summaries from the trace, which fixes the "completed" labels after a reload.
- **Accept:** unit tests for both sources, duplicates across searches, unmatched citations, and empty or malformed traces; a live answer and the same answer after reload give equal evidence.

### U04. File endpoints (S)
- `GET /repositories/:id/tree`: distinct paths with chunk counts.
- `GET /repositories/:id/file?path=`: text with line numbers, at most 2,000 lines per response, plus `exact: boolean`. Build it from ordered chunks now, sharing the reassembly code in `read-file.ts`. Read `documents` after T08.
- Paths are looked up in the database, never opened from disk.
- **Accept:** non-members get 404; an unknown path gets 404; lines missing from the chunks are reported as gaps and not closed up.

### U05. Answer workspace (L)
- Split `chat/page.tsx` into a data container and a presentational `components/workspace/` that takes messages, evidence and a source loader. The demo reuses the second part.
- Selection lives in one reducer: `{ evidenceId, stepId, pane }`.
- Source pane: line numbers, highlighted range, link to GitHub. Use the indexed commit SHA when it is known, and the default branch otherwise. If `exact` is false, say "Rebuilt from the index; some lines may be missing."
- Keep streaming, resume, stop, model choice and the cost line working as today.
- **Accept:** citation, map and source stay in step; refresh in mid-answer resumes; all the states above are reachable; no page scroll inside the panes at 1280px.

### U06. Evidence map (L)
- `lib/evidence-layout.ts`: a pure function from evidence and tree to rows and lines, with fixed row heights.
- `components/workspace/evidence-map.tsx`: nested list, SVG lines, legend, reason for the selected item.
- During streaming, add results as steps finish without moving the selected item out of view.
- **Accept:** layout tests for stable output, more than 12 files, long paths and a file at the root; usable with the keyboard only; readable at 390px.

### U07. Repository page (M)
- File tree on the left, source on the right, using the U04 endpoints and the U05 source pane.
- Header: index status, file and chunk counts, last indexed date, "Ask about this repository".
- Chunk boundaries appear as an optional overlay with symbol names. This replaces the raw chunk list.
- **Accept:** FastAPI's tree (13,054 chunks) opens and scrolls without visible delay; folders work with arrow keys.

### U08. Remaining signed-in pages (M)
- Repositories: add form, list, progress and retry. Show an error when the API fails; today `fetchRepos` returns an empty list.
- Usage: same content with a small daily bar chart and the cap as a line.
- Playground: new styling only. The pack view replaces it in U13.
- `conversations/[id]`: restyle, and link to it from the workspace as "View full trace".
- **Accept:** no hard-coded gray, blue or black classes remain in these pages or in the shared components they use.

### U09. Public home page with recorded answers (M)
- `demo:export <runId> <exampleId...>` in `apps/eval`: writes trimmed JSON to `apps/web/src/demo/`. It keeps the question, answer, steps, evidence, source around the evidence, folder counts, model, date, cost, latency and commit.
- Use Hono questions from run `9e4a91bc`, which already stores answers and traces. Check first that this run is in a reachable database. If not, record new runs, with the author's approval of the cost.
- Pick 3 to 5 questions. Include one where Cortex struggled, with a sentence on why. Honest limits fit the README's tone.
- `/` shows the first question and `/examples/[slug]` the others, all generated at build time. They make no API, database or `auth()` call. The "Sign in" link goes to `/dashboard`, which handles the session.
- Home page text:
  - Heading: "See which code an answer came from"
  - Below: "Cortex answers questions about a repository and shows the evidence it used. This is a recorded answer about Hono. Select a citation to follow it."
  - Buttons: "Try another question", "Ask about your own repository"
- The export must contain only public repository content. Include Hono's license notice with the source excerpts.
- **Accept:** the page works with the API and database switched off; the 60-second check passes with three people.

### U10. Eval pages, first pass (M)
- Runs table: right-aligned figures, sorting, repository filter, and a link from the navigation.
- Run page: summary line, filter by metric and threshold, question search, and a table row that opens the question's answer and evidence in the U05 components.
- Label metrics by their real meaning. Today's `recall_at_5` is 1 if any correct chunk is in the top 5, so show it as "Hit rate at 5" with a tooltip that gives the stored name.
- Say how many questions match: "12 of 50 questions".
- **Accept:** misses can be found in two actions; the table scrolls inside its own container on a phone.

### U11. Public eval page and quality pass (M)
- `/evals`: static and read-only, from exported runs quoted in the README. State that the Hono and FastAPI runs use different models and are not comparable. Retrieval-only figures have no stored run, so cite `docs/findings.md` as their source.
- Check every page at 320, 390, 768, 1280 and 1440px, in light and dark, at 200% zoom, with keyboard only and with reduced motion.
- Run `di lint` on the changed paths and fix the findings.
- Replace the README images.
- **Accept:** every public number names its run or document; the checklist is recorded in the pull request.

---

## Track 2: waits for the engine

### U12. Metric curves (M, after T11 and T18)
- Lines for hit rate, recall, precision and nDCG at k = 1, 3, 5 and 10; one chart, direct labels, up to two runs compared.
- **Only for retrieval runs with a stored ranking.** Agent runs join the results of several searches, so their order is not one ranking and a curve would mislead. Agree in T11 or T18 that retrieval runs store ordered results per question.
- The k control also updates the question table.
- SVG without a chart library, with a table view of the same numbers.
- **Accept:** values match the T11 metric functions; agent runs show no curve and explain why.

### U13. Context pack view (M, after Gate 1 and T27; replaces T28)
- Same workspace: the pack takes the place of the answer. Items grouped by project, with reasons, token budget and a "Not included" list.
- The map gains a project level and shows real provenance from T10: keyword terms, rank by meaning, rerank.
- Show `degraded` messages, for example "Semantic search was unavailable".
- Replace the playground and keep its old file aside.
- **Accept:** as T28: works with a keyboard, on mobile, and in empty, error and degraded states.

If Gate 1 fails, U13 is dropped and Track 1 stands on its own.

---

## Risks

| Risk | Response |
|---|---|
| The map looks plain next to CodeGPT's graph | Judge it with the 60-second check, not by appearance. Refine spacing and selection before adding effects |
| Visitors read the map as a dependency graph | Legend, and the name "Evidence map" everywhere |
| Run `9e4a91bc` is not reachable | Record 3 to 5 new answers. The README reports $0.075 per question for that run |
| UI and engine tasks edit the same files | U03 and U04 are the only tasks here that touch `packages/agent` or `apps/api`. Do not run them beside T08 or T10 |
| Copied components drift from the library | Accepted. The README names the source commit |

## Out of scope

Dependency graph, theme switch, live questions without sign-in, syntax highlighting, editing code, changes to agent behavior, and new eval metrics beyond T11.

## Design sources

- Library records: `quiet`, `app-shell`, `lp-multi-panel` and `layout-rules`.
- CodeGPT screenshot: chat beside a visual map. Not adopted: free-floating layout and showing every node.
- Okareo screenshot: metric curve, then filter, then question table. Not adopted: six metrics on one chart and the pass bar.
