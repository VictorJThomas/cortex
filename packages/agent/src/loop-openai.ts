import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { createOpenAIClient, DEEPSEEK_MODEL } from './client';

// DeepSeek V4 Flash is a reasoning model — hidden reasoning eats the output
// budget, so allow more headroom than the Anthropic per-turn cap.
const OPENAI_MAX_TOKENS = 8192;
import { SYSTEM_PROMPT } from './system-prompt';
import type { Tool, ToolContext } from './tools/types';
import type { StreamEvent, AgentUsage } from './stream-events';
import type { TraceEvent } from './loop';
import { summarizeToolResult } from './tool-summary';
import type { AgentOptions } from './loop';

const MAX_TOOL_RESULT_CHARS = 10_000;

// Translate our Anthropic-shaped tool defs into OpenAI function tools.
function toOpenAITools(tools: Tool[]): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.def.name,
      description: t.def.description ?? undefined,
      parameters: (t.def.input_schema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    },
  }));
}

// Flatten prior conversation (plain role/content) into OpenAI messages.
function toOpenAIHistory(prior: Anthropic.MessageParam[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return prior
    .filter((m) => typeof m.content === 'string')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content as string }));
}

/**
 * DeepSeek (OpenAI-compatible) sibling of streamAgent. Same StreamEvent contract
 * and return shape so the API/UI are provider-agnostic. No Anthropic server tools
 * (web search) — only the custom function tools run here.
 */
export async function* streamAgentOpenAI({
  question, tools, ctx, priorMessages = [], opts = {},
}: {
  question: string;
  tools: Tool[];
  ctx: ToolContext;
  priorMessages?: Anthropic.MessageParam[];
  opts?: AgentOptions;
}): AsyncGenerator<StreamEvent, { trace: TraceEvent[]; usage: AgentUsage; answer: string }, void> {
  const client = createOpenAIClient();
  const model = opts.model ?? DEEPSEEK_MODEL;
  const maxIterations = opts.maxIterations ?? 10;
  const perToolTimeoutMs = opts.perToolTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 120_000;
  const maxInputTokens = opts.maxInputTokens ?? 200_000;

  const startTs = Date.now();
  const trace: TraceEvent[] = [];
  const usage: AgentUsage = { totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0 };
  const toolMap = new Map(tools.map((t) => [t.def.name, t]));
  const openaiTools = toOpenAITools(tools);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...toOpenAIHistory(priorMessages),
    { role: 'user', content: question },
  ];

  let answer = '';

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (Date.now() - startTs > totalTimeoutMs) { yield { type: 'error', message: `Total timeout (${totalTimeoutMs}ms) exceeded` }; break; }
    if (opts.signal?.aborted) { yield { type: 'error', message: 'Aborted by client' }; break; }
    if (usage.totalInputTokens > maxInputTokens) { yield { type: 'error', message: `Input token budget exceeded (${usage.totalInputTokens}/${maxInputTokens})` }; break; }

    yield { type: 'turn_start', iteration: iter };
    usage.iterations = iter;
    const turnStart = Date.now();
    trace.push({ type: 'turn_start', iteration: iter, ts: turnStart });

    const stream = await client.chat.completions.create(
      {
        model,
        max_tokens: opts.maxOutputTokens ?? OPENAI_MAX_TOKENS,
        messages,
        tools: openaiTools,
        stream: true,
        stream_options: { include_usage: true },
      },
      { signal: opts.signal },
    );

    let text = '';
    // Accumulate streamed tool calls by their index.
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: string | null = null;
    let promptTokens = 0, completionTokens = 0, cacheHit = 0;

    for await (const chunk of stream) {
      if (opts.signal?.aborted) { stream.controller.abort(); break; }
      const choice = chunk.choices[0];
      if (choice) {
        const delta = choice.delta;
        if (delta?.content) { text += delta.content; yield { type: 'text_delta', text: delta.content }; }
        for (const tc of delta?.tool_calls ?? []) {
          const slot = toolAcc.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.args += tc.function.arguments;
          toolAcc.set(tc.index, slot);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (chunk.usage) {
        promptTokens = chunk.usage.prompt_tokens ?? 0;
        completionTokens = chunk.usage.completion_tokens ?? 0;
        // DeepSeek context-cache hit count (OpenAI-compatible extension).
        cacheHit = (chunk.usage as { prompt_cache_hit_tokens?: number }).prompt_cache_hit_tokens ?? 0;
      }
    }

    const turnLatency = Date.now() - turnStart;
    // Keep the Anthropic invariant: totalInputTokens EXCLUDES cache reads.
    const uncachedIn = Math.max(0, promptTokens - cacheHit);
    usage.totalInputTokens += uncachedIn;
    usage.totalOutputTokens += completionTokens;
    usage.cacheReadTokens += cacheHit;

    trace.push({
      type: 'turn_end', iteration: iter, stopReason: finishReason ?? 'unknown',
      tokensIn: uncachedIn, tokensOut: completionTokens, cacheReadTokens: cacheHit, cacheWriteTokens: 0, latencyMs: turnLatency,
    });

    const toolCalls = [...toolAcc.values()].filter((t) => t.name);

    // Record the assistant turn (text + any tool calls) for the next round.
    messages.push({
      role: 'assistant',
      content: text || null,
      ...(toolCalls.length
        ? { tool_calls: toolCalls.map((t) => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: t.args || '{}' } })) }
        : {}),
    });

    if (finishReason !== 'tool_calls' || toolCalls.length === 0) {
      answer = text;
      trace.push({ type: 'final_answer', content: answer });
      break;
    }

    for (const call of toolCalls) {
      let input: unknown = {};
      try { input = call.args ? JSON.parse(call.args) : {}; } catch { input = {}; }

      yield { type: 'tool_call_start', toolUseId: call.id, toolName: call.name, input };
      trace.push({ type: 'tool_call', iteration: iter, toolName: call.name, input, ts: Date.now() });

      const tool = toolMap.get(call.name);
      const toolStart = Date.now();

      if (!tool) {
        const msg = `Unknown tool: ${call.name}`;
        yield { type: 'tool_call_end', toolUseId: call.id, toolName: call.name, summary: { kind: 'generic', text: msg }, isError: true, latencyMs: 0 };
        trace.push({ type: 'tool_result', iteration: iter, toolName: call.name, output: msg, latencyMs: 0, isError: true });
        messages.push({ role: 'tool', tool_call_id: call.id, content: msg });
        continue;
      }

      try {
        const result = await Promise.race([
          tool.handler(input, ctx),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`Tool ${call.name} timed out after ${perToolTimeoutMs}ms`)), perToolTimeoutMs)),
        ]);
        const latencyMs = Date.now() - toolStart;
        const summary = summarizeToolResult(call.name, input, result);

        yield { type: 'tool_call_end', toolUseId: call.id, toolName: call.name, summary, isError: false, latencyMs };
        trace.push({ type: 'tool_result', iteration: iter, toolName: call.name, output: result, latencyMs, isError: false });

        const json = JSON.stringify(result);
        const content = json.length > MAX_TOOL_RESULT_CHARS ? json.slice(0, MAX_TOOL_RESULT_CHARS) + `\n\n[... truncated. Total: ${json.length} chars]` : json;
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      } catch (err) {
        const latencyMs = Date.now() - toolStart;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'tool_call_end', toolUseId: call.id, toolName: call.name, summary: { kind: 'generic', text: `Error: ${msg}` }, isError: true, latencyMs };
        trace.push({ type: 'tool_result', iteration: iter, toolName: call.name, output: msg, latencyMs, isError: true });
        messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: ${msg}` });
      }
    }
  }

  return { trace, usage, answer };
}
