# 03. Product roadmap

Date: 2026-12-23. Tasks (T01 to T30) are detailed in [04](04-implementation-plan.md), UI tasks (U01 to U13) in [06](06-ui-ux-plan.md).

## 1. How the brief's phases changed

| Brief | Here | Why |
|---|---|---|
| 0. Foundation | Phase 0, smaller | Repair the index; no restructuring for its own sake |
| 1. MVP with many sources | Phase 1 | Two source types: local folder and GitHub |
| 2. Organizational intelligence | Not planned | No second user |
| 3. Advanced agent intelligence | Phases 2 and 3 | Bug and task-start strategies; no memory |
| 4. Evaluation | First and continuous | It decides whether the rest gets built |

```mermaid
flowchart LR
  Q[30 questions] --> P1
  P0[Phase 0<br/>Trustworthy index] --> P1[Phase 1<br/>Reuse packs over MCP]
  P1 --> G{Gate 1<br/>beats file search?}
  G -- yes --> P2[Phase 2<br/>Bug investigation]
  G -- yes --> P3[Phase 3<br/>Task start and demo]
  G -- no --> X[Stop. Publish the finding,<br/>keep Phase 0 fixes]
  P2 --> P3
```

## 2. Phases

UI work runs beside these phases. Track 1 in [06](06-ui-ux-plan.md) does not depend on Gate 1; its Track 2 does. "Frontend: None" below means that the phase itself needs no UI.

### Phase 0: Trustworthy index

| | |
|---|---|
| Objective | The index holds what the files hold, stays fresh, and keyword search works |
| Capabilities | Full document storage, incremental sync with deletion, BM25, search over several sources, stable eval anchors |
| Backend | New `packages/indexer`; scoped retrieval; access rules audited |
| Frontend | None |
| Database | Migration 0008: `documents`, new columns, `golden_anchors`, `context_packs`. Additive only |
| Infrastructure | CI workflow; Postgres port bound to localhost |
| Dependencies | None |
| Risks | Changing chunks invalidates old Hono comparisons. Mitigation: anchors, and a recorded re-run in T30 |
| Tests | Unit, sync integration, isolation |
| Tasks | T01 to T11 |

**Done when:**
- Every non-blank line of a supported file is in at least one chunk, and `read_file` returns byte-exact text.
- At least 95% of named exported declarations keep their name on Cortex's own source.
- Edit, rename and delete are each reflected after one sync, and an unchanged source produces zero writes to `documents` and `chunks`.
- BM25 reaches 90% passage@5 on the 48-question probe (46 of 48 today).
- Isolation tests pass for every function that reads content.

### Phase 1: Reuse packs over MCP

| | |
|---|---|
| Objective | Answer "how did I do this before?" across all projects, from Claude Code |
| Capabilities | `cortex add`, `sync`, `status`; `get_context`, `search`, `read_source`; reasons and budget |
| Backend | `packages/context`, `apps/mcp`, updated Voyage models |
| Frontend | None |
| Database | Uses migration 0008 |
| Infrastructure | Local Postgres container |
| Dependencies | Phase 0; Voyage training opt-out; 30 questions (T12) |
| Risks | Agents may not call the tool. Mitigation: a prompt the user can run, and clear server instructions |
| Tests | Assembly unit tests, MCP contract tests, benchmark |
| Tasks | T12 to T20 |

**Done when:** Gate 1 has been run once on the holdout questions and its result is recorded, whether it passes or not.

### Phase 2: Bug investigation

| | |
|---|---|
| Objective | From an error or symptom, return the code, recent changes and past decisions behind it |
| Capabilities | Commit history as a source; identifier mentions; `bug` strategy |
| Database | Migration 0009: `commits` |
| Frontend, infrastructure | None |
| Dependencies | Gate 1 passed |
| Risks | Too few recorded bugs to test. Mitigation: use past `fix` commits as the answer key |
| Tests | Commit sync tests; replay of at least 15 past fixes |
| Tasks | T21 to T24 |

**Done when:** on replayed fixes, `bug` finds a changed file in the pack more often than `reuse` does on the same inputs. If it does not, remove the strategy and keep commits as a source.

### Phase 3: Task start and public demo

| | |
|---|---|
| Objective | Prepare context for a new task, and show Cortex publicly |
| Capabilities | `start` strategy; a demo page showing a pack with reasons and exclusions |
| Backend | `POST /context` |
| Frontend | The pack view replaces the playground (U13 in [06](06-ui-ux-plan.md)) |
| Database | Next migration: drop `fts_vector` |
| Infrastructure | Hosted services checked and re-indexed |
| Dependencies | Gate 1. The demo does not need Phase 2 |
| Risks | Pushing `release` deploys production. Every push is a deliberate step by the author |
| Tests | Commit replay, API tests, end-to-end smoke test |
| Tasks | T25 to T30 |

**Done when:** a visitor can run a task on a public repository and see why each item was chosen, and the README numbers come from recorded runs.

## 3. Explicitly not planned

| Item | What would change that |
|---|---|
| Notion, Linear, Jira, Slack, Drive | A real question that failed because the answer was only there |
| PDF, DOCX | Same |
| OpenAPI, databases | Same. OpenAPI files are already indexed as config text |
| Persistent memory, contradiction detection | Owned by the agent harness |
| RBAC, ABAC, document permissions, audit log | A second real user |
| Remote MCP with OAuth | Need to use Cortex away from the main computer |
| Graph database, import graph | Phase 2 questions that fail because of missing links |
| Automatic injection by hook | Packs prove useful, but the agent fails to ask for them |
| Business-operations agent | Such an agent exists |

## 4. Benchmark and Gate 1

### Questions

- 30 real questions written by the author from memory, before seeing any Cortex result. Types: about 15 reuse, 10 decision or rationale, 5 with no answer.
- Each has one to three anchors: project, path and a short quote. "No answer" questions have none.
- 12 are for development and 18 are held out. The holdout is used once per gate.
- Stored in `~/.cortex/evals/`, because they mention private projects.

### Conditions

| | Setup |
|---|---|
| A. Baseline | Claude Code with file tools and access to the same project folders |
| B. Keyword | A plus Cortex with BM25 only |
| C. Full | A plus Cortex with BM25, vectors and rerank |

Same model, prompt, turn limit and folders. Other MCP servers, plugins and memory are off in all three. The order is shuffled.

### Measures

| Level | Measures |
|---|---|
| Retrieval (B, C) | Recall@5 and @10, precision@5, MRR, nDCG@10, anchors inside the pack |
| Agent (A, B, C) | Correct answer (graded blind by the author), anchor cited, tokens, cost, time |
| No-answer questions | Share answered honestly with "not found" |

### Decision rule, fixed in advance

**Cortex passes** if the better of B and C, compared with A on the 18 holdout questions:
- answers at least 3 more correctly, **or**
- answers no fewer correctly and uses at least 30% fewer tokens at the median,

**and** does not invent an answer more often than A on the no-answer questions.

**Vectors and rerank stay for private projects** only if C beats B by at least 2 correct answers. Otherwise private projects use BM25 only and nothing goes to Voyage.

If neither passes: stop, write up why, keep Phase 0. One round of fixes is allowed, and it needs new holdout questions.

**Limits.** With 18 questions this is a go or no-go signal, not a statistical claim. The thresholds are judgment calls. Publish counts, not only percentages.

## 5. Success metrics

| Metric | Target | Basis |
|---|---|---|
| Unauthorized content returned | 0, always | Requirement |
| Index equals files after sync | 100% | Requirement |
| Gate 1 | Section 4 | Requirement |
| `get_context` latency, p95 | Proposed 2 s warm; set after T18 | No baseline yet |
| Sync with no changes, all projects | Proposed under 2 s; set after T07 | Full chunking takes about 3 s |
| Cost per pack | Expected under $0.002 | One query embedding plus about 16,000 rerank tokens |
| Full re-index cost | Expected about $0.20 | 1.7M tokens at $0.12 per million |
| Daily use | At least 5 packs a week for 4 weeks after Gate 1 | If unused, find out why before building more |

## 6. Milestones

| Milestone | Evidence |
|---|---|
| M0 | CI green; Phase 0 criteria met |
| M1 | First useful pack in Claude Code |
| M2 | Gate 1 report |
| M3 | Bug strategy kept or removed, with data |
| M4 | Demo live, findings published |
