import type Anthropic from '@anthropic-ai/sdk';
import pRetry from 'p-retry';
import { computeCost, PRICING, type PricingModel } from '@cortex/shared/pricing';
import { withCacheBreakpoints } from './cache';
import { createClient, DEFAULT_MODEL, MAX_TOKENS_PER_TURN } from './client';
import { SYSTEM_PROMPT } from './system-prompt';
import type { Tool, ToolContext } from './tools/types';
import type { StreamEvent, AgentUsage } from './stream-events';
import { summarizeToolResult } from './tool-summary';
import { countRequest, emptyUsage, didNoWork, estimateTokens, type RequestUsage } from './usage';

export type AgentOptions = {
  model?: string;
  maxIterations?: number;
  perToolTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** Streaming only. Past the total limit, a request this long without an event is ended. */
  stallTimeoutMs?: number;
  /** Streaming only. No request outlasts this, counted from the start of the turn. */
  hardTimeoutMs?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /**
   * USD. No request is sent whose upper estimate, added to what is spent, would pass it.
   * Only runAgent reads it: streamAgent and streamAgentOpenAI ignore it.
   */
  maxCostUsd?: number;
};

/** Starts the message of the `error` event that ends a run at its ceiling. */
export const COST_CEILING_ERROR = 'Cost ceiling';

// The preamble the API adds for tool use is billed and is not part of the request.
const UNSENT_INPUT_TOKENS = 1_000;

/**
 * The most one request is expected to cost: all of it billed as input or as a cache
 * write, whichever is more, and a reply of the full output limit. The token count is
 * the estimate of usage.ts with a margin of 1.5, so two characters per token.
 */
function requestCeilingUsd(body: unknown, model: PricingModel): number {
  const input = Math.ceil(estimateTokens(JSON.stringify(body).length) * 1.5) + UNSENT_INPUT_TOKENS;
  return Math.max(
    computeCost(input, 0, MAX_TOKENS_PER_TURN, model, 0),
    computeCost(0, 0, MAX_TOKENS_PER_TURN, model, input),
  );
}

// The budget is on the whole prompt. `input_tokens` leaves out what is read from or written to the cache.
const promptTokens = (u: AgentResult['usage']) => u.totalInputTokens + u.cacheReadTokens + u.cacheWriteTokens;

export type TraceEvent =
  | { type: 'turn_start'; iteration: number; ts: number }
  | { type: 'turn_end'; iteration: number; stopReason: string; tokensIn: number; tokensOut: number; cacheReadTokens: number; cacheWriteTokens: number; latencyMs: number }
  | { type: 'tool_call'; iteration: number; toolUseId?: string; toolName: string; input: unknown; ts: number }
  | { type: 'tool_result'; iteration: number; toolUseId?: string; toolName: string; output: unknown; latencyMs: number; isError: boolean }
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
  client = createClient(),
  usage = emptyUsage(),
  spend = { unknownUsd: 0 },
}: {
  question: string;
  tools: Tool[];
  serverTools?: AnyToolDef[];
  ctx: ToolContext;
  opts?: AgentOptions;
  priorMessages?: Anthropic.MessageParam[];
  client?: Anthropic;
  /** Running total, updated in place so it survives a throw. */
  usage?: AgentResult['usage'];
  /**
   * Filled only under `maxCostUsd`: the estimates of attempts that failed with an unknown
   * bill. They are not in `usage`. Updated in place, like it.
   */
  spend?: { unknownUsd: number };
}): Promise<AgentResult> {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxIterations = opts.maxIterations ?? 15;
  const perToolTimeoutMs = opts.perToolTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 300_000;
  const maxInputTokens = opts.maxInputTokens ?? 200_000;
  const { maxCostUsd } = opts;
  if (maxCostUsd !== undefined && !Object.hasOwn(PRICING, model)) {
    throw new Error(`A cost ceiling cannot be kept: there is no price for the model ${model}`);
  }
  const spentUsd = () => spend.unknownUsd + computeCost(
    usage.totalInputTokens, usage.cacheReadTokens, usage.totalOutputTokens, model as PricingModel, usage.cacheWriteTokens,
  );

  const startTs = Date.now();
  const trace: TraceEvent[] = [];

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
    const inputTokens = promptTokens(usage);
    if (inputTokens > maxInputTokens) {
      trace.push({ type: 'error', message: `Input token budget exceeded (${inputTokens}/${maxInputTokens})` });
      break;
    }

    const turnStart = Date.now();
    trace.push({ type: 'turn_start', iteration: iter, ts: turnStart });

    let response: Anthropic.Message | null;
    const got: RequestUsage = { received: 0 };
    let sent: unknown;
    let refused = false;
    let overCeiling = '';
    usage.iterations = iter;
    try {
      const createParams = {
        model,
        max_tokens: MAX_TOKENS_PER_TURN,
        // cache_control added at runtime; SDK 0.32 types omit it — cast required
        system: [
          { type: 'text' as const, text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
        ] as unknown as Anthropic.TextBlockParam[],
        tools: allToolDefs,
        messages: withCacheBreakpoints(messages),
      } satisfies Omit<Anthropic.MessageCreateParamsNonStreaming, 'system'> & { system: unknown };
      sent = createParams;
      response = await pRetry(
        // Runs once per attempt, so every retry is checked too.
        async () => {
          const body = createParams as unknown as Anthropic.MessageCreateParamsNonStreaming;
          if (maxCostUsd === undefined) return client.messages.create(body);
          const next = requestCeilingUsd(createParams, model as PricingModel);
          const spent = spentUsd();
          // Written so that a ceiling that is not a number stops too.
          if (!(spent + next <= maxCostUsd)) {
            overCeiling = `${COST_CEILING_ERROR} of $${maxCostUsd} reached: $${spent.toFixed(4)} spent, and the next request could cost $${next.toFixed(4)}`;
            return null;
          }
          try {
            // The SDK's own retries would be sent without this check.
            return await client.messages.create(body, { maxRetries: 0 });
          } catch (err) {
            const status = (err as { status?: number }).status;
            // A server error may have been billed; a 4xx or a connection never made was not.
            if (!didNoWork(err) || (status !== undefined && status >= 500)) spend.unknownUsd += next;
            throw err;
          }
        },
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
      if (response) {
        got.input = response.usage.input_tokens;
        got.output = response.usage.output_tokens;
        got.cacheRead = (response.usage as { cache_read_input_tokens?: number }).cache_read_input_tokens ?? 0;
        got.cacheWrite = (response.usage as { cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0;
      } else {
        // Nothing was sent by this last attempt: countRequest has nothing to add.
        refused = true;
      }
    } catch (err) {
      // Under a ceiling a failed attempt is already in `spend`, and is not counted twice.
      refused = maxCostUsd !== undefined || didNoWork(err);
      trace.push({ type: 'error', message: `Anthropic API error: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    } finally {
      countRequest(usage, sent, got, refused);
    }

    if (!response) {
      trace.push({ type: 'error', message: overCeiling });
      return { answer: '[Stopped at the cost ceiling before an answer was written.]', trace, usage };
    }

    const turnLatency = Date.now() - turnStart;
    const cacheRead = (response.usage as Anthropic.Usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }).cache_read_input_tokens ?? 0;
    const cacheWrite = (response.usage as Anthropic.Usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0;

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
        const b = block as { id: string; name: string; input: unknown };
        trace.push({ type: 'tool_call', iteration: iter, toolUseId: b.id, toolName: b.name, input: b.input, ts: Date.now() });
      }
      if ((block as { type: string }).type === 'web_search_tool_result') {
        const b = block as unknown as { tool_use_id: string; content: unknown };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: b.tool_use_id, toolName: 'web_search', output: b.content, latencyMs: 0, isError: false });
      }
    }

    messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason !== 'tool_use') {
      const answer = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      // Cut off by the length limit: unfinished, like a turn that ran out of time.
      trace.push(response.stop_reason === 'max_tokens' ? { type: 'error', message: 'The answer reached the length limit of one response.' } : { type: 'final_answer', content: answer });
      return { answer, trace, usage };
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
      toolUses.map(async (use): Promise<Anthropic.ToolResultBlockParam> => {
        trace.push({ type: 'tool_call', iteration: iter, toolUseId: use.id, toolName: use.name, input: use.input, ts: Date.now() });
        const tool = toolMap.get(use.name);
        if (!tool) {
          const errMsg = `Unknown tool: ${use.name}`;
          trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: errMsg, latencyMs: 0, isError: true });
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
          trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: result, latencyMs, isError: false });

          const json = JSON.stringify(result);
          const content = json.length > MAX_TOOL_RESULT_CHARS
            ? json.slice(0, MAX_TOOL_RESULT_CHARS) + `\n\n[... truncated. Total: ${json.length} chars]`
            : json;

          return { type: 'tool_result', tool_use_id: use.id, content };
        } catch (err) {
          const latencyMs = Date.now() - toolStart;
          const errMsg = err instanceof Error ? err.message : String(err);
          trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: errMsg, latencyMs, isError: true });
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

/** A limit that ends a turn: reported to the reader and kept in the trace, for after a reload. */
export function limit(trace: TraceEvent[], message: string) {
  trace.push({ type: 'error', message });
  return { type: 'error' as const, message };
}

/**
 * The abort signal of one streamed request: the user's cancel, or the turn's time. The total
 * limit alone does not cut a reply that is still arriving.
 */
export function watchRequest(
  startTs: number,
  limits: { totalTimeoutMs: number; stallTimeoutMs: number; hardTimeoutMs: number },
  cancel?: AbortSignal,
) {
  const late = new AbortController();
  let lastEvent = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const stalled = Math.max(startTs + limits.totalTimeoutMs, lastEvent + limits.stallTimeoutMs);
    const wait = Math.min(startTs + limits.hardTimeoutMs, stalled) - Date.now();
    if (wait <= 0) late.abort();
    else timer = setTimeout(check, wait);
  };
  check();
  return {
    signal: cancel ? AbortSignal.any([cancel, late.signal]) : late.signal,
    seen: () => { lastEvent = Date.now(); },
    stop: () => clearTimeout(timer),
    timedOut: () => late.signal.aborted && !cancel?.aborted,
  };
}

export async function* streamAgent({
  question, tools, serverTools = [], ctx, priorMessages = [], opts = {}, client = createClient(), usage = emptyUsage(),
}: {
  question: string;
  tools: Tool[];
  serverTools?: AnyToolDef[];
  ctx: ToolContext;
  priorMessages?: Anthropic.MessageParam[];
  opts?: AgentOptions;
  client?: Anthropic;
  /** Running total, updated in place so it survives a throw. */
  usage?: AgentUsage;
}): AsyncGenerator<StreamEvent, { trace: TraceEvent[]; usage: AgentUsage; answer: string }, void> {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxIterations = opts.maxIterations ?? 10;
  const perToolTimeoutMs = opts.perToolTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 120_000;
  const maxInputTokens = opts.maxInputTokens ?? 200_000;

  const startTs = Date.now();
  const stallTimeoutMs = opts.stallTimeoutMs ?? 30_000;
  const hardTimeoutMs = opts.hardTimeoutMs ?? 10 * 60_000;
  const trace: TraceEvent[] = [];
  const toolMap = new Map(tools.map((t) => [t.def.name, t]));

  const customDefs: Anthropic.Tool[] = tools.map((t, i, arr) =>
    i === arr.length - 1
      ? ({ ...t.def, cache_control: { type: 'ephemeral' } } as Anthropic.Tool)
      : t.def,
  );
  const allToolDefs = [...customDefs, ...serverTools] as Anthropic.Tool[];

  const messages: Anthropic.MessageParam[] = [
    ...priorMessages,
    { role: 'user', content: question },
  ];

  let answer = '';

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (Date.now() - startTs > totalTimeoutMs) {
      yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`);
      break;
    }
    // A cancelled turn throws. Returning would save the partial answer as a complete one.
    opts.signal?.throwIfAborted();
    const inputTokens = promptTokens(usage);
    if (inputTokens > maxInputTokens) {
      yield limit(trace, `Input token budget exceeded (${inputTokens}/${maxInputTokens})`);
      break;
    }

    yield { type: 'turn_start', iteration: iter };
    usage.iterations = iter;
    const turnStart = Date.now();
    trace.push({ type: 'turn_start', iteration: iter, ts: turnStart });

    const params = {
      model,
      max_tokens: MAX_TOKENS_PER_TURN,
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] as unknown as Anthropic.TextBlockParam[],
      tools: allToolDefs,
      messages: withCacheBreakpoints(messages),
    };
    const got: RequestUsage = { received: 0 };
    let refused = false;
    let response: Anthropic.Message | undefined;
    // Looked at again: an abort during the yields above would not reach a request sent after it.
    opts.signal?.throwIfAborted();
    if (Date.now() - startTs > totalTimeoutMs) { yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`); break; }
    const watch = watchRequest(startTs, { totalTimeoutMs, stallTimeoutMs, hardTimeoutMs }, opts.signal);
    try {
      const stream = client.messages.stream(params as unknown as Anthropic.MessageCreateParamsStreaming, { signal: watch.signal });

      for await (const event of stream) {
        watch.seen();
        const e = event as any;
        // Input is reported as the reply starts, the output count only as it ends.
        if (e.type === 'message_start') {
          got.input = e.message.usage.input_tokens;
          got.cacheRead = e.message.usage.cache_read_input_tokens ?? 0;
          got.cacheWrite = e.message.usage.cache_creation_input_tokens ?? 0;
        } else if (e.type === 'message_delta') {
          got.output = e.usage.output_tokens;
        } else if (e.type === 'content_block_delta') {
          got.received += (e.delta.text ?? e.delta.partial_json ?? e.delta.thinking ?? '').length;
        }
        if (opts.signal?.aborted) { stream.abort(); break; }
        if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
          yield { type: 'text_delta', text: e.delta.text as string };
        }
      }

      // Asked for before the check, or the SDK reports an aborted stream as an unhandled rejection.
      const final = stream.finalMessage();
      final.catch(() => {});
      // The SDK ends the iteration without an error when the request is aborted.
      opts.signal?.throwIfAborted();
      response = await final;
      if (!response.stop_reason) throw new Error('The stream ended before the model finished.');
      got.input = response.usage.input_tokens;
      got.output = response.usage.output_tokens;
      got.cacheRead = (response.usage as { cache_read_input_tokens?: number }).cache_read_input_tokens ?? 0;
      got.cacheWrite = (response.usage as { cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0;
    } catch (err) {
      refused = didNoWork(err);
      // Out of time: the turn ends below, with what it has.
      if (!watch.timedOut()) throw err;
    } finally {
      watch.stop();
      countRequest(usage, params, got, refused);
    }
    if (!response) { yield limit(trace, `Total timeout (${totalTimeoutMs}ms) exceeded`); break; }
    const turnLatency = Date.now() - turnStart;

    const u = response.usage as Anthropic.Usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    trace.push({
      type: 'turn_end', iteration: iter, stopReason: response.stop_reason ?? 'unknown',
      tokensIn: response.usage.input_tokens, tokensOut: response.usage.output_tokens,
      cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, latencyMs: turnLatency,
    });

    for (const block of response.content) {
      if ((block as { type: string }).type === 'server_tool_use') {
        const b = block as unknown as { id: string; name: string; input: unknown };
        trace.push({ type: 'tool_call', iteration: iter, toolUseId: b.id, toolName: b.name, input: b.input, ts: Date.now() });
      }
      if ((block as { type: string }).type === 'web_search_tool_result') {
        const b = block as unknown as { tool_use_id: string; content: unknown };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: b.tool_use_id, toolName: 'web_search', output: b.content, latencyMs: 0, isError: false });
      }
    }

    messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason === 'max_tokens') {
      // Cut off by the length limit: unfinished, like a turn that ran out of time.
      yield limit(trace, 'The answer reached the length limit of one response.');
      break;
    }

    if (response.stop_reason !== 'tool_use') {
      answer = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text).join('\n');
      trace.push({ type: 'final_answer', content: answer });
      break;
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const use of toolUses) {
      yield { type: 'tool_call_start', toolUseId: use.id, toolName: use.name, input: use.input };
      trace.push({ type: 'tool_call', iteration: iter, toolUseId: use.id, toolName: use.name, input: use.input, ts: Date.now() });

      const tool = toolMap.get(use.name);
      const toolStart = Date.now();

      if (!tool) {
        const msg = `Unknown tool: ${use.name}`;
        yield { type: 'tool_call_end', toolUseId: use.id, toolName: use.name, summary: { kind: 'generic', text: msg }, isError: true, latencyMs: 0 };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: msg, latencyMs: 0, isError: true });
        toolResults.push({ type: 'tool_result', tool_use_id: use.id, content: msg, is_error: true });
        continue;
      }

      try {
        const result = await Promise.race([
          tool.handler(use.input, ctx),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`Tool ${use.name} timed out after ${perToolTimeoutMs}ms`)), perToolTimeoutMs)),
        ]);
        const latencyMs = Date.now() - toolStart;
        const summary = summarizeToolResult(use.name, use.input, result);

        yield { type: 'tool_call_end', toolUseId: use.id, toolName: use.name, summary, isError: false, latencyMs };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: result, latencyMs, isError: false });

        const json = JSON.stringify(result);
        const content = json.length > 10_000 ? json.slice(0, 10_000) + `\n\n[... truncated. Total: ${json.length} chars]` : json;
        toolResults.push({ type: 'tool_result', tool_use_id: use.id, content });
      } catch (err) {
        const latencyMs = Date.now() - toolStart;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'tool_call_end', toolUseId: use.id, toolName: use.name, summary: { kind: 'generic', text: `Error: ${msg}` }, isError: true, latencyMs };
        trace.push({ type: 'tool_result', iteration: iter, toolUseId: use.id, toolName: use.name, output: msg, latencyMs, isError: true });
        toolResults.push({ type: 'tool_result', tool_use_id: use.id, content: `Error: ${msg}`, is_error: true });
      }
    }

    messages.push({ role: 'user', content: toolResults });
  }

  opts.signal?.throwIfAborted();
  return { trace, usage, answer };
}
