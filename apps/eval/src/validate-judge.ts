#!/usr/bin/env node
// Day 4 calibration helper: run the agent on 10 examples, judge each, and print
// answer + scores + reasoning so the author can sanity-check the rubric by hand.
// Usage: tsx apps/eval/src/validate-judge.ts <datasetId> <repositoryId>
import { db, evalExamples, eq } from '@cortex/db';
import { runAgent, searchCodebase, readFile, listDirectory } from '@cortex/agent';
import { judgeAnswer, evalScope } from '@cortex/evals';

function extractRetrievedSnippets(
  trace: unknown[],
  limit: number,
): { filePath: string; content: string }[] {
  const snippets: { filePath: string; content: string }[] = [];
  for (const ev of trace as Array<{ type?: string; toolName?: string; isError?: boolean; output?: { results?: { file_path: string; content: string }[] } }>) {
    if (ev.type === 'tool_result' && ev.toolName === 'search_codebase' && !ev.isError) {
      for (const r of ev.output?.results ?? []) {
        if (snippets.length >= limit) break;
        snippets.push({ filePath: r.file_path, content: r.content });
      }
    }
  }
  return snippets;
}

async function main() {
  const [datasetId, repositoryId] = process.argv.slice(2);
  if (!datasetId || !repositoryId) {
    console.error('Usage: tsx apps/eval/src/validate-judge.ts <datasetId> <repositoryId>');
    process.exit(1);
  }

  const examples = await db.select().from(evalExamples)
    .where(eq(evalExamples.datasetId, datasetId)).limit(10);

  const scope = await evalScope(repositoryId);
  for (const ex of examples) {
    const result = await runAgent({
      question: ex.question,
      tools: [searchCodebase, readFile, listDirectory],
      ctx: { scope, repositoryId, userId: 'eval' },
      opts: { maxIterations: 10, totalTimeoutMs: 90_000 },
    });
    const retrievedSnippets = extractRetrievedSnippets(result.trace, 5);
    const scores = await judgeAnswer({
      question: ex.question,
      referenceAnswer: ex.referenceAnswer,
      goldenFiles: ex.goldenFiles ?? [],
      retrievedSnippets,
      answer: result.answer,
    });
    console.log(`\n=== ${ex.question}`);
    console.log(`ANSWER: ${result.answer.slice(0, 300)}...`);
    console.log(`JUDGE: faithful=${scores.faithfulness} relevant=${scores.relevance} cite=${scores.citation_accuracy}`);
    console.log(`REASONING: ${scores.reasoning}`);
  }
  process.exit(0);
}

main();
