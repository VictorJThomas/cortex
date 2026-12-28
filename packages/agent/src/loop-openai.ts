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
import { limit, watchRequest } from './loop';
import { summarizeToolResult } from './tool-summary';
import { countRequest, emptyUsage, didNoWork, type RequestUsage } from './usage';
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
  question, tools, ctx, priorMessages = [], opts = {}, client = createOpenAIClient(), usage = emptyUsage(),
}: {
  question: string;
  tools: Tool[];
  ctx: ToolContext;
  priorMessages?: Anthropic.MessageParam[];
  opts?: AgentOptions;
  client?: OpenAI;
  /** Running total, updated in place so it survives a throw. */
  usage?: AgentUsage;
}): AsyncGenerator<StreamEvent, { trace: TraceEvent[]; usage: AgentUsage; answer: string }, void> {
  const model = opts.model ?? DEEPSEEK_MODEL;
  const maxIterations = opts.maxIterations ?? 10;
  const perToolTimeoutMs = opts.perToolTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 120_000;
  const maxInputTokens = opts.maxInputTokens ?? 200_000;

  const startTs = Date.now();
  const stallTimeoutMs = opts.stallTimeoutMs ?? 30_000;
  const hardTimeoutMs = opts.hardTimeoutMs ?? 10 * 60_000;
  const trace: TraceEvent[] = [];
  const toolMap = new Map(tools.map((t) => [t.def.name, t]));
  const openaiTools = toOpenAITools(tools);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...toOpenAIHistory(priorMessages),
    { role: 'user', content: question },
  ];

  let answer = '';

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (Date.now() - startTs > totalTimeoutMs) { yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`); break; }
    // A cancelled turn throws. Returning would save the partial answer as a complete one.
    opts.signal?.throwIfAborted();
    if (usage.totalInputTokens > maxInputTokens) { yield limit(trace, `Input token budget exceeded (${usage.totalInputTokens}/${maxInputTokens})`); break; }

    yield { type: 'turn_start', iteration: iter };
    usage.iterations = iter;
    const turnStart = Date.now();
    trace.push({ type: 'turn_start', iteration: iter, ts: turnStart });

    const params = {
      model,
      max_tokens: opts.maxOutputTokens ?? OPENAI_MAX_TOKENS,
      messages,
      tools: openaiTools,
      stream: true as const,
      stream_options: { include_usage: true },
    };

    let text = '';
    // Accumulate streamed tool calls by their index.
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: string | null = null;
    // Usage only arrives after the last choice, so a cut request is estimated.
    const got: RequestUsage = { received: 0 };
    let refused = false;

    // Looked at again: an abort during the yields above would not reach a request sent after it.
    opts.signal?.throwIfAborted();
    if (Date.now() - startTs > totalTimeoutMs) { yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`); break; }
    const watch = watchRequest(startTs, { totalTimeoutMs, stallTimeoutMs, hardTimeoutMs }, opts.signal);
    try {
      const stream = await client.chat.completions.create(params, { signal: watch.signal });

      for await (const chunk of stream) {
        watch.seen();
        const choice = chunk.choices[0];
        const delta = choice?.delta;
        got.received += (delta?.content?.length ?? 0)
          + ((delta as { reasoning_content?: string } | undefined)?.reasoning_content?.length ?? 0)
          + (delta?.tool_calls ?? []).reduce((n, tc) => n + (tc.function?.arguments?.length ?? 0), 0);
        if (chunk.usage) {
          // DeepSeek context-cache hit count (OpenAI-compatible extension).
          const hit = (chunk.usage as { prompt_cache_hit_tokens?: number }).prompt_cache_hit_tokens ?? 0;
          // Keep the Anthropic invariant: input EXCLUDES cache reads.
          got.input = Math.max(0, (chunk.usage.prompt_tokens ?? 0) - hit);
          got.output = chunk.usage.completion_tokens ?? 0;
          got.cacheRead = hit;
        }
        if (opts.signal?.aborted) { stream.controller.abort(); break; }
        if (!choice) continue;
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

      // The SDK ends the iteration without an error when the request is aborted.
      opts.signal?.throwIfAborted();
      if (!finishReason) throw new Error('The stream ended before the model finished.');
    } catch (err) {
      refused = didNoWork(err);
      // Out of time: the turn ends below, with what it has.
      if (!watch.timedOut()) throw err;
    } finally {
      watch.stop();
      countRequest(usage, params, got, refused);
    }
    // Every request that ends without a reason threw above; only the time limit gets this far.
    if (!finishReason) { yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`); break; }

    const turnLatency = Date.now() - turnStart;

    trace.push({
      type: 'turn_end', iteration: iter, stopReason: finishReason,
      tokensIn: got.input ?? 0, tokensOut: got.output ?? 0, cacheReadTokens: got.cacheRead ?? 0, cacheWriteTokens: 0, latencyMs: turnLatency,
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

    if (finishReason === 'length') {
      // Cut off by the length limit: unfinished, like a turn that ran out of time.
      yield limit(trace, 'The answer reached the length limit of one response.');
      break;
    }

    if (finishReason !== 'tool_calls' || toolCalls.length === 0) {
      answer = text;
      trace.push({ type: 'final_answer', content: answer });
      break;
    }

    for (const call of toolCalls) {
      let input: unknown = {};
      try { input = call.args ? JSON.parse(call.args) : {}; } catch { input = {}; }

      yield { type: 'tool_call_start', toolUseId: call.id, toolName: call.name, input };
      trace.push({ type: 'tool_call', iteration: iter, toolUseId: call.id, toolName: call.name, input, ts: Date.now() });

      const tool = toolMap.get(call.name);
      const toolStart = Date.now();

      if (!tool) {
        const msg = `Unknown tool: ${call.name}`;
        yield { type: 'tool_call_end', toolUseId: call.id, toolName: call.name, summary: { kind: 'generic', text: msg }, isError: true, latencyMs: 0 };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: call.id, toolName: call.name, output: msg, latencyMs: 0, isError: true });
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
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: call.id, toolName: call.name, output: result, latencyMs, isError: false });

        const json = JSON.stringify(result);
        const content = json.length > MAX_TOOL_RESULT_CHARS ? json.slice(0, MAX_TOOL_RESULT_CHARS) + `\n\n[... truncated. Total: ${json.length} chars]` : json;
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      } catch (err) {
        const latencyMs = Date.now() - toolStart;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'tool_call_end', toolUseId: call.id, toolName: call.name, summary: { kind: 'generic', text: `Error: ${msg}` }, isError: true, latencyMs };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: call.id, toolName: call.name, output: msg, latencyMs, isError: true });
        messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: ${msg}` });
      }
    }
  }

  opts.signal?.throwIfAborted();
  return { trace, usage, answer };
}
