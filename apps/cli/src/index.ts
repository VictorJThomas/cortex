import { Command } from 'commander';
import { db, repositories, eq } from '@cortex/db';
import { vectorSearch, ftsSearch, hybridSearch, retrieve, VoyageClient } from '@cortex/embeddings';
import type { RetrievedChunk } from '@cortex/embeddings';
import {
  runAgent, streamAgent,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
  saveTurn,
  type Tool,
} from '@cortex/agent';

const program = new Command();

program
  .name('cortex')
  .description('Cortex hybrid code retrieval CLI')
  .version('1.0.0');

program
  .command('query <repoName> <question>')
  .description('Query a repository with hybrid retrieval')
  .option('-m, --mode <mode>', 'retrieval mode: vector | fts | hybrid | full', 'full')
  .option('-k, --top-k <n>', 'number of results to return', '5')
  .option('--no-rerank', 'skip cross-encoder reranking')
  .action(async (repoName: string, question: string, opts: { mode: string; topK: string; rerank: boolean }) => {
    const topK = Number(opts.topK);
    const mode = opts.mode as 'vector' | 'fts' | 'hybrid' | 'full';

    const [repo] = await db
      .select({ id: repositories.id, status: repositories.status })
      .from(repositories)
      .where(eq(repositories.githubFullName, repoName))
      .limit(1);

    if (!repo) {
      console.error(`Repository "${repoName}" not found. Make sure it is ingested.`);
      process.exit(1);
    }

    if (repo.status !== 'ready') {
      console.error(`Repository status is "${repo.status}". Wait until "ready".`);
      process.exit(1);
    }

    console.log(`\nQuerying "${repoName}" (${mode}) for: ${question}\n`);

    let results: RetrievedChunk[];
    const t0 = Date.now();

    if (mode === 'fts') {
      results = await ftsSearch(repo.id, question, topK);
    } else if (mode === 'vector') {
      const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);
      const [embedding] = await voyage.embed([question], 'query');
      results = await vectorSearch(repo.id, embedding, topK);
    } else if (mode === 'hybrid') {
      const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);
      const [embedding] = await voyage.embed([question], 'query');
      const [vecResults, ftsResults] = await Promise.all([
        vectorSearch(repo.id, embedding, 20),
        ftsSearch(repo.id, question, 20),
      ]);
      results = hybridSearch(vecResults, ftsResults).slice(0, topK);
    } else {
      // full pipeline: hybrid + rerank
      results = await retrieve(repo.id, question, {
        mode: 'full',
        rerank: opts.rerank,
        rerankTopK: topK,
        topK: 20,
      });
    }

    const latency = Date.now() - t0;
    console.log(`${results.length} results in ${latency}ms\n`);
    console.log('─'.repeat(80));

    for (let i = 0; i < results.length; i++) {
      const c = results[i];
      const header = c.symbolName
        ? `[${i + 1}] ${c.filePath} — ${c.symbolKind}: ${c.symbolName} (L${c.startLine}–${c.endLine})`
        : `[${i + 1}] ${c.filePath} (L${c.startLine}–${c.endLine})`;
      console.log(header);
      console.log(`    score: ${c.score.toFixed(4)}  tokens: ${c.tokenCount ?? '?'}`);
      console.log();
      const preview = c.content.slice(0, 400).replace(/\n/g, '\n    ');
      console.log(`    ${preview}${c.content.length > 400 ? '\n    …' : ''}`);
      console.log('─'.repeat(80));
    }

    process.exit(0);
  });

const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';

program
  .command('ask <repoName> <question>')
  .description('Ask Cortex a question. Runs the full agent loop and prints the trace.')
  .option('-q, --quiet', 'only print the final answer')
  .action(async (repoName: string, question: string, opts: { quiet?: boolean }) => {
    const [repo] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.githubFullName, repoName))
      .limit(1);
    if (!repo) {
      console.error(`Repo not found: ${repoName}`);
      process.exit(1);
    }

    const tools: Tool[] = [searchCodebase, readFile, listDirectory, searchGithubIssues];
    const startTs = Date.now();
    const result = await runAgent({
      question,
      tools,
      serverTools: [webSearchDef],
      ctx: { repositoryId: repo.id, userId: SYSTEM_USER_ID },
    });

    if (!opts.quiet) {
      console.log('\n=== TRACE ===');
      for (const ev of result.trace) {
        switch (ev.type) {
          case 'turn_start':
            console.log(`\n[turn ${ev.iteration}] start`);
            break;
          case 'tool_call':
            console.log(`  → ${ev.toolName}(${JSON.stringify(ev.input).slice(0, 120)})`);
            break;
          case 'tool_result': {
            const outStr = typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output);
            console.log(`  ← ${ev.toolName} ${ev.isError ? '[ERROR]' : ''} ${outStr.slice(0, 120)} (${ev.latencyMs}ms)`);
            break;
          }
          case 'turn_end':
            console.log(`[turn ${ev.iteration}] ${ev.stopReason} · in=${ev.tokensIn} (cache_read=${ev.cacheReadTokens}) out=${ev.tokensOut} · ${ev.latencyMs}ms`);
            break;
          case 'error':
            console.log(`[error] ${ev.message}`);
            break;
        }
      }
      console.log('\n=== USAGE ===');
      console.log(`Iterations: ${result.usage.iterations}`);
      console.log(`Tokens: in=${result.usage.totalInputTokens} (cache_read=${result.usage.cacheReadTokens}) out=${result.usage.totalOutputTokens}`);
    }

    console.log('\n=== ANSWER ===\n');
    console.log(result.answer);

    const convId = await saveTurn({
      repositoryId: repo.id,
      userId: SYSTEM_USER_ID,
      question,
      result,
      latencyMs: Date.now() - startTs,
    });
    console.log(`\nSaved to conversation: ${convId}`);
    process.exit(0);
  });

program
  .command('stream-test <repoName> <question>')
  .description('Smoke test streamAgent — prints text deltas + tool events live.')
  .action(async (repoName: string, question: string) => {
    const [repo] = await db.select().from(repositories).where(eq(repositories.githubFullName, repoName)).limit(1);
    if (!repo) { console.error('repo not found'); process.exit(1); }

    const gen = streamAgent({
      question,
      tools: [searchCodebase, readFile, listDirectory, searchGithubIssues],
      serverTools: [webSearchDef],
      ctx: { repositoryId: repo.id, userId: SYSTEM_USER_ID },
    });

    let res = await gen.next();
    while (!res.done) {
      const ev = res.value;
      if (ev.type === 'text_delta') process.stdout.write(ev.text);
      else console.log(`\n[${ev.type}]`, JSON.stringify(ev).slice(0, 160));
      res = await gen.next();
    }
    console.log('\n\n=== USAGE ===');
    console.log(res.value.usage);
    process.exit(0);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
