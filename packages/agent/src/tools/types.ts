import type Anthropic from '@anthropic-ai/sdk';

export type ToolDef = Anthropic.Tool;

export type ToolContext = {
  repositoryId: string;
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
