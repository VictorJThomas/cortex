// `cortex bench agent` (T19): each question under each condition with headless Claude Code.
// Every finished run is a file of its own, so a benchmark that stops is taken up where it was.
import { execFileSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Command } from 'commander';
import { configDir, loadConfig, type LocalProject } from '@cortex/shared/local-config';
import { voyageCost, type VoyageModel } from '@cortex/shared/pricing';
import { matchConfig, rowsOf, viewOf, type Local } from '@cortex/local';
import { reporting, withDatabase } from '../local';
import {
  arguments_, claudeEnv, claudeVersion, denyRules, findClaude, runClaude, CONDITIONS, IsolationError, RunFailed,
  type Answer, type Condition, type ToolCall,
} from './claude';
import { canary, CanaryFailed } from './canary';
import { deniedPaths } from './denied';
import { grade, report } from './grade';
import type { Question } from './questions';
import {
  appendJsonLine, count, evalsDir, gitState, money, readJsonLines, readQuestions, writeJson,
} from './shared';

const REPO = path.resolve(__dirname, '../../../..');
const MCP = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'apps/mcp/src/index.ts')];
/** After this many failures in a row, something is wrong that another run will not fix. */
const MAX_FAILURES = 3;
const CHECK_CAP = 0.5;
// A guess: no run has been measured.
const RUN_CAP = 1;

const PROMPT = `Answer the question below about the user's own projects, which are in these folders. Use only what you find in them, never general knowledge.
Name the file, with its path inside the project, for everything you say.
If the projects do not answer the question, say "Not found".

Folders:
{folders}

Question: {question}`;

/** What each is called when it has changed. */
const INPUTS = {
  questions: 'the questions', limit: '--questions', config: 'the config', index: 'the index', model: 'the model',
  maxTurns: '--max-turns', maxUsdPerRun: '--max-usd-per-run', prompt: 'the prompt', claude: 'the Claude Code version', code: 'the code', apiKey: '--api-key',
};
type Input = keyof typeof INPUTS;

export type Manifest = {
  id: string;
  createdAt: string;
  split: 'development' | 'holdout';
  /** Of the holdout: 1, or more when it was run again. */
  round: number;
  seed: number;
  model: string;
  maxTurns: number;
  /** The same for every run, so that no condition gets more than another. */
  maxUsdPerRun: number;
  claudeVersion: string;
  git: ReturnType<typeof gitState>;
  questions: Question[];
  /** A hash of each thing that must not change while the benchmark runs. */
  inputs: Record<Input, string>;
  order: { file: string; questionId: string; condition: Condition }[];
};
export type Run = {
  condition: Condition;
  questionId: string;
  anchorsCited: number;
  /** What the run's MCP server asked of Voyage, counted there; null without a server. */
  voyage: { requests: number; usd: number } | null;
  finishedAt: string;
} & Omit<Answer, 'calls'>;

type Spend = { attempt: string; state: 'started' | 'ended'; budget?: number; usd?: number | null; voyageUsd?: number };
type Held = { holdout: string; benchmark: string; round: number };

type Options = {
  model: string;
  maxTurns: string;
  maxUsd?: string;
  maxUsdPerRun?: string;
  yes?: boolean;
  questions?: string;
  holdout?: boolean;
  holdoutAgain?: boolean;
  new?: boolean;
  seed?: string;
  claude?: string;
  apiKey?: boolean;
  timeoutMinutes: string;
};

function number(value: string, option: string, whole = true): number {
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) {
    throw new Error(`${option}: "${value}" is not ${whole ? 'a whole number' : 'a number'} above 0`);
  }
  return n;
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Mulberry32: the same seed gives the same order. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The code that runs, with what is not committed: two states of it do not mix. */
function codeVersion() {
  const git = gitState();
  let diff: string | null = null;
  if (git.dirty) {
    try {
      diff = hash(execFileSync('git', ['-C', REPO, 'diff', 'HEAD'],
        { encoding: 'utf8', timeout: 30_000, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
      process.stderr.write('git diff did not answer: the version of the code is only partly known\n');
    }
  }
  return { ...git, diff };
}

/** What `git status` says of each folder, asked without writing to it; null when it is not a repository. */
function folderStates(projects: readonly LocalProject[]) {
  return projects.map(({ root }) => {
    try {
      return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, 'status', '--porcelain', '--', '.'],
        { encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  });
}

/** What the counter of the MCP server wrote. No file, or no first line: nothing is known. */
function readVoyage(file: string): { requests: number; replies: number; usd: number } {
  const lines = readJsonLines<{ counting?: boolean; request?: boolean; model?: string; tokens?: number | null }>(file);
  if (!lines.some((l) => l.counting)) throw new RunFailed('The MCP server did not count its Voyage requests');
  return {
    requests: lines.filter((l) => l.request).length,
    replies: lines.filter((l) => l.model).length,
    usd: lines.reduce((sum, l) => sum + (l.model && l.tokens ? voyageCost(l.model as VoyageModel, l.tokens) : 0), 0),
  };
}

/** Why a run of C cannot be taken to have used Voyage as configured; null when it can. */
function voyageProblem(
  voyage: { requests: number; replies: number }, calls: readonly ToolCall[], embedded: readonly string[],
): string | null {
  if (voyage.requests > voyage.replies) {
    return `${count(voyage.requests - voyage.replies, 'Voyage request')} without a successful reply`;
  }
  // A search that failed, or that no file matched, had nothing to send.
  const searched = calls.some((call) => /^mcp__cortex__(search|get_context)$/.test(call.name) && !call.isError
    && !call.result.includes('No file matched path_glob')
    && ((call.input.projects as string[] | undefined)?.length
      ? (call.input.projects as string[]).some((name) => embedded.includes(name)) : embedded.length > 0));
  return searched && voyage.requests === 0
    ? 'it searched a project with embeddings and made no request to Voyage' : null;
}

/**
 * What the runs of this question file have cost. An attempt without a reported cost counts as
 * the cap it was given.
 */
function spent(file: string) {
  const lines = readJsonLines<Spend>(file);
  const ended = new Map(lines.filter((l) => l.state === 'ended').map((l) => [l.attempt, l]));
  let usd = 0;
  let unknown = 0;
  for (const { attempt, budget = 0 } of lines.filter((l) => l.state === 'started')) {
    const end = ended.get(attempt);
    const voyage = end?.voyageUsd ?? 0;
    if (typeof end?.usd !== 'number') unknown++;
    usd += (end?.usd ?? budget) + voyage;
  }
  return { usd, unknown };
}

const inside = (dir: string, file: string) => {
  const relative = path.relative(dir, file);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
};

async function agent(options: Options) {
  process.env.LOG_STDERR = '1';
  const maxTurns = number(options.maxTurns, '--max-turns');
  const timeoutMs = number(options.timeoutMinutes, '--timeout-minutes', false) * 60_000;
  const maxUsd = options.maxUsd === undefined ? null : number(options.maxUsd, '--max-usd', false);
  const maxUsdPerRun = options.maxUsdPerRun === undefined
    ? RUN_CAP : number(options.maxUsdPerRun, '--max-usd-per-run', false);
  if (maxUsd !== null && maxUsdPerRun > maxUsd) {
    throw new Error(`--max-usd-per-run is ${money(maxUsdPerRun)}${options.maxUsdPerRun === undefined ? ', the default' : ''}; `
      + `it must be at most --max-usd (${money(maxUsd)})`);
  }
  const limit = options.questions === undefined ? null : number(options.questions, '--questions');
  if (options.holdoutAgain && !options.holdout) throw new Error('--holdout-again goes with --holdout');
  if (options.holdout && limit !== null) throw new Error('--questions is not for the holdout: it is run whole, once');
  loadConfig();
  await withDatabase(async (local) => {
    const configured = await matchConfig(local);
    const rows = await rowsOf(local);
    const projects = configured.map(({ name, embed }) => (
      { name, sourceId: rows.find((r) => r.name === name)!.id, embed: embed === true }));
    // Only now: these open the database, whose address open() has set.
    const { holdProjects } = await import('./run');
    const { COST_MARGIN } = await import('./cache');
    // For all of it: a sync would change what B and C see between two runs.
    const held = await holdProjects(projects);
    try {
      await benchmark(local, projects, held.assertHeld, {
        ...options, maxTurns, timeoutMs, maxUsd, limit, margin: COST_MARGIN,
        maxUsdPerRun, defaultCap: options.maxUsdPerRun === undefined,
      });
    } finally {
      await held.release();
    }
  });
}

type Settled = Omit<Options, 'maxTurns' | 'maxUsd' | 'maxUsdPerRun' | 'questions'> & {
  maxTurns: number; maxUsd: number | null; maxUsdPerRun: number; defaultCap: boolean;
  limit: number | null; timeoutMs: number; margin: number;
};

async function benchmark(
  local: Local, projects: { name: string; sourceId: string; embed: boolean }[],
  assertHeld: () => Promise<void>, options: Settled,
) {
  const split = options.holdout ? 'holdout' as const : 'development' as const;
  const view = await viewOf(local);
  const config = loadConfig().projects;
  const behind = projects.filter((p) => !view.names.includes(p.name));
  if (behind.length > 0 || view.configured.length !== projects.length) {
    throw new Error(`${behind.map((p) => `"${p.name}"`).join(', ') || 'A project'} is not indexed as the config says now: run cortex sync`);
  }
  const home = fs.realpathSync.native(configDir());
  const roots = config.map((p) => fs.realpathSync.native(p.root));
  if (roots.some((root) => inside(root, home) || inside(home, root))) {
    throw new Error('A project folder and the Cortex config folder are inside one another: the agent would read the answers');
  }

  const { parseQuestions, checkAnchors } = await import('./questions');
  const { indexState } = await import('./run');
  const text = readQuestions();
  const parsed = parseQuestions(text);
  const checkable = projects.map((p) => ({
    ...p, synced: true, readable: view.path && ((file: string) => view.path!(file, p.sourceId)),
  }));
  const checked = await checkAnchors(parsed.questions, checkable);
  // What is wrong with the holdout does not stop a development run, which never reads it.
  const blocking = [...parsed.problems, ...checked.problems.filter((p) => split === 'holdout' || !p.holdoutAnchor)];
  if (blocking.length > 0) {
    throw new Error(`The question file has ${count(blocking.length, 'problem')}. See: cortex bench retrieval --check`);
  }
  const state = await indexState(checkable, view.path);
  if (state.some((p) => p.knowledge)) {
    throw new Error('A project has evals/knowledge/ indexed, which spoils the results: exclude it and run cortex sync');
  }
  const stale = state.find((p) => p.embed && p.current < p.chunks);
  if (stale) throw new Error(`"${stale.name}" has chunks without a current vector, so C would not be whole: run cortex sync`);
  const embedded = projects.filter((p) => p.embed).length;
  // Those whose search must reach Voyage.
  const sending = state.filter((p) => p.embed && p.chunks > 0).map((p) => p.name);

  const questions = parsed.questions.filter((q) => q.split === split).slice(0, options.limit ?? undefined);
  if (questions.length === 0) throw new Error(`No ${split} questions yet`);

  const claude = findClaude(options.claude);
  const version = await claudeVersion(claude);
  const git = codeVersion();
  // A change in any of these starts a new benchmark. The index itself is in it by what it holds.
  const contents = await local.t.db.execute<{ id: string; digest: string }>(local.t.sql`
    select repository_id as id, md5(string_agg(path || ':' || content_hash, ',' order by path)) as digest
    from documents where repository_id = any(${`{${projects.map((p) => p.sourceId).join(',')}}`}::uuid[])
    group by repository_id order by repository_id`);
  const configKey = () => hash(loadConfig().projects);
  const startConfig = configKey();
  const byId = (list: readonly Question[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  const inputs: Manifest['inputs'] = {
    questions: hash(byId(questions)), limit: hash(options.limit), config: startConfig, index: hash([...contents]),
    model: hash(options.model), maxTurns: hash(options.maxTurns), maxUsdPerRun: hash(options.maxUsdPerRun), prompt: hash(PROMPT), claude: hash(version),
    code: hash(git), apiKey: hash(options.apiKey === true),
  };
  const changed = (since: Manifest) => (Object.keys(INPUTS) as Input[])
    .filter((key) => since.inputs[key] !== inputs[key]).map((key) => INPUTS[key]).join(', ');

  const agentDir = path.join(evalsDir(), 'agent');
  const ledgerFile = path.join(agentDir, 'holdout.jsonl');
  // One ledger for the question file, so that the limit holds across benchmarks.
  const spendFile = path.join(agentDir, 'spend.jsonl');
  const read = (name: string) => {
    const file = path.join(agentDir, name, 'benchmark.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest : null;
  };
  const made = (fs.existsSync(agentDir) ? fs.readdirSync(agentDir) : []).map(read)
    .filter((m): m is Manifest => m !== null && m.split === split)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const unfinished = (m: Manifest) => m.order.some(({ file }) => !fs.existsSync(path.join(agentDir, m.id, 'runs', file)));

  // The holdout is its own questions: an edit elsewhere in the file does not make another.
  const holdout = hash(byId(parsed.questions.filter((q) => q.split === 'holdout')));
  const last = split === 'holdout'
    ? readJsonLines<Held>(ledgerFile).filter((e) => e.holdout === holdout).at(-1) : undefined;
  let existing: Manifest | null = null;
  let round = 1;
  if (last) {
    // Taking up a round that stopped is not another one.
    const stopped = read(last.benchmark);
    const open = stopped !== null && unfinished(stopped);
    if (open && !changed(stopped)) {
      existing = stopped;
      round = stopped.round;
      console.log(`Taking up round ${round} of the holdout, which stopped.`);
    } else if (options.holdoutAgain) {
      round = last.round + 1;
      console.log(`Starting round ${round} of the holdout${open
        ? `; round ${last.round} stopped and cannot be taken up, as ${changed(stopped)} changed` : ''}.`);
    } else if (open) {
      throw new Error(`Since the holdout began, ${changed(stopped)} changed, so it cannot be taken up. `
        + 'To run it again from the start, which is recorded, add --holdout-again');
    } else {
      throw new Error('The holdout of these questions has been run already. It is meant to be used once: '
        + 'to run it again, which is recorded, add --holdout-again');
    }
  } else if (!options.new) {
    existing = made.filter((m) => changed(m) === '').at(-1) ?? null;
    if (!existing && made.length > 0) {
      const latest = made.at(-1)!;
      throw new Error(`Since benchmark ${latest.id} began, ${changed(latest)} changed, so it cannot be taken up. `
        + 'To start a new one add --new');
    }
  }
  const base = hash(inputs).slice(0, 12);
  let id = existing?.id ?? base;
  for (let n = 2; !existing && fs.existsSync(path.join(agentDir, id)); n++) id = `${base}-r${n}`;
  const record = split === 'holdout' && !existing;
  const dir = path.join(agentDir, id);
  const manifestFile = path.join(dir, 'benchmark.json');
  const seed = existing?.seed ?? (options.seed === undefined ? randomInt(2 ** 31) : number(options.seed, '--seed'));
  if (options.seed !== undefined && existing && number(options.seed, '--seed') !== existing.seed) {
    throw new Error(`This benchmark was started with seed ${existing.seed}`);
  }
  const manifest: Manifest = existing ?? {
    id, createdAt: new Date().toISOString(), split, round, seed, model: options.model, maxTurns: options.maxTurns,
    maxUsdPerRun: options.maxUsdPerRun, claudeVersion: version, git, questions, inputs,
    order: shuffled(questions.flatMap((q, i) => CONDITIONS.map((condition) => (
      { file: `q${i + 1}-${condition}.json`, questionId: q.id, condition }))), seed),
  };

  const runFile = (file: string) => path.join(dir, 'runs', file);
  const pending = manifest.order.filter(({ file }) => !fs.existsSync(runFile(file)));
  const finished = manifest.order.filter(({ file }) => fs.existsSync(runFile(file)))
    .map(({ file }) => JSON.parse(fs.readFileSync(runFile(file), 'utf8')) as Run);
  const before = spent(spendFile);
  const mean = finished.reduce((sum, r) => sum + r.costUsd, 0) / finished.length;
  console.log(`Benchmark ${id}: ${count(questions.length, `${split} question`)} x 3 conditions = `
    + `${count(manifest.order.length, 'run')}, ${pending.length} to do. Model ${options.model}, ${version}, `
    + `at most ${options.maxTurns} turns, seed ${seed}.`);
  if (!existing) {
    console.log('Before them, 1 check run in a synthetic folder shows that the deny rules hold; it counts against the limit.');
  }
  console.log(finished.length > 0
    ? `Estimate: ${money(mean * pending.length)}, from the mean of ${count(finished.length, 'finished run')} of this benchmark.`
    : 'Estimate: unknown, no run of this benchmark has finished.');
  console.log(`Limit: ${options.maxUsd === null ? 'none given' : money(options.maxUsd)}; spent so far on this question `
    + `file ${money(before.usd)}${before.unknown > 0
      ? `, ${count(before.unknown, 'attempt')} with no reported cost counted as its own cap` : ''}.`);
  // Claude Code looks at a cap after each response, so a run can pass it by what one response costs.
  const spare = options.maxUsdPerRun * options.margin;
  console.log(`Cap: ${money(options.maxUsdPerRun)} per run${options.defaultCap ? ' (the default, not measured)' : ''}, the same `
    + `in every condition. A run can pass it by the cost of one response, so it starts only with ${money(spare)} to spare.`);
  const checkCap = existing ? 0 : Math.min(CHECK_CAP, options.maxUsdPerRun);
  const worst = checkCap + pending.length * options.maxUsdPerRun;
  if (pending.length > 0) {
    console.log(`Worst case ${money(worst)}: ${existing ? '' : `the check run (${money(checkCap)}) and `}`
      + `${count(pending.length, 'run')} x ${money(options.maxUsdPerRun)}; --max-usd is `
      + `${options.maxUsd === null ? 'not given' : money(options.maxUsd)}.`);
    const needed = before.usd + worst + spare;
    if (options.maxUsd !== null && needed > options.maxUsd) {
      console.log(`--max-usd cannot cover all runs: it needs ${money(needed)}, what is spent and to spare included, `
        + 'if every run reaches its cap.');
    }
  }
  console.log('Until it is finished, do not run cortex sync, and close other sessions that have the Cortex server, '
    + 'which syncs by itself: after a change to the index it cannot be taken up.');
  console.log('Costs are the list prices Claude Code reports. A subscription account does not pay them; the runs '
    + 'count against its usage limits.');
  if (embedded > 0) console.log('C also sends each question, and what it searches for, to Voyage AI.');
  if (pending.length === 0) {
    console.log('Every run is finished: cortex bench grade, then cortex bench report.');
    return;
  }
  if (!options.yes || options.maxUsd === null) {
    console.log('\nNothing was run. To run it, add --yes and --max-usd <n>.');
    process.exitCode = 1;
    return;
  }
  if (embedded > 0 && !process.env.VOYAGE_API_KEY) {
    throw new Error('VOYAGE_API_KEY is not set, so C would search by keyword only');
  }

  // The agent starts in an empty folder, and what configures it is outside that folder.
  const temporary = (name: string) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const work = temporary('agent-run-');
  const setup = temporary('agent-setup-');
  const maxUsd = options.maxUsd;
  /** Whether a run with this cap can start without passing the limit. */
  const fits = (cap: number) => spent(spendFile).usd + cap * (1 + options.margin) <= maxUsd + 1e-9;
  /** Every run is written down before it starts, with the most it may spend. */
  const attempt = (budget: number) => {
    const name = randomUUID();
    appendJsonLine(spendFile, { attempt: name, state: 'started', budget });
    return (usd: number | null, voyageUsd = 0) =>
      appendJsonLine(spendFile, { attempt: name, state: 'ended', usd, voyageUsd });
  };
  const env = (condition: Condition) => claudeEnv(condition, process.env, { repo: REPO, apiKey: options.apiKey === true });
  const settingsFile = (name: string, deny: string[]) => {
    const text = JSON.stringify({ permissions: { deny } });
    // Claude Code does not read a larger one.
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) {
      throw new Error('Too many files to deny one by one: exclude the folders that hold them in the config');
    }
    const file = path.join(setup, name);
    fs.writeFileSync(file, text);
    return file;
  };

  /** Throws unless a run in a synthetic folder could not read what is denied there. */
  const check = async () => {
    const folder = temporary('agent-check-');
    try {
      const test = canary(folder);
      // A check costs cents; without a reported cost, its cap is what counts.
      const budget = Math.min(CHECK_CAP, options.maxUsdPerRun);
      if (!fits(budget)) throw new CanaryFailed('the limit leaves nothing for it');
      const end = attempt(budget);
      let output = '';
      let answered: Answer | null = null;
      let failure: RunFailed | undefined;
      try {
        answered = await runClaude({
          claude, condition: 'A', timeoutMs: options.timeoutMs, cwd: work, env: env('A'), prompt: test.prompt,
          onOutput: (text) => { output += text; },
          args: arguments_({
            condition: 'A', model: options.model, maxTurns: 10, budgetUsd: budget, folders: [folder],
            settings: settingsFile('check.json', test.deny),
          }),
        });
        end(answered.costUsd);
      } catch (err) {
        if (!(err instanceof RunFailed)) throw err;
        failure = err;
        end(err.costUsd);
      }
      test.judge(output, answered, failure);
      console.log(`check run passed, ${money(answered!.costUsd)}`);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };

  // Written down only when a run is about to see a question: until then a holdout is not used up.
  let started = existing !== null;
  const start = () => {
    if (started) return;
    if (record) {
      appendJsonLine(ledgerFile, { holdout, benchmark: id, round, again: round > 1, at: new Date().toISOString() });
    }
    writeJson(manifestFile, manifest);
    started = true;
  };

  let folders: (string | null)[] | undefined;
  let failures = 0;
  let voyageFailures = 0;
  let failed = 0;
  let modelUsed = finished[0]?.model;
  try {
    if (!existing) await check();
    folders = folderStates(config);
    const refused = [];
    for (const [i, project] of config.entries()) {
      refused.push({ ...project, root: roots[i], denied: await deniedPaths({ ...project, root: roots[i] }) });
    }
    const settings = settingsFile('settings.json', denyRules(refused));
    const prompt = PROMPT.replace('{folders}', () => config.map((p, i) => `- ${p.name}: ${roots[i]}`).join('\n'));
    for (const [at, next] of pending.entries()) {
      if (configKey() !== startConfig) throw new Error('The config changed, so the benchmark stopped');
      await assertHeld();
      const budgetUsd = options.maxUsdPerRun;
      if (!fits(budgetUsd)) {
        console.log(`Stopped at the limit of ${money(maxUsd)}: ${money(spent(spendFile).usd)} spent, `
          + `${pending.length - at} runs not started.`);
        process.exitCode = 1;
        break;
      }
      const { condition } = next;
      const question = manifest.questions.find((q) => q.id === next.questionId)!;
      const voyageLog = path.join(setup, `voyage-${at}.jsonl`);
      const mcpConfig = path.join(setup, `mcp-${at}.json`);
      if (condition !== 'A') {
        writeJson(mcpConfig, { mcpServers: { cortex: {
          type: 'stdio',
          command: process.execPath,
          args: [...MCP, '--frozen', '--voyage-log', voyageLog, ...(condition === 'B' ? ['--keyword-only'] : [])],
          env: { CORTEX_CONFIG_DIR: home },
        } } });
      }
      const nothingSentByB = (voyage: { requests: number } | null) => {
        if (condition === 'B' && voyage && voyage.requests > 0) {
          throw new IsolationError(`Isolation of B failed: ${count(voyage.requests, 'request')} to Voyage`);
        }
      };
      start();
      const end = attempt(budgetUsd);
      let ended = false;
      let problem: string | null = null;
      try {
        const { calls, ...answered } = await runClaude({
          claude, condition, timeoutMs: options.timeoutMs, cwd: work,
          args: arguments_({
            condition, model: options.model, maxTurns: options.maxTurns, budgetUsd, folders: roots, settings,
            mcpConfig: condition === 'A' ? undefined : mcpConfig,
          }),
          env: env(condition),
          prompt: prompt.replace('{question}', () => question.question),
        });
        let voyage: ReturnType<typeof readVoyage> | null = null;
        try {
          voyage = condition === 'A' ? null : readVoyage(voyageLog);
        } catch (err) {
          throw new RunFailed((err as Error).message, answered.costUsd);
        }
        end(answered.costUsd, voyage?.usd);
        ended = true;
        nothingSentByB(voyage);
        problem = condition === 'C' ? voyageProblem(voyage!, calls, sending) : null;
        if (problem) throw new RunFailed(`C did not use Voyage as configured: ${problem}`, answered.costUsd);
        modelUsed ??= answered.model;
        if (answered.model !== modelUsed) {
          throw new IsolationError(`The model changed during the benchmark, from ${modelUsed} to ${answered.model}`);
        }
        await assertHeld();
        const cited = answered.answer.replaceAll('\\', '/').toLowerCase();
        writeJson(runFile(next.file), {
          condition,
          questionId: next.questionId,
          ...answered,
          anchorsCited: question.anchors.filter((a) => cited.includes(a.path.toLowerCase())).length,
          voyage: voyage && { requests: voyage.requests, usd: voyage.usd },
          finishedAt: new Date().toISOString(),
        } satisfies Run);
        failures = 0;
        if (condition === 'C') voyageFailures = 0;
        console.log(`run ${at + 1} of ${pending.length} done${answered.noAnswer ? `, no answer within the ${answered.noAnswer === 'cap' ? 'cost cap' : 'turns'}` : ''}, `
          + `${money(answered.costUsd)} (sign-in: ${answered.apiKeySource})`);
      } catch (err) {
        if (!(err instanceof RunFailed)) throw err;
        if (!ended) {
          // A run that failed may still have asked Voyage, and paid.
          const voyage = condition === 'A' || !fs.existsSync(voyageLog) ? null : readVoyage(voyageLog);
          end(err.costUsd, voyage?.usd);
          nothingSentByB(voyage);
          if (condition === 'C' && voyage) problem = voyageProblem(voyage, [], sending);
        }
        failed++;
        console.log(`run ${at + 1} of ${pending.length} failed, and will be repeated next time`);
        process.stderr.write(`${err.message}\n`);
        if (problem && ++voyageFailures === MAX_FAILURES) {
          throw new Error(`${MAX_FAILURES} runs of C in a row did not use Voyage as configured (the last: ${problem}), so the `
            + 'benchmark stopped. Check VOYAGE_API_KEY and the Voyage service');
        }
        if (++failures === MAX_FAILURES) throw new Error(`${MAX_FAILURES} runs failed in a row, so the benchmark stopped`);
      }
    }
  } finally {
    fs.rmSync(setup, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (folders) {
      const after = folderStates(config);
      const touched = config.filter((_, i) => after[i] !== folders![i]).map((p) => p.name);
      const unchecked = folders.filter((s) => s === null).length;
      if (started) {
        appendJsonLine(path.join(dir, 'folders.jsonl'), { at: new Date().toISOString(), changed: touched, unchecked });
      }
      console.log(`Folders: ${count(touched.length, 'change')} in git status`
        + `${unchecked > 0 ? `; ${unchecked} without git, not checked` : ''}.`);
      if (touched.length > 0) {
        process.stderr.write(`git status changed during the benchmark in: ${touched.join(', ')}\n`);
        process.exitCode = 1;
      }
    }
  }
  console.log(`Spent in all ${money(spent(spendFile).usd)}.`);
  if (failed > 0) process.exitCode = 1;
}

export function registerAgentCommands(bench: Command) {
  bench.command('agent')
    .description('Run the questions of evals/reuse.json with headless Claude Code, without and with Cortex')
    .requiredOption('--model <name>', 'the model of every run, e.g. sonnet or a full model name')
    .option('-y, --yes', 'run it')
    .option('--max-usd <n>', 'stop before the list price Claude Code reports could pass this')
    .option('--max-turns <n>', 'turns per run', '30')
    .option('--max-usd-per-run <n>', `cost cap of each run (default ${RUN_CAP}, not measured)`)
    .option('--questions <n>', 'only the first n questions, for a dry run')
    .option('--holdout', 'run the holdout questions instead of the development ones')
    .option('--holdout-again', 'run the holdout of a question file a second time')
    .option('--new', 'start a new benchmark when something changed since the last one began')
    .option('--seed <n>', 'seed of the order of a new benchmark')
    .option('--claude <path>', 'the Claude Code executable')
    .option('--api-key', 'let ANTHROPIC_API_KEY reach Claude Code, which bills it instead of the signed-in account')
    .option('--timeout-minutes <n>', 'end a run after this long', '10')
    .action(reporting(agent));
  bench.command('grade')
    .description('Grade the answers of the agent benchmark, without seeing which condition gave them')
    .option('--benchmark <id>', 'default: the one made last')
    .action(reporting(grade));
  bench.command('report')
    .description('Counts per condition and the decision rule, without project names, paths or questions')
    .option('--benchmark <id>', 'default: the one made last')
    .action(reporting(report));
}
