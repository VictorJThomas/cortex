import type { ToolSummary } from './stream-events';

export function summarizeToolResult(toolName: string, input: any, result: any): ToolSummary {
  switch (toolName) {
    case 'search_codebase': {
      const results = result?.results ?? [];
      return {
        kind: 'search',
        query: input?.query ?? '',
        resultCount: results.length,
        topFiles: results.slice(0, 3).map((r: any) => `${r.filePath ?? r.file_path}:${r.startLine ?? r.start_line}`),
      };
    }
    case 'read_file':
      return {
        kind: 'read_file',
        filePath: result?.filePath ?? result?.file_path ?? input?.filePath ?? input?.file_path ?? '',
        lineRange: [result?.startLine ?? result?.start_line ?? 0, result?.endLine ?? result?.end_line ?? 0],
        truncated: !!result?.truncated,
      };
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
