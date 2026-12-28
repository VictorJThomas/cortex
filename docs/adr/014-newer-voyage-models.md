# ADR-014: `voyage-code-4` and `rerank-3`, with a located header

**Status:** Accepted
**Date:** 2026-12-23
**Supersedes:** the model choice of ADR-001 (Voyage stays the provider)

## Context

Voyage lists `voyage-code-3` as an older model and `rerank-2` as a legacy one.
A chunk was also embedded as its content alone, so the vector did not say which
project, file or symbol the text came from.

## Decision

- Embed with `voyage-code-4` at 1024 dimensions, the model's default and the size
  of the column. Rerank with `rerank-3`.
- The embedded text is a header `project > path > symbol`, a blank line, then the
  content. A chunk without a symbol has `project > path`.
- Each vector stores its model and a hash of the model and the embedded text.
- Vector search compares only vectors of the current model. Two models place text
  in unrelated spaces, so a similarity between their vectors means nothing, even
  with the same number of dimensions.
- Only sources with `embed_enabled` are sent, for embedding or reranking.

## Consequences

- Everything is embedded again, once. Old vectors stay in place until their
  replacement is stored, but are not searched.
- Until a source is embedded again, it is found by keyword search only, and the
  search says so. A partly embedded source reports that semantic search is partial.
- A normal sync picks up chunks without a vector of the current model. A changed
  header or project name is found by the embed job or a full re-read, which
  compare the hash of every chunk.
- A moved file is embedded again, since its path is part of the text.
- Evaluation numbers recorded with the old models are not directly comparable.

## Moving existing repositories

Nothing moves by itself: a repository that is `ready` is not synced again.

1. Deploy the API and the worker together, so that nothing keeps writing vectors
   of the old model.
2. For each repository, `POST /repositories/:id/retry-embedding`. It accepts a
   `ready` repository with embeddings on that has chunks without a current vector,
   queues one embed job, and leaves the repository `ready` and searchable.
   `canReembed` in the repository and status responses says where this applies.
   An operator can instead add the jobs to the embed queue.
3. A failed job leaves the repository `ready`, with `canReembed` still true and
   the reason in `lastError`. Repeat the same request: what was stored is not sent
   again.

`canReembed` looks at the model only, so that it need not read any text. A project
renamed under the same model is embedded again by an embed job added to the queue
or by `cortex sync --full`.

## Prices

[Voyage list prices](https://docs.voyageai.com/docs/pricing) read on 2026-12-23,
in USD per million tokens:

| Model | Price | Free tokens listed |
|---|---|---|
| `voyage-code-4` | 0.12 | 200M |
| `rerank-3` | 0.05 | 200M |

A rerank is billed for the query tokens times the number of documents, plus the
tokens of the documents.

## Alternatives considered

- **Keep `voyage-code-3` and `rerank-2`** — no re-embedding, but stays on older
  models, at a higher embedding price (USD 0.18).
- **Local `voyage-4-nano`** — kept as a fallback; its license is unconfirmed.
- **Another vendor** — a second company would receive the source text.
