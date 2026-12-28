// Prompt caching of the conversation. The clients are fakes: nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { computeCost } from '@cortex/shared/pricing';
import { withCacheBreakpoints } from './cache';
import { runAgent, streamAgent, type AgentOptions } from './loop';
import type { Tool, ToolContext } from './tools/types';
import { estimateTokens } from './usage';

const ctx = { repositoryId: 'r', userId: 'u' } as ToolContext;
const MARK = { type: 'ephemeral' };
type Body = { system: unknown[]; tools: unknown[]; messages: { role: string; content: any }[] };

const marks = (value: unknown) => JSON.stringify(value).split('"cache_control"').length - 1;
/** `message:block` of every marked block of the messages. */
const marked = (messages: Body['messages']) =>
  messages.flatMap((m, i) => (Array.isArray(m.content) ? m.content : []).flatMap((b, j) => (b.cache_control ? [`${i}:${j}`] : [])));

const tool = { def: { name: 'noop', input_schema: { type: 'object' } }, handler: async () => ({ ok: true }) } as unknown as Tool;
const use = (id: string) => ({ type: 'tool_use', id, name: 'noop', input: {} });
// Two tool calls in the first step, one in the second, then the answer.
const steps = [
  { content: [use('a'), use('b')], stop_reason: 'tool_use' },
  { content: [use('c')], stop_reason: 'tool_use' },
  { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
];

/** Keeps each body by reference, so a later change to what was sent would show. */
function recording(usage: Record<string, number> = { input_tokens: 1, output_tokens: 1 }) {
  const bodies: Body[] = [];
  const reply = (body: Body) => ({ ...steps[bodies.push(body) - 1]!, usage });
  const client = {
    messages: {
      create: async (body: Body) => reply(body),
      stream: (body: Body) => {
        const message = reply(body);
        return { abort() {}, async *[Symbol.asyncIterator]() {}, finalMessage: async () => message };
      },
    },
  } as unknown as Anthropic;
  return { client, bodies };
}

type Args = { client: Anthropic; priorMessages?: Anthropic.MessageParam[]; opts?: AgentOptions };
const loops = {
  runAgent: (args: Args) => runAgent({ question: 'q', tools: [tool], ctx, ...args }),
  streamAgent: async (args: Args) => {
    const gen = streamAgent({ question: 'q', tools: [tool], ctx, ...args });
    let next = await gen.next();
    while (!next.done) next = await gen.next();
    return next.value;
  },
};

for (const [name, run] of Object.entries(loops)) {
  test(`${name}: requests 1, 2 and 3 mark the last two user messages`, async () => {
    const { client, bodies } = recording();
    await run({ client });
    assert.deepEqual(bodies.map((b) => marked(b.messages)), [['0:0'], ['0:0', '2:1'], ['2:1', '4:0']]);
    assert.deepEqual(bodies.map(marks), [3, 4, 4]);
    for (const body of bodies) assert.equal(marks(body.system) + marks(body.tools), 2);
    // The question keeps one form in every request, also once its mark has moved on.
    assert.deepEqual(bodies[2]!.messages[0]!.content, [{ type: 'text', text: 'q' }]);
  });

  test(`${name}: prior messages stay within 4 marks and are not changed`, async () => {
    const priorMessages = [
      { role: 'user', content: [{ type: 'text', text: 'old', cache_control: MARK }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply', cache_control: MARK }] },
      { role: 'user', content: 'older question' },
      { role: 'assistant', content: 'older answer' },
    ] as unknown as Anthropic.MessageParam[];
    const before = structuredClone(priorMessages);
    const { client, bodies } = recording();
    await run({ client, priorMessages });
    assert.deepEqual(priorMessages, before);
    assert.deepEqual(marked(bodies[0]!.messages), ['2:0', '4:0']);
    assert.deepEqual(bodies.map(marks), [4, 4, 4]);
  });

  test(`${name}: the input budget counts cache reads and writes`, async () => {
    const { client, bodies } = recording({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 20_000 });
    const { trace, usage } = await run({ client, opts: { maxInputTokens: 50_000 } });
    assert.equal(bodies.length, 1);
    // Not the last entry in runAgent, which adds its own line after any limit.
    assert.ok(trace.some((e) => e.type === 'error' && e.message === 'Input token budget exceeded (60010/50000)'));
    assert.equal(usage.totalInputTokens, 10);
  });
}

test('the cost ceiling is estimated on the body that is sent, breakpoints included', async () => {
  const first = recording();
  await loops.runAgent({ client: first.client });
  const input = Math.ceil(estimateTokens(JSON.stringify(first.bodies[0]).length) * 1.5) + 1_000;
  const ceiling = computeCost(0, 0, 4096, 'claude-sonnet-4-6', input);

  const under = recording();
  await loops.runAgent({ client: under.client, opts: { maxCostUsd: ceiling - 1e-9 } });
  assert.equal(under.bodies.length, 0);
  const at = recording();
  await loops.runAgent({ client: at.client, opts: { maxCostUsd: ceiling + 1e-9 } });
  assert.ok(at.bodies.length >= 1);
});

test('a string becomes one marked text block, in the view only', () => {
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'q' }];
  assert.deepEqual(withCacheBreakpoints(messages), [{ role: 'user', content: [{ type: 'text', text: 'q', cache_control: MARK }] }]);
  assert.deepEqual(messages, [{ role: 'user', content: 'q' }]);
});

test('an empty text block is never marked', () => {
  const view = withCacheBreakpoints([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'a' },
    { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'text', text: '' }] },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: '' },
  ]) as Body['messages'];
  assert.deepEqual(marked(view), ['0:0', '2:0']);
  assert.equal(view[4]!.content, '');
});

test('marks inside a tool result are dropped, and the originals keep theirs', () => {
  const messages = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'x', cache_control: MARK }] }] },
  ] as unknown as Anthropic.MessageParam[];
  const before = structuredClone(messages);
  assert.equal(marks(withCacheBreakpoints(messages)), 1);
  assert.deepEqual(messages, before);
});
