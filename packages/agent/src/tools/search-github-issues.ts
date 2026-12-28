import { db, repositories, eq } from '@cortex/db';
import type { Tool, ToolHandler } from './types';

type Input = { query: string; state?: 'open' | 'closed' | 'all' };

const handler: ToolHandler<Input> = async ({ query, state = 'all' }, ctx) => {
  const [repo] = await db.select().from(repositories)
    .where(eq(repositories.id, ctx.repositoryId)).limit(1);
  if (!repo) return { error: 'Repository not found' };
  if (!repo.githubFullName) return { error: 'This source is not a GitHub repository' };

  const stateClause = state !== 'all' ? `is:${state}` : '';
  const q = encodeURIComponent(`repo:${repo.githubFullName} ${query} is:issue ${stateClause}`.trim());
  const url = `https://api.github.com/search/issues?q=${q}&per_page=10&sort=relevance`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (ctx.githubAccessToken) {
    headers.Authorization = `Bearer ${ctx.githubAccessToken}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    return { error: `GitHub API ${res.status}: ${await res.text()}` };
  }
  const data = await res.json() as {
    items: Array<{
      number: number;
      title: string;
      state: string;
      user: { login: string };
      created_at: string;
      html_url: string;
      body: string | null;
      comments: number;
    }>;
  };

  return {
    issues: data.items.slice(0, 5).map((i) => ({
      number: i.number,
      title: i.title,
      state: i.state,
      author: i.user.login,
      created_at: i.created_at,
      url: i.html_url,
      comments: i.comments,
      excerpt: (i.body ?? '').slice(0, 400),
    })),
  };
};

export const searchGithubIssues: Tool = {
  def: {
    name: 'search_github_issues',
    description:
      'Search GitHub issues for the indexed repository. Useful for "has this been discussed" or "is this a known bug" questions. Returns the top 5 matching issues with titles, authors, state, and excerpts. Do NOT use this for general code questions — use search_codebase first.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Issue search keywords.' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by issue state. Default "all".' },
      },
      required: ['query'],
    },
  },
  handler: handler as ToolHandler,
};
