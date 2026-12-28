// How a turn ends, for both providers. The clients are fakes: nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { runAgent, streamAgent, type AgentOptions } from './loop';
import { streamAgentOpenAI } from './loop-openai';
import type { AgentUsage, StreamEvent } from './stream-events';
import { emptyUsage } from './usage';
import type { Tool, ToolContext } from './tools/types';

const ctx = { repositoryId: 'r', userId: 'u' } as ToolContext;
const usage = { input_tokens: 1, output_tokens: 1 };

async function drain(gen: AsyncGenerator<StreamEvent, unknown, void>, onEvent?: (e: StreamEvent) => void) {
  for (let next = await gen.next(); ; next = await gen.next()) {
    if (next.done) return next.value as { answer: string; trace: { type: string }[] };
    onEvent?.(next.value);
  }
}

/** Like the SDK: an abort ends the iteration without an error. */
function claude(stopReason: string | null, signal?: AbortSignal) {
  return {
    messages: {
      stream: () => ({
        abort() {},
        async *[Symbol.asyncIterator]() {
          for (const text of ['one ', 'two ']) {
            if (signal?.aborted) return;
            yield { type: 'content_block_delta', delta: { type: 'text_delta', text } };
          }
        },
        finalMessage: async () => ({ content: [{ type: 'text', text: 'one two ' }], stop_reason: stopReason, usage }),
      }),
    },
  } as unknown as Anthropic;
}

function openai(finishReason: string | null, signal?: AbortSignal) {
  return {
    chat: {
      completions: {
        create: async () => ({
          controller: new AbortController(),
          async *[Symbol.asyncIterator]() {
            for (const content of ['one ', 'two ']) {
              if (signal?.aborted) return;
              yield { choices: [{ delta: { content }, finish_reason: null }] };
            }
            if (!signal?.aborted && finishReason) yield { choices: [{ delta: {}, finish_reason: finishReason }] };
          },
        }),
      },
    },
  } as unknown as OpenAI;
}

const loops = {
  claude: (end: string | null, signal?: AbortSignal) =>
    streamAgent({ question: 'q', tools: [], ctx, opts: { signal }, client: claude(end, signal) }),
  deepseek: (end: string | null, signal?: AbortSignal) =>
    streamAgentOpenAI({ question: 'q', tools: [], ctx, opts: { signal }, client: openai(end, signal) }),
};
const FINISHED = { claude: 'end_turn', deepseek: 'stop' };

for (const [name, run] of Object.entries(loops) as [keyof typeof loops, (typeof loops)['claude']][]) {
  test(`${name}: a finished stream ends with a final answer`, async () => {
    const result = await drain(run(FINISHED[name]));
    assert.equal(result.answer, 'one two ');
    assert.equal(result.trace.at(-1)?.type, 'final_answer');
  });

  test(`${name}: cancelling while text is streaming does not pass as a complete answer`, async () => {
    for (const afterText of ['one ', 'two ']) {
      const abort = new AbortController();
      await assert.rejects(drain(run(FINISHED[name], abort.signal), (e) => {
        if (e.type === 'text_delta' && e.text === afterText) abort.abort();
      }), { name: 'AbortError' });
    }
  });

  test(`${name}: a stream that ends without saying why is a failure`, async () => {
    await assert.rejects(drain(run(null)), /ended before the model finished/);
  });
}

test('claude: cancelling during a tool call throws instead of returning a partial turn', async () => {
  const abort = new AbortController();
  const tool = { def: { name: 'noop', input_schema: { type: 'object' } }, handler: async () => { abort.abort(); return {}; } } as unknown as Tool;
  const client = {
    messages: {
      stream: () => ({
        abort() {},
        async *[Symbol.asyncIterator]() {},
        finalMessage: async () => ({ content: [{ type: 'tool_use', id: 't1', name: 'noop', input: {} }], stop_reason: 'tool_use', usage }),
      }),
    },
  } as unknown as Anthropic;
  await assert.rejects(drain(streamAgent({ question: 'q', tools: [tool], ctx, opts: { signal: abort.signal }, client })), { name: 'AbortError' });
});

// What a request that did not finish is counted as.
const start = { type: 'message_start', message: { usage: { input_tokens: 700, output_tokens: 1, cache_read_input_tokens: 300, cache_creation_input_tokens: 20 } } };
const delta = (text: string) => ({ type: 'content_block_delta', delta: { type: 'text_delta', text } });

function claudeEvents(events: unknown[], fail?: Error) {
  return {
    messages: {
      stream: () => ({
        abort() {},
        async *[Symbol.asyncIterator]() {
          yield* events;
          if (fail) throw fail;
        },
        finalMessage: async () => { throw new Error('not finished'); },
      }),
    },
  } as unknown as Anthropic;
}

test('claude: a cut request counts the reported input and an estimate of the output', async () => {
  const usage = emptyUsage();
  const client = claudeEvents([start, delta('x'.repeat(300))], new Error('connection reset'));
  await assert.rejects(drain(streamAgent({ question: 'q', tools: [], ctx, client, usage })));
  assert.equal(usage.totalInputTokens, 700);
  assert.equal(usage.cacheReadTokens, 300);
  assert.equal(usage.cacheWriteTokens, 20);
  assert.equal(usage.totalOutputTokens, 100);
});

test('claude: cancelling keeps what was used', async () => {
  const usage = emptyUsage();
  const abort = new AbortController();
  const client = claudeEvents([start, delta('one '), delta('two ')]);
  await assert.rejects(drain(streamAgent({ question: 'q', tools: [], ctx, client, usage, opts: { signal: abort.signal } }), (e) => {
    if (e.type === 'text_delta') abort.abort();
  }));
  assert.equal(usage.totalInputTokens, 700);
  assert.ok(usage.totalOutputTokens > 0);
});

test('a request the provider turned down counts nothing, one with no answer at all does not count as zero', async () => {
  const refused = emptyUsage();
  await assert.rejects(drain(streamAgent({ question: 'q', tools: [], ctx, usage: refused, client: claudeEvents([], Object.assign(new Error('bad request'), { status: 400 })) })));
  assert.equal(refused.totalInputTokens + refused.totalOutputTokens, 0);
  const lost = emptyUsage();
  await assert.rejects(drain(streamAgent({ question: 'q', tools: [], ctx, usage: lost, client: claudeEvents([], new Error('connection reset')) })));
  assert.ok(lost.totalInputTokens > 0 && lost.totalOutputTokens > 0);
});

test('deepseek: usage only comes at the end, so a cut request is estimated', async () => {
  const usage = emptyUsage();
  const abort = new AbortController();
  await assert.rejects(drain(streamAgentOpenAI({ question: 'q', tools: [], ctx, usage, client: openai('stop', abort.signal), opts: { signal: abort.signal } }), (e) => {
    if (e.type === 'text_delta') abort.abort();
  }));
  assert.ok(usage.totalInputTokens > 0 && usage.totalOutputTokens > 0);
});

test('an answer cut off by the length limit is not a final answer', async () => {
  for (const gen of [loops.claude('max_tokens'), loops.deepseek('length')]) {
    const events: StreamEvent[] = [];
    const result = await drain(gen, (e) => events.push(e));
    assert.equal(result.trace.some((e) => e.type === 'final_answer'), false);
    assert.equal(events.at(-1)?.type, 'error');
  }
});

test('the reason an answer was cut off is saved with it', async () => {
  for (const gen of [loops.claude('max_tokens'), loops.deepseek('length')]) {
    const { trace } = await drain(gen);
    assert.deepEqual(trace.at(-1), { type: 'error', message: 'The answer reached the length limit of one response.' });
  }
});

test('runAgent: the same, and finished requests stay counted when a later one fails', async () => {
  const reply = (stop_reason: string, content: unknown[]) => ({ content, stop_reason, usage: { input_tokens: 50, output_tokens: 5 } });
  const cut = await runAgent({ question: 'q', tools: [], ctx, client: { messages: { create: async () => reply('max_tokens', [{ type: 'text', text: 'half' }]) } } as unknown as Anthropic });
  assert.equal(cut.answer, 'half');
  assert.equal(cut.trace.some((e) => e.type === 'final_answer'), false);

  const usage = emptyUsage();
  let calls = 0;
  const client = {
    messages: {
      create: async () => {
        if (calls++) throw Object.assign(new Error('bad request'), { status: 400 });
        return reply('tool_use', [{ type: 'tool_use', id: 't1', name: 'missing', input: {} }]);
      },
    },
  } as unknown as Anthropic;
  await assert.rejects(runAgent({ question: 'q', tools: [], ctx, client, usage }));
  assert.equal(usage.totalInputTokens, 50);
  assert.equal(usage.totalOutputTokens, 5);
});

// The real SDKs against an address nothing listens on: the errors they actually throw.
test('a connection that never reached the provider counts nothing', async () => {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((done) => probe.close(done));

  for (const baseURL of [`http://127.0.0.1:${port}`, 'http://no-such-host.invalid']) {
    const options = { apiKey: 'test', baseURL, maxRetries: 0 };
    for (const run of [
      (usage: AgentUsage) => streamAgent({ question: 'q', tools: [], ctx, usage, client: new Anthropic(options) }),
      (usage: AgentUsage) => streamAgentOpenAI({ question: 'q', tools: [], ctx, usage, client: new OpenAI(options) }),
    ]) {
      const usage = emptyUsage();
      await assert.rejects(drain(run(usage)));
      assert.equal(usage.totalInputTokens + usage.totalOutputTokens, 0, baseURL);
    }
  }
});

// The cost ceiling. A first request of an empty question is estimated near $0.07.
type Step = { status: number } | 'search' | 'answer';

/** A client that plays the steps in turn and keeps what it was asked. */
function scripted(steps: Step[], inputTokens = 1) {
  const calls: unknown[] = [];
  const client = {
    messages: {
      create: async (_body: unknown, options?: unknown) => {
        const step = steps[Math.min(calls.push(options) - 1, steps.length - 1)];
        if (typeof step === 'object') throw Object.assign(new Error(`status ${step.status}`), step);
        return {
          content: [step === 'search' ? { type: 'tool_use', id: 't', name: 'none', input: {} } : { type: 'text', text: 'done' }],
          stop_reason: step === 'search' ? 'tool_use' : 'end_turn',
          usage: { input_tokens: inputTokens, output_tokens: 1 },
        };
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const ask = (client: Anthropic, maxCostUsd?: number, spend?: { unknownUsd: number }) =>
  runAgent({ question: 'q', tools: [], ctx, opts: { maxCostUsd }, client, spend });
const ceilingError = (trace: { type: string; message?: string }[]) => {
  assert.ok(!trace.some((e) => e.type === 'final_answer'));
  assert.match(trace.at(-1)?.message ?? '', /^Cost ceiling of \$/);
};

test('a ceiling stops before the request that would pass it', async () => {
  // The first request used 100,000 input tokens: $0.30.
  const { client, calls } = scripted(['search', 'answer'], 100_000);
  const result = await ask(client, 0.35);
  assert.equal(calls.length, 1);
  assert.equal(result.usage.totalInputTokens, 100_000);
  ceilingError(result.trace);
});

test('a ceiling below the first request sends nothing', async () => {
  const { client, calls } = scripted(['answer']);
  const result = await ask(client, 0.01);
  assert.equal(calls.length, 0);
  assert.equal(result.usage.totalInputTokens, 0);
  ceilingError(result.trace);
});

test('an attempt with an unknown bill counts against the ceiling, so its retry may not be sent', async () => {
  const { client, calls } = scripted([{ status: 500 }, 'answer']);
  const spend = { unknownUsd: 0 };
  const result = await ask(client, 0.1, spend);
  assert.equal(calls.length, 1);
  assert.ok(spend.unknownUsd > 0.06 && spend.unknownUsd < 0.1);
  assert.equal(result.usage.totalInputTokens, 0);
  ceilingError(result.trace);
});

test('a refused attempt costs nothing against the ceiling', async () => {
  const { client, calls } = scripted([{ status: 429 }, 'answer']);
  const spend = { unknownUsd: 0 };
  const result = await ask(client, 0.1, spend);
  assert.equal(calls.length, 2);
  assert.equal(spend.unknownUsd, 0);
  assert.equal(result.answer, 'done');
});

test('under a ceiling the SDK does not retry on its own', async () => {
  let sent = 0;
  const client = new Anthropic({ apiKey: 'test', fetch: async () => { sent++; return new Response('', { status: 500 }); } });
  // Room for two attempts: the SDK's own two retries would make it six.
  ceilingError((await ask(client, 0.18)).trace);
  assert.equal(sent, 2);
});

test('without a ceiling nothing changes', async () => {
  const { client, calls } = scripted(['search', 'answer'], 1_000_000);
  const result = await runAgent({ question: 'q', tools: [], ctx, opts: { maxInputTokens: 5_000_000 }, client });
  assert.deepEqual(calls, [undefined, undefined]);
  assert.equal(result.answer, 'done');
});

test('a ceiling for a model without a price is refused', async () => {
  const { client, calls } = scripted(['answer']);
  await assert.rejects(runAgent({ question: 'q', tools: [], ctx, opts: { model: 'other', maxCostUsd: 1 }, client }), /no price/);
  assert.equal(calls.length, 0);
});

/** A model that opens a stream, sends what it is given and then nothing more. */
async function silentModel(events: [string, object][]) {
  const server = createHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    for (const [event, data] of events) res.write(`${event && `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const close = () => { server.closeAllConnections(); server.close(); };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

// One word of an answer, and something after it: the SDKs hand an event on only once more bytes follow.
const oneWord = {
  claude: [
    ['message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'one ' } }],
    ['ping', { type: 'ping' }],
  ],
  deepseek: [
    ['', { choices: [{ index: 0, delta: { content: 'one ' }, finish_reason: null }] }],
    ['', { choices: [] }],
  ],
} satisfies Record<keyof typeof loops, [string, object][]>;

const connect = {
  claude: (url: string, total: AgentUsage, opts: AgentOptions) =>
    streamAgent({ question: 'q', tools: [], ctx, opts, usage: total, client: new Anthropic({ apiKey: 'test', baseURL: url }) }),
  deepseek: (url: string, total: AgentUsage, opts: AgentOptions) =>
    streamAgentOpenAI({ question: 'q', tools: [], ctx, opts, usage: total, client: new OpenAI({ apiKey: 'test', baseURL: url }) }),
};

for (const name of ['claude', 'deepseek'] as const) {
  for (const [sends, events] of [['nothing', []], ['one word and then nothing', oneWord[name]]] as const) {
    test(`${name}: cancelling ends a request that sends ${sends}`, { timeout: 5000 }, async () => {
      const model = await silentModel([...events]);
      const total = emptyUsage();
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 300);
      try {
        await assert.rejects(drain(connect[name](model.url, total, { signal: abort.signal })));
        assert.ok(total.totalInputTokens > 0);
      } finally {
        clearTimeout(timer);
        model.close();
      }
    });

    test(`${name}: the time limit ends a request that sends ${sends}`, { timeout: 5000 }, async () => {
      const model = await silentModel([...events]);
      const total = emptyUsage();
      let text = '';
      try {
        const result = await drain(connect[name](model.url, total, { totalTimeoutMs: 300, stallTimeoutMs: 300 }), (e) => {
          if (e.type === 'text_delta') text += e.text;
        });
        assert.deepEqual(result.trace.at(-1), { type: 'error', message: 'Total timeout (300ms) exceeded' });
        assert.equal(text, events.length ? 'one ' : '');
        assert.ok(total.totalInputTokens > 0);
      } finally {
        model.close();
      }
    });
  }
}

/** A model that sends a word every 50 ms: `words` of them and then the end, or words for ever. */
async function steadyModel(name: keyof typeof loops, words = Infinity) {
  const server = createHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = ([event, data]: [string, object]) => res.write(`${event && `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`);
    const [word, after] = oneWord[name].slice(-2) as [string, object][];
    oneWord[name].slice(0, -2).forEach((e) => send(e as [string, object]));
    let sent = 0;
    const beat = setInterval(() => {
      if (sent++ < words) return void send(word);
      clearInterval(beat);
      if (name === 'claude') {
        send(['content_block_stop', { type: 'content_block_stop', index: 0 }]);
        send(['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }]);
        send(['message_stop', { type: 'message_stop' }]);
      } else {
        send(['', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]);
      }
      res.end();
    }, 50);
    res.on('close', () => clearInterval(beat));
    send(after);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const close = () => { server.closeAllConnections(); server.close(); };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

for (const name of ['claude', 'deepseek'] as const) {
  test(`${name}: a reply that is still arriving at the time limit is allowed to finish`, { timeout: 8000 }, async () => {
    const model = await steadyModel(name, 20);
    try {
      const result = await drain(connect[name](model.url, emptyUsage(), { totalTimeoutMs: 200, stallTimeoutMs: 600 }));
      assert.equal(result.answer, 'one '.repeat(20));
      assert.equal(result.trace.at(-1)?.type, 'final_answer');
      assert.equal(result.trace.some((e) => e.type === 'error'), false);
    } finally {
      model.close();
    }
  });

  test(`${name}: a reply that never ends is ended by the absolute limit`, { timeout: 8000 }, async () => {
    const model = await steadyModel(name);
    let text = '';
    try {
      const result = await drain(connect[name](model.url, emptyUsage(), { totalTimeoutMs: 200, stallTimeoutMs: 600, hardTimeoutMs: 800 }), (e) => {
        if (e.type === 'text_delta') text += e.text;
      });
      assert.deepEqual(result.trace.at(-1), { type: 'error', message: 'Total timeout (200ms) exceeded' });
      assert.match(text, /^(one ){2,}$/);
    } finally {
      model.close();
    }
  });

  test(`${name}: cancelling ends a reply that is still arriving`, { timeout: 8000 }, async () => {
    const model = await steadyModel(name);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 300);
    try {
      await assert.rejects(drain(connect[name](model.url, emptyUsage(), { signal: abort.signal })));
    } finally {
      clearTimeout(timer);
      model.close();
    }
  });
}
