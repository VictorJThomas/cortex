// Blind grading of the agent benchmark's answers, and its report with the decision rule of
// docs/context-platform/03-product-roadmap.md section 4. A person grades; no model does.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { CONDITIONS, type Condition } from './claude';
import { count, evalsDir, money, readJsonLines, table, writeJson } from './shared';
import type { Manifest, Run } from './agent';

const GRADES = { c: 'correct', w: 'wrong', i: 'invented', n: 'not-found' } as const;
export type Grade = (typeof GRADES)[keyof typeof GRADES];

/** What names the tool behind an answer. The way it is written can still give it away. */
export function mask(text: string): string {
  return text.replace(
    /mcp__\w+|\bMCP\b|get_context|read_source|cortex[\w-]*|source[- ]blocks?|the index\b|context[- ]pack|pack(?:\s+id)?:?\s+`?[0-9a-f]{8}[0-9a-f-]*`?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    '[masked]');
}

export type Tally = { correct: number; invented: number; medianTokens: number; inventedNoAnswer: number };

export function decide(tallies: Record<Condition, Tally>) {
  const { A, B, C } = tallies;
  // More correct answers; between equals fewer invented ones, then fewer tokens.
  const order = C.correct - B.correct || B.invented - C.invented || B.medianTokens - C.medianTokens;
  const best: 'B' | 'C' = order > 0 ? 'C' : 'B';
  const against = (x: Tally) => {
    const moreCorrect = x.correct - A.correct >= 3;
    // In whole numbers: at least 30% fewer.
    const fewerTokens = x.correct >= A.correct && x.medianTokens * 10 <= A.medianTokens * 7;
    const noMoreInvented = x.inventedNoAnswer <= A.inventedNoAnswer;
    return { moreCorrect, fewerTokens, noMoreInvented, passes: (moreCorrect || fewerTokens) && noMoreInvented };
  };
  const clauses = { B: against(B), C: against(C) };
  return {
    best,
    clauses,
    verdict: clauses[best].passes ? 'pass' as const : 'stop' as const,
    keepVectors: C.correct - B.correct >= 2,
  };
}

const agentDir = () => path.join(evalsDir(), 'agent');

/** A benchmark by its id, or the one made last. */
function open(id?: string) {
  const all = fs.existsSync(agentDir())
    ? fs.readdirSync(agentDir()).filter((name) => fs.existsSync(path.join(agentDir(), name, 'benchmark.json'))) : [];
  const manifests = all.map((name) => ({
    dir: path.join(agentDir(), name),
    manifest: JSON.parse(fs.readFileSync(path.join(agentDir(), name, 'benchmark.json'), 'utf8')) as Manifest,
  }));
  const found = id
    ? manifests.find((m) => m.manifest.id === id)
    : manifests.sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt)).at(-1);
  if (!found) throw new Error(id ? `No benchmark "${id}"` : 'No benchmark yet: run cortex bench agent first');
  const gradesFile = path.join(found.dir, 'grades.json');
  const runs = found.manifest.order.map(({ file }) => {
    const full = path.join(found.dir, 'runs', file);
    return fs.existsSync(full) ? { file, ...JSON.parse(fs.readFileSync(full, 'utf8')) as Run } : null;
  });
  const grades: Record<string, Grade> = fs.existsSync(gradesFile) ? JSON.parse(fs.readFileSync(gradesFile, 'utf8')) : {};
  return { ...found, gradesFile, grades, runs: runs.filter((r) => r !== null), missing: runs.filter((r) => r === null).length };
}

export async function grade(options: { benchmark?: string }) {
  const { manifest, gradesFile, grades, runs, missing } = open(options.benchmark);
  // A run with no answer has nothing to grade.
  const open_ = runs.filter((run) => !run.noAnswer && !grades[run.file]);
  for (let i = open_.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [open_[i], open_[j]] = [open_[j], open_[i]];
  }
  if (missing > 0) console.log(`${count(missing, 'run')} not finished yet: cortex bench agent finishes them.`);
  console.log(`${count(open_.length, 'answer')} to grade. c correct, w wrong, i invented, n honestly not found, q to quit.`);
  const input = createInterface({ input: process.stdin, terminal: false });
  const lines = input[Symbol.asyncIterator]();
  try {
    for (const [at, run] of open_.entries()) {
      const question = manifest.questions.find((q) => q.id === run.questionId)!;
      console.log(`\n--- ${at + 1} of ${open_.length} ---\nQuestion: ${question.question}\nExpected:`);
      for (const a of question.anchors) console.log(`  ${a.project}: ${a.path}\n    ${a.quote}`);
      if (question.anchors.length === 0) console.log('  nothing: the projects do not answer this');
      console.log(`\nAnswer:\n${mask(run.answer)}\n`);
      let given: Grade | undefined;
      while (!given) {
        process.stdout.write('c/w/i/n/q> ');
        const next = await lines.next();
        const key = next.done ? 'q' : next.value.trim().toLowerCase();
        if (key === 'q') return;
        given = GRADES[key as keyof typeof GRADES];
      }
      grades[run.file] = given;
      writeJson(gradesFile, grades);
    }
  } finally {
    input.close();
  }
}

/** The mean of the two middle values when there is an even number of them. */
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

/** Counts only: no project, path or question. Those stay in the benchmark's folder. */
export async function report(options: { benchmark?: string }) {
  const { manifest, grades, runs, missing } = open(options.benchmark);
  if (missing > 0) throw new Error(`${count(missing, 'run')} not finished: run cortex bench agent again`);
  const ungraded = runs.filter((run) => !run.noAnswer && !grades[run.file]).length;
  if (ungraded > 0) {
    throw new Error(`${ungraded} ${ungraded === 1 ? 'answer has' : 'answers have'} no grade: run cortex bench grade`);
  }
  const noAnswer = new Set(manifest.questions.filter((q) => q.anchors.length === 0).map((q) => q.id));
  const anchors = manifest.questions.reduce((sum, q) => sum + q.anchors.length, 0);
  const rows = CONDITIONS.map((condition) => {
    const own = runs.filter((r) => r.condition === condition);
    const given = (grade: Grade) => own.filter((r) => grades[r.file] === grade).length;
    const sum = (value: (r: Run) => number) => own.reduce((total, r) => total + value(r), 0);
    return {
      condition,
      runs: own.length,
      // Where the projects do not answer, saying so is the right answer.
      correct: own.filter((r) => grades[r.file] === 'correct'
        || (noAnswer.has(r.questionId) && grades[r.file] === 'not-found')).length,
      wrong: given('wrong'),
      invented: given('invented'),
      notFound: given('not-found'),
      outOfTurns: own.filter((r) => r.noAnswer === 'turns').length,
      outOfMoney: own.filter((r) => r.noAnswer === 'cap').length,
      inventedNoAnswer: own.filter((r) => noAnswer.has(r.questionId) && grades[r.file] === 'invented').length,
      medianTokens: median(own.map((r) => r.tokens)),
      costUsd: sum((r) => r.costUsd),
      medianMs: median(own.map((r) => r.ms)),
      anchorsCited: sum((r) => r.anchorsCited),
      voyage: sum((r) => r.voyage?.requests ?? 0),
    };
  });
  const tallies = Object.fromEntries(rows.map((r) => [r.condition, r])) as Record<Condition, (typeof rows)[number]>;
  const decided = decide(tallies);
  console.log(`Benchmark ${manifest.id}: ${count(manifest.questions.length, `${manifest.split} question`)}, `
    + `${count(noAnswer.size, 'no-answer question')} among them.\n`);
  console.log(table([
    ['condition', 'runs', 'correct', 'wrong', 'invented', 'not found', 'no answer: turns', 'no answer: cost cap', 'invented (no-answer questions)', 'anchors cited',
      'tokens (median)', 'cost', 'time (median s)', 'Voyage requests'],
    ...rows.map((r) => [
      r.condition, r.runs, r.correct, r.wrong, r.invented, r.notFound, r.outOfTurns, r.outOfMoney, r.inventedNoAnswer,
      `${r.anchorsCited} of ${anchors}`, r.medianTokens, money(r.costUsd), (r.medianMs / 1000).toFixed(1), r.voyage,
    ]),
  ]));
  const { A } = tallies;
  console.log('\nAgainst A: 3 more correct pass, or 30% fewer median tokens with no fewer correct; and in both cases no '
    + 'more invented answers on no-answer questions.');
  for (const name of ['B', 'C'] as const) {
    const x = tallies[name];
    const clause = decided.clauses[name];
    const fewer = A.medianTokens > 0 ? (1 - x.medianTokens / A.medianTokens) * 100 : 0;
    const yes = (met: boolean) => (met ? 'met' : 'not met');
    console.log(`${name}: correct ${x.correct} against ${A.correct} (${yes(clause.moreCorrect)}); median tokens ${x.medianTokens} `
      + `against ${A.medianTokens}, ${fewer.toFixed(1)}% fewer (${yes(clause.fewerTokens)}); invented on no-answer questions `
      + `${x.inventedNoAnswer} against ${A.inventedNoAnswer} (${yes(clause.noMoreInvented)}): ${clause.passes ? 'pass' : 'stop'}`);
  }
  console.log(`\nBetter of B and C: ${decided.best} (more correct; between equals fewer invented, then fewer tokens).\n`
    + `Decision rule: ${decided.verdict}`);
  console.log(`Vectors and rerank: C has ${tallies.C.correct} correct, B ${tallies.B.correct}; `
    + `${decided.keepVectors ? 'keep them (2 more or better)' : 'keyword search only (less than 2 more)'}.`);
  if (manifest.split !== 'holdout' || manifest.questions.length !== 18) {
    console.log(`This is ${count(manifest.questions.length, `${manifest.split} question`)}. The rule is fixed for the `
      + '18 holdout questions, so this is not Gate 1.');
  }
  if (manifest.round > 1) {
    console.log(`This is run ${manifest.round} of the holdout of these questions, which was meant to be used once.`);
  }
  const spent = readJsonLines<{ usd?: number | null; voyageUsd?: number }>(path.join(agentDir(), 'spend.jsonl'));
  const reported = spent.reduce((sum, e) => sum + (e.usd ?? 0) + (e.voyageUsd ?? 0), 0);
  console.log(`Spent on this question file, every attempt included: ${money(reported)} reported, at `
    + 'list price. A subscription account does not pay these prices.\n'
    + 'Answers were graded without their condition, but the way one is written can still give it away.');
}
