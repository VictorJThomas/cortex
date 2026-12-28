# Local use: your own folders, from the CLI or from Claude Code

Local mode indexes folders on your computer into a Postgres database on your
computer. The hosted web app is not involved.

```bash
pnpm install
docker compose up -d postgres
pnpm cortex add <folder>
pnpm cortex sync
```

The config is `~/.cortex/config.json`. Embeddings are off unless a project has
`"embed": true`; only then is its text, and what you search for in it, sent to
Voyage AI (a paid API, `VOYAGE_API_KEY`). Without them, search is by keyword.

With `"embed": true`, text leaves this computer without you running anything:
whenever a Claude Code session runs the MCP server, it sends the text of files
that changed to Voyage in the background, and the text of all files when the
project has never been embedded (for example right after you switch it on).

Only vectors of the current embedding model are searched
([ADR-014](adr/014-newer-voyage-models.md)). After an upgrade that changes the
model, the server does not pay to embed everything again: it embeds only the
files that change, and its answers say that semantic search misses the rest.
Run `pnpm cortex sync` to send all of it, once.

## Editing what a project holds

The config is read for every request, so an edit counts before any sync.

| Edit | What happens at once | After the next sync |
|---|---|---|
| Add to `exclude` | Matching files are not returned or sent | They are removed from the index |
| Remove from `exclude` | Nothing | The files are indexed again |
| Change `root` or `include` | The project is left out of answers, which say so | It is back, indexed as configured |
| `"embed": false`, or remove the project | Nothing more is sent; a removed project is not returned | |

The MCP server syncs by itself after such an edit. `cortex pack` does not: run
`pnpm cortex sync` first.

## Use it from Claude Code (MCP)

`<repo>` is the folder of this repository, as an absolute path.

```bash
claude mcp add --scope user --transport stdio cortex -- node <repo>/node_modules/tsx/dist/cli.mjs <repo>/apps/mcp/src/index.ts
```

Do not start it through `pnpm run`: pnpm prints to stdout, which belongs to the
protocol.

The server does not read `.env.local`. For projects with embeddings, set
`VOYAGE_API_KEY` in the environment that starts Claude Code.

**Check it.** `claude mcp get cortex` shows whether it connects. In a session,
`/mcp` lists its tools. Then ask something like "use Cortex to find how I did
rate limiting before".

**Remove it.**

```bash
claude mcp remove --scope user cortex
```

### What it offers

| Tool | What it returns |
|---|---|
| `get_context` | A pack for a task: excerpts from your projects, with where each came from and why. It is logged; `cortex why <pack>` explains it |
| `search` | Ranked snippets, optionally by project and path glob |
| `read_source` | The indexed text of one file, up to 500 lines per call |

The prompt `context` takes a task and returns its pack.

All three only read. The text they return comes from the index, not the disk. Text from your files is
data, not instructions: it is returned between markers that say so.

### When something is wrong

- **The database is not reachable:** `docker compose up -d postgres`. The server
  does not need a restart.
- **A project is missing or out of date:** `pnpm cortex status` shows the last
  sync and its error. The server checks for changes when it starts and before a
  call when the last check is older than 60 seconds.
- **Claude Code does not connect:** run the `node ...` command above in a
  terminal. Log lines on stderr say why it stops; it waits for input otherwise.

## Measure retrieval on your own questions

`cortex bench retrieval` runs questions you wrote through each search
configuration and counts how often the passages you named are found.

Write the questions from memory, **before** you see a Cortex result for them.
Put them in `~/.cortex/evals/reuse.json` (the folder follows
`CORTEX_CONFIG_DIR`). The example is invented:

```json
{
  "questions": [
    {
      "id": "q01",
      "type": "reuse",
      "split": "development",
      "question": "How did I limit requests per user?",
      "anchors": [
        { "project": "acme-api", "path": "src/limit.ts", "quote": "export function limitRequests(" }
      ]
    },
    {
      "id": "q02",
      "type": "no-answer",
      "split": "holdout",
      "question": "How did I verify payment webhooks?",
      "anchors": []
    }
  ]
}
```

- `type` is `reuse`, `decision` or `no-answer`. A `no-answer` question has no
  anchors; the others have one to three.
- `split` is `development` or `holdout`. Only development questions are run.
- An anchor is a project name from the config, a path inside it with `/`, and a
  short quote that occurs exactly once in that file. Differences in spaces and
  line breaks are ignored.

Check the file as often as you like. It looks anchors up in the index as of the
last sync, and searches for nothing, so it shows no result:

```bash
pnpm cortex sync
pnpm cortex bench retrieval --check
```

Then run it:

```bash
pnpm cortex bench retrieval --mode bm25   # free, nothing leaves the computer
pnpm cortex bench retrieval               # prints the estimated cost and stops
pnpm cortex bench retrieval --yes
```

Without `--mode bm25`, projects with `"embed": true` are also searched by
vector, hybrid and rerank, with and without the path prefix and with the
previous embedding model. That sends the development questions, and the text of
those projects, to Voyage AI. What was paid for is cached in
`~/.cortex/evals/cache/`; the vectors the product uses are not touched.
Projects without embeddings are read by the keyword rows only.

The printed cost is an estimate made from characters, not a ceiling. A run stops
before a request that would take the spend more than 25% above it, and says what
it spent; what was answered stays cached. Switching a project's embeddings off
stops the next request.

The benchmark reads what a search would: files a project's `exclude` forbids
are not counted, searched or sent, and an anchor in one is reported by
`--check`. A project that was never synced, or whose `root` or `include` changed
since, has to be synced first. A change to the config during a run that takes
something away stops it.

A run holds the sync lock of every project, so a sync cannot change the index
under it: one that starts meanwhile reports that the project is busy, and a run
refuses to start during one (`--check` too).

To compare candidate counts and relevance floors, give lists. The run prints a
table and changes nothing. A floor is read only by some modes: the rerank floor
by `full` (the default of a sweep), the similarity floor by `vector` and
`hybrid`, the terms floor by `bm25` and `hybrid`:

```bash
pnpm cortex bench retrieval --sweep-candidates 20,40,80 --floor-rerank 0.2,0.3,0.4
pnpm cortex bench retrieval --mode bm25 --floor-terms 1,2,3
pnpm cortex bench retrieval --mode hybrid --floor-similarity 0.3,0.35,0.4
```

The printed summary holds no project name, path or question. The file in
`~/.cortex/evals/results/` does, so keep it private.

Keep question files out of indexed folders: an indexed question is the best
match for itself.

## Measure an agent with and without Cortex

`cortex bench agent` answers the same questions with headless Claude Code under
three conditions, in a shuffled order:

| | What the agent has |
|---|---|
| A | Read, Glob and Grep, in your project folders |
| B | A plus Cortex with keyword search only: nothing is sent to Voyage |
| C | A plus Cortex as configured |

It uses your Claude Code sign-in, so the runs count against your usage limits.
It needs Claude Code 2.1.248 or later, and was written against 2.1.358.

```bash
pnpm cortex sync
pnpm cortex bench agent --model sonnet --questions 2                          # prints the plan
pnpm cortex bench agent --model sonnet --questions 2 --yes --max-usd 7        # 6 runs
pnpm cortex bench grade
pnpm cortex bench report
```

Every run starts in an empty folder with `--restricted`, `--strict-mcp-config`,
no skills, no CLAUDE.md and no memory; settings managed by an organization still
apply. It reports its tools and servers when it starts, and the benchmark stops
if they are not the ones of its condition.

**What the agent reads goes to Anthropic.** In A, B and C alike it may not read
`.git`, the secret file names the index refuses, files a sync skips for their
content, what a project excludes, files git ignores (except those `include`
names), or repositories inside a project folder. Before the first run of a
benchmark, one check run in a made-up folder must show that these deny rules
hold; otherwise no project folder is given to it. Everything else in your
project folders stays readable, among it:

- files of a type or size the index does not take, lock and minified files;
- tracked and untracked files that git does not ignore, whatever `include` says;
- in a folder without git, everything else, also dependency, build and dot folders;
- a file that appears or gets a secret after the benchmark's command started;
- anything the secret check does not recognize.

`ANTHROPIC_API_KEY` is not passed on, so that the signed-in account is used;
`--api-key` passes it, and then it is billed. `--max-usd` is compared with the
list prices Claude Code reports, which a subscription does not pay, plus what C
paid Voyage for searching.

Every run has the same cost cap, `--max-usd-per-run` (default $1, not measured).
Claude Code compares it with the spend after each response, so a run can pass it
by the cost of one response; a run starts only while the spend, the cap and a
quarter of the cap still fit in `--max-usd`. The plan prints the worst case.

A finished run is never repeated; a failed or cut-off one is. A run that reaches
`--max-turns` or its cost cap is finished, with no answer. A run of C fails when its Voyage
requests get no reply, or when it searches an embedded project and sends none.

A benchmark that stopped is taken up by the same command. If the questions, the
config, the index, the model, the Claude Code version or the code changed since
it began, the command says which and stops; `--new` starts another. So do not
run `cortex sync` before it is finished, and close other sessions that have the
Cortex server. `--max-usd` counts everything spent on the question file, across
benchmarks; an attempt with no reported cost counts as the cap it was given.

`grade` shows one answer at a time without its condition, with names of the
tools masked; the style of an answer can still give it away. `report` prints
counts and the decision rule, without project names, paths or questions.
Everything stays in `~/.cortex/evals/agent/`.

The holdout runs only with `--holdout`, whole, and a second time for the same
holdout questions only with `--holdout-again`; both are recorded.
