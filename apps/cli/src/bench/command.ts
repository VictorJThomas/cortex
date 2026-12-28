// cortex bench retrieval. The summary of a run holds counts and configuration only, no project,
// path or question, so it can be quoted; names stay in the results file. --check is for the
// author and does print project names and the paths of development anchors. Errors may name a project.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import type { Voyage } from '@cortex/embeddings';
import { configPath, loadConfig } from '@cortex/shared/local-config';
import type { VoyageModel } from '@cortex/shared/pricing';
import { matchConfig, rowsOf, viewOf, type Local } from '@cortex/local';
import { reporting, withDatabase } from '../local';
import { registerAgentCommands } from './agent';
import { count, evalsDir, gitState, money, readQuestions, table } from './shared';
import type { Floor, Mode, RowResult, Variant } from './run';

type View = Awaited<ReturnType<typeof viewOf>>;

type Options = {
  check?: boolean;
  yes?: boolean;
  mode?: string;
  variants?: string;
  sweepCandidates?: string;
  floorRerank?: string;
  floorSimilarity?: string;
  floorTerms?: string;
};

function list<T extends string>(value: string | undefined, valid: readonly T[], option: string): T[] | undefined {
  const given = value?.split(',').map((v) => v.trim());
  const wrong = given?.find((v) => !valid.includes(v as T));
  if (wrong !== undefined) throw new Error(`${option}: "${wrong}" is not one of ${valid.join(', ')}`);
  return given && [...new Set(given as T[])];
}

function numbers(value: string | undefined, option: string, whole = false): number[] | undefined {
  return value?.split(',').map((v) => {
    const n = Number(v);
    if (v.trim() === '' || !Number.isFinite(n) || n < 0 || (whole && (!Number.isInteger(n) || n < 1))) {
      throw new Error(`${option}: "${v}" is not ${whole ? 'a whole number above 0' : 'a number of 0 or more'}`);
    }
    return n;
  });
}

async function retrieval(options: Options) {
  // Log lines must not land in the summary.
  process.env.LOG_STDERR = '1';
  loadConfig();
  await withDatabase(async (local) => {
    // Every configured project gets its row, whose id its lock is taken by.
    const configured = await matchConfig(local);
    const rows = await rowsOf(local);
    const projects = configured.map(({ name, embed }) => (
      { name, sourceId: rows.find((r) => r.name === name)!.id, embed: embed === true }));

    const { holdProjects } = await import('./run');
    // From before the anchors are looked up to the end: a sync would change the chunk ids.
    const held = await holdProjects(projects);
    try {
      // Read under the locks: what may be read, by the config as it is now.
      const view = await viewOf(local);
      if (view.configured.some((name) => !projects.some((p) => p.name === name))) {
        throw new Error('A project was added to the config while the run started. Try again');
      }
      const allowed = view.path;
      await measure(options, local, view, projects.map((p) => ({
        ...p,
        synced: view.names.includes(p.name),
        readable: allowed && ((file: string) => allowed(file, p.sourceId)),
      })), held.assertHeld);
    } finally {
      await held.release();
    }
  });
}

/**
 * Throws once something the run reads or sends is not allowed any more: a file excluded,
 * embeddings switched off, a project changed or removed. By the rule the searches use.
 */
function confirming(
  view: View, projects: readonly { name: string; sourceId: string; embed: boolean }[],
  files: readonly { sourceId: string; file: string }[],
) {
  return () => {
    const now = view.current();
    for (const { name, sourceId, embed } of projects) {
      if (embed && !now.send(sourceId)) {
        throw new Error(`Embeddings were turned off for "${name}", or it changed in the config, during the run, so it stopped`);
      }
      if (!files.every((f) => f.sourceId !== sourceId || now.read(f.file, sourceId))) {
        throw new Error(`The config of "${name}" changed during the run and excludes files it was reading, so it stopped`);
      }
    }
  };
}

async function measure(
  options: Options, local: Local, view: View, projects: import('./run').BenchProject[],
  assertHeld: () => Promise<void>,
) {
  // Never benchmarked against an index the config no longer describes.
  const behind = projects.filter((p) => !p.synced).map((p) =>
    `"${p.name}" is not indexed as the config says now (never synced, or changed since): run cortex sync`);
  if (behind.length > 0 && !options.check) throw new Error(behind.join('\n'));
  const { parseQuestions, checkAnchors, developmentOnly, PLANNED, SPLITS, TYPES } = await import('./questions');
  const { indexState, readableFiles, planRows, runRows, summarize, FLOOR_READERS, MODES, MODELS, VARIANT_NAMES } = await import('./run');
  const parsed = parseQuestions(readQuestions());
  const checked = await checkAnchors(parsed.questions, projects);
  const stale = behind.map((message) => ({ id: 'file', message }));
  const problems: typeof checked.problems = [...parsed.problems, ...stale, ...checked.problems];
  const state = await indexState(projects, view.path);
  // Question files kept inside a project answer their own search.
  for (const project of state.filter((p) => p.knowledge)) {
    problems.push({
      id: 'file',
      message: `project "${project.name}" has evals/knowledge/ indexed, which spoils the results: add `
        + `"exclude": ["**/evals/knowledge"] to it in ${configPath()} and run cortex sync`,
    });
  }
  const holdout = new Set(parsed.questions.filter((q) => q.split === 'holdout').map((q) => q.id));

  if (options.check) {
    for (const { id, message } of problems) console.log(`${id}: ${message}`);
    const tally = (field: 'split' | 'type', values: readonly (keyof typeof PLANNED)[]) =>
      values.map((v) => `${v} ${parsed.questions.filter((q) => q[field] === v).length} of ${PLANNED[v]}`).join(', ');
    // Questions with a problem of form are not counted until it is fixed.
    console.log(tally('split', SPLITS));
    console.log(tally('type', TYPES));
    console.log(problems.length === 0
      ? `${count(parsed.questions.length, 'question')}, no problems. Checked against the index as of the last sync.`
      : `${count(problems.length, 'problem')}.`);
    if (problems.length > 0) process.exitCode = 1;
    return;
  }

  const blocking = problems.filter((p) => !p.holdoutAnchor);
  const holdoutBroken = new Set(problems.filter((p) => p.holdoutAnchor).map((p) => p.id)).size;
  if (blocking.length > 0) {
    throw new Error(`The question file has ${count(blocking.length, 'problem')}. See: cortex bench retrieval --check`);
  }
  const questions = developmentOnly(parsed.questions, checked.gold);
  if (questions.length === 0) throw new Error('No development questions yet');

  const candidates = numbers(options.sweepCandidates, '--sweep-candidates', true);
  const rerank = numbers(options.floorRerank, '--floor-rerank');
  const similarity = numbers(options.floorSimilarity, '--floor-similarity');
  const terms = numbers(options.floorTerms, '--floor-terms');
  const sweep = !!(candidates || rerank || similarity || terms);
  const { REUSE } = await import('@cortex/context');
  const floors: Floor[] = (rerank ?? [REUSE.floor.rerank]).flatMap((r) =>
    (similarity ?? [REUSE.floor.similarity]).flatMap((s) =>
      (terms ?? [REUSE.floor.terms]).map((t) => ({ rerank: r, similarity: s, terms: t }))));
  // A sweep is of the product's own search unless told otherwise.
  const modes: Mode[] = list(options.mode, MODES, '--mode') ?? (sweep ? ['full'] : [...MODES]);
  const variants: Variant[] = list(options.variants, VARIANT_NAMES, '--variants')
    ?? (sweep ? ['current'] : [...VARIANT_NAMES]);
  const planned = planRows(projects, { modes, variants, candidates, floors });
  if (planned.length === 0) throw new Error('No project has embeddings on, so only --mode bm25 can run');
  // A floor that nothing reads would fill the table with equal lines, as if it did not matter.
  for (const [given, floor] of [[rerank, 'rerank'], [similarity, 'similarity'], [terms, 'terms']] as const) {
    const readers = FLOOR_READERS[floor];
    if (given && !planned.some((row) => readers.includes(row.mode))) {
      throw new Error(`--floor-${floor} is read only by ${readers.join(', ')}, and this sweep has none of them: see --mode`);
    }
  }

  const { openCache, newGuard, COST_MARGIN } = await import('./cache');
  const cache = openCache(path.join(evalsDir(), 'cache'));
  const confirm = confirming(view, projects, await readableFiles(projects, view.path));
  const input = {
    workspaceId: local.workspaceId, projects, questions, rows: planned, cache,
    path: view.path, current: view.current, confirm,
  };

  const plan = await runRows({ ...input, voyage: null });
  const estimated = plan.reduce((sum, r) => sum + r.usd, 0);
  console.log(`${count(questions.length, 'development question')}; ${count(holdout.size, 'holdout question')} not run`
    + `${holdoutBroken > 0 ? ` (${holdoutBroken} with problems, see --check)` : ''}.`);
  console.log(`${count(projects.length, 'project')}, ${projects.filter((p) => !p.embed).length} with embeddings off, `
    + 'which no row that sends text reads.');
  console.log('\nEstimated cost at list price, without what is cached (a row does not repeat what one above it pays for):');
  console.log(table([['configuration', 'candidates', 'cost'], ...plan.map((r) => [r.row.label, r.row.candidates, money(r.usd)])]));
  console.log(`total ${money(estimated)}`);
  if (estimated > 0) {
    console.log(`The estimate is made from characters and is not a ceiling. A run stops before a request that would `
      + `take the spend more than ${COST_MARGIN * 100}% above it.`);
  }

  // Rows without a variant send nothing, and then the plan is already the run.
  let results: RowResult[] = plan;
  if (planned.some((row) => row.variant)) {
    if (estimated > 0 && !options.yes) {
      console.log('\nNothing was sent. To pay this and run, add --yes. It sends the development questions and the text '
        + 'of projects with embeddings to Voyage AI.');
      process.exitCode = 1;
      return;
    }
    const { VoyageClient } = await import('@cortex/embeddings');
    const key = process.env.VOYAGE_API_KEY;
    // With everything cached nothing is sent, so no key is needed.
    if (!key && estimated > 0) throw new Error('VOYAGE_API_KEY is not set');
    const voyage = (model: VoyageModel): Voyage => new VoyageClient(key ?? '', {
      embedModel: model === MODELS.previous ? MODELS.previous : MODELS.current,
    });
    const guard = newGuard(estimated, confirm);
    try {
      results = await runRows({ ...input, voyage, guard });
    } catch (err) {
      console.error(`Spent ${money(guard.spent)} before it stopped, at list price`
        + `${guard.unknown ? ', counting the estimate for requests that reported no tokens' : ''}. What was answered is cached.`);
      throw err;
    }
  }
  const spent = results.reduce((sum, r) => sum + r.usd, 0);
  const costUnknown = results.some((r) => r.costUnknown);
  const summaries = results.map(summarize);

  const createdAt = new Date().toISOString();
  const file = path.join(evalsDir(), 'results', `${createdAt.replace(/[:.]/g, '-')}-retrieval.json`);
  await assertHeld();
  confirm();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    createdAt,
    git: gitState(),
    models: MODELS,
    strategy: REUSE,
    sweep,
    projects: state.map(({ knowledge: _, ...project }) => project),
    questions: { development: questions.length, holdoutNotRun: holdout.size },
    cost: { estimatedUsd: estimated, spentUsd: spent, unknown: costUnknown },
    rows: results.map((r, i) => ({
      label: r.row.label,
      mode: r.row.mode,
      variant: r.row.variant,
      candidates: r.row.candidates,
      projects: projects.filter((p) => r.row.sourceIds.includes(p.sourceId)).map((p) => p.name),
      summary: summaries[i],
      latencyMs: r.latencyMs,
      usd: r.usd,
      questions: r.questions,
    })),
  }, null, 2)}\n`);

  const of = (n: number, total: number) => `${n} of ${total}`;
  const mean = (n: number | null | undefined) => (typeof n === 'number' ? n.toFixed(2) : '-');
  console.log('');
  if (sweep) {
    const lines = results.flatMap((r, i) => summaries[i].packs.map((p) => {
      const s = summaries[i];
      // "-" where the mode does not read the floor.
      const floor = (name: keyof Floor) => (FLOOR_READERS[name].includes(r.row.mode) ? p.floor[name] : '-');
      return [
        r.row.label, r.row.candidates, floor('rerank'), floor('similarity'), floor('terms'),
        of(s.found[10], s.scored), mean(s.metrics.mrr), of(p.anchorsIn, s.anchorCount), of(p.withAnchor, s.scored),
        of(p.noAnswerEmpty, s.noAnswer), p.medianItems, p.medianTokens, r.latencyMs.median,
      ];
    }));
    console.log(table([
      ['configuration', 'candidates', 'rerank', 'similarity', 'terms', 'found@10', 'MRR', 'anchors in pack',
        'questions with an anchor', 'no answer: empty pack', 'items (median)', 'tokens (median)', 'median ms'],
      // Floors a row does not read leave equal lines.
      ...new Map(lines.map((line) => [JSON.stringify(line), line])).values(),
    ]));
    console.log('\nNothing was changed. The floors in use stay until a person changes them.');
  } else {
    console.log(table([
      ['configuration', 'questions', 'found@5', 'found@10', 'anchors@5', 'anchors@10', 'P@5', 'MRR', 'nDCG@10',
        'anchors in pack', 'no answer: empty pack', 'median ms', 'p95 ms'],
      ...results.map((r, i) => {
        const s = summaries[i];
        return [
          r.row.label, of(s.questions, s.questions + s.leftOut), of(s.found[5], s.scored), of(s.found[10], s.scored),
          of(s.anchors[5], s.anchorCount), of(s.anchors[10], s.anchorCount), mean(s.metrics.precision_at_k[5]),
          mean(s.metrics.mrr), mean(s.metrics.ndcg_at_k[10]), of(s.packs[0].anchorsIn, s.anchorCount),
          of(s.packs[0].noAnswerEmpty, s.noAnswer), r.latencyMs.median, r.latencyMs.p95,
        ];
      }),
    ]));
    console.log('\nbm25 has no prefix or model variants: it sends nothing and indexes the path either way.\n'
      + 'Rows other than "current" search vectors in this process, so their latency is not the product\'s.\n'
      + 'With this few questions a difference of one or two can be luck.');
  }
  console.log(`Spent ${money(spent)}${costUnknown ? ' or more: a request reported no tokens' : ''}.`);
  process.stderr.write(`Results: ${file}\n`);
}

export function registerBenchCommands(program: Command) {
  const bench = program.command('bench').description('Measure Cortex on your own questions');
  registerAgentCommands(bench);
  bench.command('retrieval')
    .description('Run the development questions of evals/reuse.json through each search configuration')
    .option('--check', 'only validate the question file; shows no search result')
    .option('-y, --yes', 'pay the estimated cost')
    .option('--mode <list>', 'bm25, vector, hybrid, full (default all; a sweep: full)')
    .option('--variants <list>', 'current, current-no-prefix, previous, previous-no-prefix (default all; a sweep: current)')
    .option('--sweep-candidates <list>', 'compare candidate counts, e.g. 20,40,80')
    .option('--floor-rerank <list>', 'compare floors of the rerank score')
    .option('--floor-similarity <list>', 'compare floors of the similarity')
    .option('--floor-terms <list>', 'compare floors of matched terms')
    .action(reporting(retrieval));
}
