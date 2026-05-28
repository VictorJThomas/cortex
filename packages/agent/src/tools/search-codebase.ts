import { retrieve } from '@cortex/embeddings';
import type { Tool, ToolHandler } from './types';

type Input = { query: string; top_k?: number };

const handler: ToolHandler<Input> = async ({ query, top_k = 5 }, ctx) => {
  const results = await retrieve(ctx.repositoryId, query, {
    mode: 'full',
    rerank: true,
    rerankTopK: Math.min(top_k, 10),
    topK: 20,
  });

  return {
    results: results.map((r) => ({
      id: r.id,
      file_path: r.filePath,
      start_line: r.startLine,
      end_line: r.endLine,
      symbol: r.symbolName,
      symbol_kind: r.symbolKind,
      score: r.score,
      content: r.content,
    })),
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
