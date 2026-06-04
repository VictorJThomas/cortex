import Anthropic from '@anthropic-ai/sdk';
import { db, sql } from '@cortex/db';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
const MODEL = 'claude-sonnet-4-6';

export type GeneratedExample = {
  question: string;
  reference_answer: string;
  golden_chunk_ids: string[];
  golden_files: string[];
  tags: string[];
  difficulty: 'easy' | 'medium' | 'hard';
};

const GENERATOR_PROMPT = `You are helping build a high-quality evaluation dataset for a code Q&A system that answers questions about a specific repository.

Given a batch of related code chunks from this repository, generate {N} diverse developer questions that:
1. A real developer might actually ask while exploring or using this code
2. Are answerable using ONLY the provided chunks (do not invent functionality)
3. Vary in type across the batch: identifier-lookup, mechanism, comparison, debug, and architecture questions

For each question, output:
- "question": the question text
- "reference_answer": a 2-4 sentence answer based strictly on the chunks
- "golden_chunk_ids": list of chunk IDs from the provided batch that contain the answer (1-3 IDs)
- "golden_files": list of file paths from those chunks
- "tags": from this set: ["howto", "identifier", "comparison", "debug", "architecture", "types", "config", "api"]
- "difficulty": "easy" (single-chunk lookup), "medium" (synthesizes 2 chunks), "hard" (requires understanding across multiple chunks)

Hard rules:
- NEVER reference a chunk ID not in the provided batch
- NEVER reference a file path not in the provided batch
- NEVER write a question whose answer requires information outside the batch
- Skip generation if the chunks aren't substantive enough for a meaningful question

Return ONLY valid JSON: an array of {N} objects with the exact keys above. No prose, no markdown fences.`;

type ChunkRow = {
  id: string;
  filePath: string;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
};

export async function generateExamplesForBatch(
  batch: ChunkRow[],
  n: number,
): Promise<GeneratedExample[]> {
  // Shuffle batch order to mitigate position bias (Claude over-picks the first 1-2 chunks).
  const shuffled = [...batch];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const chunkBlock = shuffled.map((c) => `=== CHUNK ${c.id} ===
File: ${c.filePath}:${c.startLine}-${c.endLine}
Symbol: ${c.symbolKind ?? '?'} ${c.symbolName ?? '(none)'}

${c.content.slice(0, 2000)}`).join('\n\n');

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: GENERATOR_PROMPT.replace('{N}', String(n)),
    messages: [{ role: 'user', content: `Chunks:\n\n${chunkBlock}` }],
  });

  const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text).join('');

  // Strip any stray markdown fence
  const cleaned = text.replace(/```json\s*|\s*```/g, '').trim();
  let parsed: GeneratedExample[];
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    console.warn(`[generate] JSON parse failed; skipping batch. First 200 chars: ${cleaned.slice(0, 200)}`);
    return [];
  }

  // Coerce array fields: a model can emit a string/null where an array is expected,
  // which crashes the drizzle array-column insert downstream. Normalize first.
  const normalized = parsed.map((ex) => ({
    ...ex,
    golden_chunk_ids: Array.isArray(ex.golden_chunk_ids) ? ex.golden_chunk_ids : [],
    golden_files: Array.isArray(ex.golden_files) ? ex.golden_files : [],
    tags: Array.isArray(ex.tags) ? ex.tags : [],
  }));

  // Validate: every golden_chunk_id must be in the provided batch
  const batchIds = new Set(batch.map((c) => c.id));
  const validated = normalized.filter((ex) => {
    const idsOk = ex.golden_chunk_ids.every((id) => batchIds.has(id));
    if (!idsOk) {
      console.warn(`[generate] dropping example with invalid chunk IDs: "${ex.question}"`);
      return false;
    }
    return ex.question && ex.reference_answer && ex.golden_chunk_ids.length > 0;
  });

  return validated;
}

// Stratified batch sampling: group chunks by directory + file, pick batches
// that have internal coherence (chunks from the same file or related files)
export async function buildBatches(repositoryId: string, batchSize: number, maxBatches: number) {
  // TABLESAMPLE avoids a full-table sort (ORDER BY spills to disk on large repos).
  // 25% gives ~3k rows on a 13k-chunk repo — plenty for maxBatches files.
  // JS groups by file below, so SQL ordering is not needed.
  const allChunks = (await db.execute(sql`
    SELECT id, file_path AS "filePath", symbol_name AS "symbolName",
           symbol_kind AS "symbolKind", start_line AS "startLine",
           end_line AS "endLine", content
    FROM chunks TABLESAMPLE BERNOULLI(25)
    WHERE repository_id = ${repositoryId}::uuid
      AND length(content) > 200
  `)) as unknown as ChunkRow[];

  // Group by file
  const byFile = new Map<string, ChunkRow[]>();
  for (const c of allChunks) {
    if (!byFile.has(c.filePath)) byFile.set(c.filePath, []);
    byFile.get(c.filePath)!.push(c);
  }

  // Build batches: each batch is one file's chunks (capped at batchSize), with
  // preference for files with multiple chunks (more interesting Q&A)
  const filesByRichness = Array.from(byFile.entries())
    .filter(([_, chunks]) => chunks.length >= 2)
    .sort((a, b) => b[1].length - a[1].length);

  const batches: ChunkRow[][] = [];
  for (const [_, fileChunks] of filesByRichness) {
    if (batches.length >= maxBatches) break;
    // Sample up to batchSize chunks from this file
    const sampled = fileChunks.slice(0, batchSize);
    batches.push(sampled);
  }

  return batches;
}
