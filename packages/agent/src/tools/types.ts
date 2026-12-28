import type Anthropic from '@anthropic-ai/sdk';
import type { Scope } from '@cortex/db';
import type { RetrieveOptions } from '@cortex/embeddings';

export type ToolDef = Anthropic.Tool;

export type ToolContext = {
  // What the tools may read. repositoryId is the source of the conversation.
  scope: Scope;
  repositoryId: string;
  // How search_codebase calls Voyage. Evals wait out a rate limit; a chat does not.
  retrieval?: Pick<RetrieveOptions, 'voyage' | 'patient'>;
  userId: string;
  githubAccessToken?: string;
};

export type ToolHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  ctx: ToolContext,
) => Promise<TOutput>;

export type Tool = {
  def: ToolDef;
  handler: ToolHandler;
};
