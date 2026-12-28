import type Anthropic from '@anthropic-ai/sdk';

// The API allows 4 breakpoints in a request. The system prompt and the last tool take two.
const MESSAGE_BREAKPOINTS = 2;

// SDK 0.32 types omit cache_control.
type Block = { type: string; text?: string; content?: unknown; cache_control?: { type: 'ephemeral' } };

/** A copy of the block without any breakpoint, on it or on the blocks of a tool result. */
function unmarked({ cache_control: _, ...block }: Block): Block {
  if (block.type === 'tool_result' && Array.isArray(block.content)) block.content = (block.content as Block[]).map(unmarked);
  return block;
}

/**
 * The messages as they are sent, with a cache breakpoint on the last block of each of the last
 * two user messages. The earlier one is where the previous request wrote its entry, so it is
 * found however many blocks a step added. The given messages are not changed.
 */
export function withCacheBreakpoints(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const view = messages.map(({ role, content }) => {
    // A user string is sent as a block in every request, so it reads the same once its mark moves on.
    if (typeof content === 'string') {
      return { role, content: role === 'user' && content ? [{ type: 'text', text: content }] : content };
    }
    return { role, content: (content as unknown as Block[]).map(unmarked) };
  });

  let left = MESSAGE_BREAKPOINTS;
  for (let i = view.length - 1; i >= 0 && left > 0; i--) {
    const { role, content } = view[i]!;
    if (role !== 'user' || typeof content === 'string') continue;
    // The API refuses a breakpoint on an empty text block.
    const block = [...(content as Block[])].reverse().find((b) => b.type !== 'text' || b.text);
    if (!block) continue;
    block.cache_control = { type: 'ephemeral' };
    left--;
  }
  return view as unknown as Anthropic.MessageParam[];
}
