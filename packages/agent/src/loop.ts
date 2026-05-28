import type Anthropic from '@anthropic-ai/sdk';
import pRetry from 'p-retry';
import { createClient, DEFAULT_MODEL, MAX_TOKENS_PER_TURN } from './client';
import { SYSTEM_PROMPT } from './system-prompt';
import type { Tool, ToolContext } from './tools/types';

export type AgentOptions = {
  model?: string;
  maxIterations?: number;
  perToolTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
};

export type TraceEvent =
  | { type: 'turn_start'; iteration: number; ts: number }
  | { type: 'turn_end'; iteration: number; stopReason: string; tokensIn: number; tokensOut: number; cacheReadTokens: number; cacheWriteTokens: number; latencyMs: number }
  | { type: 'tool_call'; iteration: number; toolName: string; input: unknown; ts: number }
  | { type: 'tool_result'; iteration: number; toolName: string; output: unknown; latencyMs: number; isError: boolean }
  | { type: 'final_answer'; content: string }
  | { type: 'error'; message: string };

export type AgentResult = {
  answer: string;
  trace: TraceEvent[];
  usage: {
    totalInputTokens: number;
    totalOutputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    iterations: number;
  };
};

type AnyToolDef =
  | Anthropic.Tool
  | { type: 'web_search_20250305'; name: string; max_uses?: number };

const MAX_TOOL_RESULT_CHARS = 10_000;

export async function runAgent({
  question,
  tools,
  serverTools = [],
  ctx,
  opts = {},
  priorMessages = [],
}: {
  question: string;
  tools: Tool[];
  serverTools?: AnyToolDef[];
  ctx: ToolContext;
  opts?: AgentOptions;
  priorMessages?: Anthropic.MessageParam[];
}): Promise<AgentResult> {
  const client = createClient();
  const model = opts.model ?? DEFAULT_MODEL;
  const maxIterations = opts.maxIterations ?? 15;
  const perToolTimeoutMs = opts.perToolTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 300_000;
  const maxInputTokens = opts.maxInputTokens ?? 200_000;

  const startTs = Date.now();
  const trace: TraceEvent[] = [];
  const usage = { totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0 };

  const toolMap = new Map(tools.map((t) => [t.def.name, t]));

  // Cache everything up to AND including the last tool def by putting cache_control there.
  const customDefs: Anthropic.Tool[] = tools.map((t, i, arr) => {
    if (i === arr.length - 1) {
      return { ...t.def, cache_control: { type: 'ephemeral' } } as Anthropic.Tool;
    }
    return t.def;
  });
  const allToolDefs = [...customDefs, ...serverTools] as Anthropic.Tool[];

  const messages: Anthropic.MessageParam[] = [
    ...priorMessages,
    { role: 'user', content: question },
  ];

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (Date.now() - startTs > totalTimeoutMs) {
      trace.push({ type: 'error', message: `Total timeout (${totalTimeoutMs}ms) exceeded` });
      break;
    }
    if (opts.signal?.aborted) {
      trace.push({ type: 'error', message: 'Aborted' });
      break;
    }
    if (usage.totalInputTokens > maxInputTokens) {
      trace.push({ type: 'error', message: `Input token budget exceeded (${usage.totalInputTokens}/${maxInputTokens})` });
      break;
    }

    const turnStart = Date.now();
    trace.push({ type: 'turn_start', iteration: iter, ts: turnStart });

    let response: Anthropic.Message;
    try {
      const createParams = {
        model,
        max_tokens: MAX_TOKENS_PER_TURN,
        // cache_control added at runtime; SDK 0.32 types omit it — cast required
        system: [
          { type: 'text' as const, text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
        ] as unknown as Anthropic.TextBlockParam[],
        tools: allToolDefs,
        messages,
      } satisfies Omit<Anthropic.MessageCreateParamsNonStreaming, 'system'> & { system: unknown };
      response = await pRetry(
        () => client.messages.create(createParams as unknown as Anthropic.MessageCreateParamsNonStreaming),
        {
          retries: 3,
          onFailedAttempt: (err) => {
            const status = (err as Error & { status?: number }).status;
            if (status !== undefined && status < 500 && status !== 429) {
              throw err;
            }
          },
        },
      );
    } catch (err) {
      trace.push({ type: 'error', message: `Anthropic API error: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    }

    const turnLatency = Date.now() - turnStart;
    const cacheRead = (response.usage as Anthropic.Usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }).cache_read_input_tokens ?? 0;
    const cacheWrite = (response.usage as Anthropic.Usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0;
    usage.totalInputTokens += response.usage.input_tokens;
    usage.totalOutputTokens += response.usage.output_tokens;
    usage.cacheReadTokens += cacheRead;
    usage.cacheWriteTokens += cacheWrite;
    usage.iterations = iter;

    trace.push({
      type: 'turn_end',
      iteration: iter,
      stopReason: response.stop_reason ?? 'unknown',
      tokensIn: response.usage.input_tokens,
      tokensOut: response.usage.output_tokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      latencyMs: turnLatency,
    });

    // Log server_tool_use / web_search_tool_result blocks (Anthropic handles their execution).
    for (const block of response.content) {
      if ((block as { type: string }).type === 'server_tool_use') {
        const b = block as { name: string; input: unknown };
        trace.push({ type: 'tool_call', iteration: iter, toolName: b.name, input: b.input, ts: Date.now() });
      }
      if ((block as { type: string }).type === 'web_search_tool_result') {
        const b = block as unknown as { content: unknown };
        trace.push({ type: 'tool_result', iteration: iter, toolName: 'web_search', output: b.content, latencyMs: 0, isError: false });
      }
    }

    messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason !== 'tool_use') {
      const answer = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      trace.push({ type: 'final_answer', content: answer });
      return { answer, trace, usage };
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
      toolUses.map(async (use): Promise<Anthropic.ToolResultBlockParam> => {
        trace.push({ type: 'tool_call', iteration: iter, toolName: use.name, input: use.input, ts: Date.now() });
        const tool = toolMap.get(use.name);
        if (!tool) {
          const errMsg = `Unknown tool: ${use.name}`;
          trace.push({ type: 'tool_result', iteration: iter, toolName: use.name, output: errMsg, latencyMs: 0, isError: true });
          return { type: 'tool_result', tool_use_id: use.id, content: errMsg, is_error: true };
        }

        const toolStart = Date.now();
        try {
          const result = await Promise.race([
            tool.handler(use.input, ctx),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Tool ${use.name} timed out after ${perToolTimeoutMs}ms`)), perToolTimeoutMs),
            ),
          ]);
          const latencyMs = Date.now() - toolStart;
          trace.push({ type: 'tool_result', iteration: iter, toolName: use.name, output: result, latencyMs, isError: false });

          const json = JSON.stringify(result);
          const content = json.length > MAX_TOOL_RESULT_CHARS
            ? json.slice(0, MAX_TOOL_RESULT_CHARS) + `\n\n[... truncated. Total: ${json.length} chars]`
            : json;

          return { type: 'tool_result', tool_use_id: use.id, content };
        } catch (err) {
          const latencyMs = Date.now() - toolStart;
          const errMsg = err instanceof Error ? err.message : String(err);
          trace.push({ type: 'tool_result', iteration: iter, toolName: use.name, output: errMsg, latencyMs, isError: true });
          return { type: 'tool_result', tool_use_id: use.id, content: `Error: ${errMsg}`, is_error: true };
        }
      }),
    );

    messages.push({ role: 'user', content: toolResults });
  }

  trace.push({ type: 'error', message: `Reached max iterations (${maxIterations}) without final answer` });
  return {
    answer: '[Agent reached maximum iterations without completing. Try rephrasing the question or breaking it into smaller parts.]',
    trace,
    usage,
  };
}
