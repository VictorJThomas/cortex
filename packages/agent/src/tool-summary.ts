import type { SearchHit, ToolSummary } from './stream-events';

export function summarizeToolResult(toolName: string, input: any, result: any): ToolSummary {
  switch (toolName) {
    case 'search_codebase': {
      // Also runs over persisted traces (apps/web), so the shape is not trusted.
      const results: any[] = Array.isArray(result?.results) ? result.results : [];
      const hits = results.flatMap((r: any, i: number): SearchHit[] => {
        const filePath = r?.filePath ?? r?.file_path;
        const startLine = r?.startLine ?? r?.start_line;
        const endLine = r?.endLine ?? r?.end_line;
        if (typeof filePath !== 'string' || typeof startLine !== 'number' || typeof endLine !== 'number') return [];
        return [{
          filePath, startLine, endLine,
          symbol: r.symbol ?? r.symbolName ?? null,
          symbolKind: r.symbolKind ?? r.symbol_kind ?? null,
          rank: i + 1,
          score: typeof r.score === 'number' ? r.score : 0,
        }];
      });
      return {
        kind: 'search',
        query: input?.query ?? '',
        resultCount: results.length,
        topFiles: hits.slice(0, 3).map((h) => `${h.filePath}:${h.startLine}`),
        hits,
      };
    }
    case 'read_file': {
      // The tool echoes the requested end line, which can pass the end of the file.
      const endLine = result?.end_line ?? result?.endLine ?? 0;
      const totalLines = result?.total_lines;
      return {
        kind: 'read_file',
        filePath: result?.filePath ?? result?.file_path ?? input?.filePath ?? input?.file_path ?? '',
        lineRange: [
          result?.startLine ?? result?.start_line ?? 0,
          typeof totalLines === 'number' ? Math.min(endLine, totalLines) : endLine,
        ],
        truncated: !!result?.truncated,
      };
    }
    case 'list_directory':
      return {
        kind: 'list_directory',
        directory: result?.directory ?? input?.directory ?? '',
        entryCount: (result?.entries ?? []).length,
      };
    case 'search_github_issues':
      return { kind: 'github_issues', query: input?.query ?? '', issueCount: (result?.issues ?? []).length };
    case 'web_search':
      return { kind: 'web_search', query: input?.query ?? '' };
    default:
      return { kind: 'generic', text: `${toolName} completed` };
  }
}
