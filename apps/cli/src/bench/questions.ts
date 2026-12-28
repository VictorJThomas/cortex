// The question file of the retrieval benchmark: its format, and whether each anchor names one
// passage of the index. Nothing here searches: the questions are written before a result is seen.
import { db, documents, and, eq } from '@cortex/db';
import { resolveAnchors } from '@cortex/evals/anchors';

export const SPLITS = ['development', 'holdout'] as const;
export const TYPES = ['reuse', 'decision', 'no-answer'] as const;
/** What the roadmap (section 4) asks for in the finished file. */
export const PLANNED = { development: 12, holdout: 18, reuse: 15, decision: 10, 'no-answer': 5 };
const MAX_ANCHORS = 3;

export type Anchor = { project: string; path: string; quote: string };
export type Question = {
  id: string;
  type: (typeof TYPES)[number];
  split: (typeof SPLITS)[number];
  question: string;
  anchors: Anchor[];
};
/** `id` is "file" for what is wrong with the file as a whole. No message quotes a question or a quote. */
export type Problem = {
  id: string;
  message: string;
  /** An anchor of a holdout question: it does not stop a run, which never reads it. */
  holdoutAnchor?: boolean;
};

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const unknownFields = (value: Record<string, unknown>, known: string[]) =>
  Object.keys(value).filter((key) => !known.includes(key)).map((key) => `"${key}" is not a known field`);

function anchorProblems(anchor: unknown): string[] {
  if (!isObject(anchor)) return ['must be an object with project, path and quote'];
  const out = unknownFields(anchor, ['project', 'path', 'quote']);
  for (const key of ['project', 'path', 'quote']) if (!isText(anchor[key])) out.push(`${key} must be text`);
  if (isText(anchor.path) && anchor.path.includes('\\')) out.push('path must use "/", not "\\"');
  return out;
}

function questionProblems(entry: unknown): string[] {
  if (!isObject(entry)) return ['must be an object'];
  const out = unknownFields(entry, ['id', 'type', 'split', 'question', 'anchors']);
  const { id, type, split, question, anchors = [] } = entry;
  if (!isText(id)) out.push('id must be text');
  if (!TYPES.includes(type as Question['type'])) out.push(`type must be one of: ${TYPES.map((t) => `"${t}"`).join(', ')}`);
  if (!SPLITS.includes(split as Question['split'])) out.push('split must be "development" or "holdout"');
  if (!isText(question)) out.push('question must be text');
  if (!Array.isArray(anchors)) return [...out, 'anchors must be a list'];
  if (type === 'no-answer' && anchors.length > 0) out.push('a "no-answer" question has no anchors');
  if (type !== 'no-answer' && (anchors.length === 0 || anchors.length > MAX_ANCHORS)) {
    out.push(`needs 1 to ${MAX_ANCHORS} anchors, has ${anchors.length}`);
  }
  anchors.forEach((anchor, i) => out.push(...anchorProblems(anchor).map((m) => `anchor ${i + 1}: ${m}`)));
  return out;
}

/** Only questions without a problem are returned. */
export function parseQuestions(text: string): { questions: Question[]; problems: Problem[] } {
  const fail = (message: string) => ({ questions: [], problems: [{ id: 'file', message }] });
  const json = text.replace(/^\uFEFF/, '');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (err) {
    // The parser's message quotes the file, holdout questions included.
    const at = /position (\d+)/.exec((err as Error).message)?.[1];
    const before = at === undefined ? null : json.slice(0, Number(at)).split('\n');
    return fail(`not valid JSON${before ? `, near line ${before.length}, column ${before.at(-1)!.length + 1}` : ''}`);
  }
  if (!isObject(value) || !Array.isArray(value.questions)) return fail('must be an object with a "questions" list');

  const problems: Problem[] = unknownFields(value, ['questions']).map((message) => ({ id: 'file', message }));
  const questions: Question[] = [];
  const seen = new Set<string>();
  value.questions.forEach((entry, i) => {
    const id = isObject(entry) && isText(entry.id) ? entry.id : `question ${i + 1}`;
    const found = questionProblems(entry);
    if (seen.has(id)) found.push('the id is used by more than one question');
    seen.add(id);
    problems.push(...found.map((message) => ({ id, message })));
    if (found.length === 0) questions.push({ anchors: [], ...(entry as Omit<Question, 'anchors'>) });
  });
  return { questions, problems };
}

export type IndexedProject = {
  name: string;
  sourceId: string;
  /** Indexed as the config says now. */
  synced: boolean;
  /** Which files the config still lets be read; absent when it excludes none. */
  readable?: (file: string) => boolean;
};
/** By question id: for each anchor in order, the ids of the chunks that hold its quote. */
export type Gold = Map<string, Set<string>[]>;

async function resolve(anchor: Anchor, projects: readonly IndexedProject[]): Promise<Set<string> | string> {
  const project = projects.find((p) => p.name === anchor.project);
  if (!project) return 'its project is not in the config';
  if (!project.synced) return 'its project has never been synced, or changed in the config since: run cortex sync';
  if (project.readable?.(anchor.path) === false) return 'the file is excluded by the config, so it cannot be an anchor';
  const { resolved, unresolved } = await resolveAnchors(project.sourceId, [anchor]);
  if (resolved.length > 0) return resolved[0].chunkIds;
  if (unresolved[0].reason === 'ambiguous') return 'the quote occurs more than once in the file: make it longer';
  const [document] = await db.select({ id: documents.id }).from(documents)
    .where(and(eq(documents.repositoryId, project.sourceId), eq(documents.path, anchor.path))).limit(1);
  return document
    ? 'the quote is not in the file as it was last synced'
    : 'the file is not in the index: check the path, run cortex sync, or see cortex status for skipped files';
}

export async function checkAnchors(questions: readonly Question[], projects: readonly IndexedProject[]) {
  const problems: Problem[] = [];
  const gold: Gold = new Map();
  for (const { id, split, anchors } of questions) {
    const targets: Set<string>[] = [];
    for (const [i, anchor] of anchors.entries()) {
      const found = await resolve(anchor, projects);
      if (typeof found !== 'string') {
        targets.push(found);
        continue;
      }
      // Where a holdout anchor points is not shown: its number is enough to find it.
      const where = split === 'holdout' ? '' : ` (${anchor.project}: ${anchor.path})`;
      problems.push({ id, message: `anchor ${i + 1}${where}: ${found}`, holdoutAnchor: split === 'holdout' });
    }
    if (targets.length === anchors.length) gold.set(id, targets);
  }
  return { problems, gold };
}

export type DevelopmentQuestion = Question & { targets: Set<string>[] };

/** The only questions a run may use. */
export function developmentOnly(questions: readonly Question[], gold: Gold): DevelopmentQuestion[] {
  return questions.filter((q) => q.split === 'development').map((q) => ({ ...q, targets: gold.get(q.id)! }));
}
