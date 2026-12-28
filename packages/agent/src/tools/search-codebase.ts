import { retrieve } from '@cortex/embeddings';
import type { Tool, ToolHandler } from './types';

type Input = { query: string; top_k?: number };

const handler: ToolHandler<Input> = async ({ query, top_k = 5 }, ctx) => {
  const { evidence, degraded } = await retrieve(ctx.scope, query, {
    ...ctx.retrieval,
    mode: 'full',
    topK: Math.min(top_k, 10),
  });

  return {
    results: evidence.map((e) => ({
      id: e.chunkId,
      file_path: e.path,
      start_line: e.startLine,
      end_line: e.endLine,
      symbol: e.symbol,
      symbol_kind: e.symbolKind,
      score: e.provenance.rerank?.score ?? e.provenance.rrf,
      content: e.content,
    })),
    ...(degraded.length ? { degraded } : {}),
  };
};

export const searchCodebase: Tool = {
  def: {
    name: 'search_codebase',
    description:
      'Search the indexed repository for code or documentation relevant to a query. Returns up to top_k chunks ranked by relevance. Use this first for any question about the repo. The query should describe what you are looking for in natural language — it does not have to match exact identifiers.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language description of what to find. Be specific.',
        },
        top_k: {
          type: 'integer',
          description: 'Number of chunks to return (default 5, max 10).',
          minimum: 1,
          maximum: 10,
        },
      },
      required: ['query'],
    },
  },
  handler: handler as ToolHandler,
};
