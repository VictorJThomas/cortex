// Every figure on /evals. Copied from the named document, never computed: the test beside
// this file looks each one up there.

export type EvalRow = {
  label: string;
  source: 'docs/findings.md';
  /** Text that finds this row's table line in the source. */
  documentRow: string;
  /** One per column, as written there. A dash is a value the document does not give. */
  values: string[];
};

export type EvalGroup = {
  id: string;
  title: string;
  /** The run, or for figures without one, the document. */
  about: string;
  source: 'docs/findings.md';
  /** Heads the column of row labels. */
  rowsAre: string;
  columns: string[];
  rows: EvalRow[];
  caveats: string[];
};

const source = 'docs/findings.md';

const ANSWER_COLUMNS = ['Faithfulness', 'Citation accuracy', 'p50 time', 'p95 time', 'Cost per question'];

const COST_CAVEAT = 'Recorded costs leave out cache writes.';
const JUDGE_CAVEAT = 'Faithfulness, relevance and citation accuracy are scores from 0 to 1 given by an LLM judge. They are a signal, not ground truth: the judge favors verbose answers.';

const ablation = (label: string, values: string[]): EvalRow => ({ label, source, documentRow: label, values });

export const EVAL_GROUPS: EvalGroup[] = [
  {
    id: 'hono-answers',
    title: 'Hono: end-to-end answers',
    about: 'Run baseline-hybrid-rerank (9e4a91bc), agent model claude-sonnet-4-6, 50 questions about honojs/hono (TypeScript, 1585 chunks). Total run cost: $3.77.',
    source,
    rowsAre: 'Questions',
    columns: ['Hit rate at 5', 'MRR', 'Faithfulness', 'Relevance', 'Citation accuracy', 'p50 time', 'p95 time', 'Cost per question'],
    rows: [
      {
        label: 'All 50 questions',
        source,
        documentRow: 'baseline-hybrid-rerank (`9e4a91bc`)',
        values: ['92.0%', '0.885', '0.71', '0.86', '0.79', '105.5s', '402.8s', '$0.0754'],
      },
      {
        label: 'Answered only (43)',
        source,
        documentRow: 'same run, answered-only (n=43',
        values: ['—', '—', '0.83', '1.00', '0.92', '—', '—', '—'],
      },
    ],
    caveats: [
      '7 of the 50 questions got no answer and scored zero: the agent crossed its cumulative input-token budget of 200k in the middle of a long chain of type definitions. This is a budget setting of the harness. The first row includes those zeros.',
      'The dataset has 5 hand-seeded and 45 LLM-generated questions, all verified by a person. With 50 questions, a difference under 5 points in the hit rate is noise.',
      'The hit rate here is measured on the search queries the agent wrote, not on the question as asked.',
      'The slow tail comes from the deep questions that run to the budget limit.',
      JUDGE_CAVEAT,
      COST_CAVEAT,
    ],
  },
  {
    id: 'hono-retrieval',
    title: 'Hono: retrieval only',
    about: 'No stored run: these figures come from docs/findings.md (eval:retrieval, k=10, 2026-06-02, 50 questions).',
    source,
    rowsAre: 'Search',
    columns: ['Hit rate at 5', 'Hit rate at 10', 'MRR', 'Recall at 5'],
    rows: [
      ablation('Full (hybrid + rerank)', ['96.0%', '98.0%', '0.913', '89.0%']),
      ablation('Hybrid only', ['94.0%', '96.0%', '0.864', '85.7%']),
      ablation('Vector only', ['96.0%', '96.0%', '0.891', '87.7%']),
      ablation('FTS only', ['2.0%', '2.0%', '0.010', '2.0%']),
    ],
    caveats: [
      'Hybrid did not beat vector search here. The questions are written in natural language, none is a bare identifier lookup, and Postgres full-text search (FTS) found almost nothing.',
      'With 50 questions, a difference under 5 points in the hit rate is noise, and the spread from 94% to 96% is within it.',
      '"Hybrid" meant full-text and vector search when this was measured.',
    ],
  },
  {
    id: 'fastapi-answers',
    title: 'FastAPI: end-to-end answers',
    about: 'Run 8350357b, agent model deepseek-v4-flash, 56 questions about fastapi/fastapi (Python, 13,054 chunks), 0 failed.',
    source,
    rowsAre: 'Questions',
    columns: ['Hit rate at 5', 'Hit rate at 10', 'MRR', ...ANSWER_COLUMNS],
    rows: [
      {
        label: 'All 56 questions',
        source,
        documentRow: '`8350357b`',
        values: ['62.5%', '75.0%', '0.545', '0.51', '0.54', '33.8s', '82.9s', '$0.0468'],
      },
    ],
    caveats: [
      'Two things differ from the Hono run at once: a corpus 8× larger in another language, and a cheaper, weaker agent model. The lower figures cannot be put down to either one.',
      'The hit rate is measured on the searches the model chose to make, so a weaker agent also searches worse.',
      'The run cannot be reproduced from the current code: it used a temporary change that sent the evaluation to the DeepSeek agent.',
      JUDGE_CAVEAT,
    ],
  },
];

export const RECORDED_MODELS = {
  source: 'README.md',
  text: 'The recorded runs used the Voyage models voyage-code-3 and rerank-2. The code now uses newer ones, so these figures are not directly comparable with a run made today.',
};
