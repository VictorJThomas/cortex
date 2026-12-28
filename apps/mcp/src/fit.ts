/** Quotes in rank order while they fit, then pointers to the rest, all within one byte budget. */
export function fitBlocks(hits: readonly { block: string; pointer: string }[], budget: number) {
  const blocks: string[] = [];
  const pointers: string[] = [];
  let unlisted = 0;
  let bytes = 0;
  const fits = (line: string) => {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > budget) return false;
    bytes += size;
    return true;
  };
  for (const { block, pointer } of hits) {
    if (fits(block)) blocks.push(block);
    else if (fits(pointer)) pointers.push(pointer);
    else unlisted++;
  }
  return { blocks, pointers, unlisted };
}
