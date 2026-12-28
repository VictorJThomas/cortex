// Turns stored eval answers into the files behind the public pages. Everything it writes
// is published, so it takes named fields only and refuses rather than redacts.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { COST_CEILING_ERROR, summarizeToolResult } from '@cortex/agent';
import { db, documents, evalDatasets, evalExamples, evalResults, evalRuns, repositories, users, workspaces, and, eq, inArray } from '@cortex/db';
import { secretContentReason } from '@cortex/indexer/secrets';
import { parseRecording, RECORDING_FORMAT, type Recording, type RecordedFile, type RecordedStep, type StepTool } from '@cortex/shared/demo-recording';
import { runKind } from '@cortex/shared/eval-metrics';

/** A repository is added here only once its source is known to be public. */
export const PUBLIC_REPOSITORIES = ['honojs/hono'];

/** Lines kept above and below each piece of evidence. */
const CONTEXT = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /[\w.+-]{1,64}@(?:[\w-]{1,63}\.){1,8}[A-Za-z]{2,24}(?![\w-])/g;
/** Domains kept for documentation: no address there belongs to anybody. */
const EXAMPLE_ADDRESS = /@(?:[\w-]+\.)*example\.(?:com|org|net)$/i;
// What can only be a folder of somebody's machine. Refused everywhere.
const PERSONAL_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]+Users[\\/]+[\w.-]|(?<![\w.~-])\/[a-z]\/Users\/[\w.-]|(?<![\w.])~[\\/]+(?:OneDrive|Documents|Desktop|Downloads)\b/;
// What may also be a route or an example in code: a drive, a network share, a folder of a
// developer's or a server's machine. Refused in prose, allowed in the public source.
const MACHINE_PATHS = [
  /(?<![A-Za-z0-9%])[A-Za-z]:(?:\\+|\/(?!\/))[\w.$-]/,
  // Not a share: a doubled backslash before a single escape letter, as in '\\bfoo\\b'.
  /(?<![\\\w])\\{2,4}[A-Za-z0-9][\w.-]+\\{1,2}(?![bBdDsSwWnrtv](?![\w.$-]))[A-Za-z0-9$][\w.$-]*/,
  /\\{2,}wsl(?:\$|\.localhost)(?!\w)/i,
  /(?<![\w.~-])\/(?:home|Users|root|tmp|app|opt|var\/(?:folders|lib|tmp)|private\/var|mnt\/[a-z])\/[\w.-]+/,
  /(?<![\w.~-])\/(?:cygdrive|srv|var\/www|workspace)\/[\w.-]+/i,
  /(?<![\w.])~\/[\w.-]+\//,
  /(?<![\w.])~\\{1,2}[\w.-]{2,}/,
];
/**
 * The path given to a router, as in app.get('/app/about', ...): a route, not a folder. Not
 * one under /home or /Users, which nothing tells apart from somebody's folder.
 */
const ROUTE_ARGUMENT = /(?:\.(?:get|post|put|patch|delete|options|all|use|on|route|basePath|request|mount)|\bmount)(?:<[^()'"`\n]{0,100}>)?\(\s{0,20}(?:['"`][A-Z]{1,10}['"`],\s{0,20})?(['"`])\/(?!(?:home|Users)\/)[^'"`\s\\]{0,200}\1/g;

/**
 * Why a text must not be published, or null. Never repeats what it found. `source` is a
 * copy of the public repository; everything else is `prose`.
 */
export function unpublishable(value: string, kind: 'prose' | 'source', extension = kind === 'source' ? '.ts' : '.md'): string | null {
  if ((value.match(EMAIL) ?? []).some((address) => !EXAMPLE_ADDRESS.test(address))) return 'contains an email address';
  const prose = kind === 'prose' ? value.replace(ROUTE_ARGUMENT, '.route()') : '';
  if (PERSONAL_PATH.test(value) || MACHINE_PATHS.some((path) => path.test(prose))) return 'contains an absolute path';
  return secretContentReason(value, extension);
}

type Json = Record<string, unknown>;
type Range = { path: string; start: number; end: number };
type Document = { lines: string[]; sourceRef: string | null };

const object = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const forward = (path: string) => path.replaceAll('\\', '/');
const defined = (entries: Json): Json => Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));

/** The fields of a step that the pages show. Anything else in the trace stays behind. */
function trimInput(tool: StepTool, raw: unknown): Json {
  const input = object(raw);
  if (tool === 'search_codebase') return { query: String(input.query ?? '') };
  if (tool === 'list_directory') return defined({ directory: input.directory });
  return defined({
    file_path: forward(String(input.file_path ?? input.filePath ?? '')),
    start_line: input.start_line, end_line: input.end_line,
  });
}

function trimOutput(tool: StepTool, raw: unknown): Json {
  const output = object(raw);
  if (tool === 'search_codebase') {
    const results = (Array.isArray(output.results) ? output.results : []).map(object);
    return {
      results: results.map((r) => ({
        file_path: forward(String(r.file_path)), start_line: r.start_line, end_line: r.end_line,
        symbol: r.symbol ?? null, symbol_kind: r.symbol_kind ?? null, score: r.score,
      })),
    };
  }
  if (tool === 'list_directory') {
    const entries = Array.isArray(output.entries) ? output.entries : [];
    return { directory: String(output.directory ?? ''), entries: entries.map((e) => String(object(e).name ?? e)) };
  }
  return defined({
    file_path: typeof output.file_path === 'string' ? forward(output.file_path) : undefined,
    start_line: output.start_line, end_line: output.end_line, total_lines: output.total_lines, truncated: output.truncated,
  });
}

const isTool = (name: unknown): name is StepTool =>
  name === 'search_codebase' || name === 'read_file' || name === 'list_directory';

/**
 * The published steps of a trace, the ranges they returned, and the text the run saw
 * there, which the index is checked against.
 */
function readTrace(trace: unknown) {
  if (!Array.isArray(trace)) throw new Error('The answer has no stored trace');
  const steps: RecordedStep[] = [];
  const ranges: Range[] = [];
  const seen: (Range & { text: string; whole: boolean })[] = [];
  // Ids of the model provider are replaced. Old traces have none: there a result
  // belongs to the oldest open call of the same tool.
  const open: { from: unknown; id: string; tool: StepTool; input: Json }[] = [];
  let calls = 0;

  for (const event of trace.map(object)) {
    // Older loops also recorded final_answer for such a turn; newer ones record an error.
    if (event.type === 'turn_end' && event.stopReason === 'max_tokens') {
      throw new Error('The answer was cut at the length limit of one response: run the question again');
    }
    if (event.type === 'error' && String(event.message).startsWith(COST_CEILING_ERROR)) {
      throw new Error('The answer was stopped at the cost ceiling: run the question again with a higher one');
    }
    if (event.type === 'final_answer') steps.push({ type: 'final_answer' });
    if (event.type !== 'tool_call' && event.type !== 'tool_result') continue;
    const tool = event.toolName;
    if (!isTool(tool)) throw new Error(`The trace uses a tool that cannot be published: ${String(tool)}`);
    if (event.type === 'tool_call') {
      const call = { from: event.toolUseId, id: `step-${++calls}`, tool, input: trimInput(tool, event.input) };
      open.push(call);
      steps.push({ type: 'tool_call', toolUseId: call.id, toolName: tool, input: call.input });
      continue;
    }
    const at = open.findIndex((c) => (event.toolUseId ? c.from === event.toolUseId : c.tool === tool));
    if (at < 0) continue;
    const [call] = open.splice(at, 1);
    const isError = event.isError === true;
    // An error message can name hosts and folders of the machine that ran it.
    const output = isError ? 'The step failed.' : trimOutput(tool, event.output);
    steps.push({ type: 'tool_result', toolUseId: call.id, toolName: tool, isError, latencyMs: Number(event.latencyMs ?? 0), output });
    if (isError) continue;

    const summary = summarizeToolResult(tool, call.input, output);
    if (summary.kind === 'search') {
      const results = (object(event.output).results ?? []) as Json[];
      (summary.hits ?? []).forEach((hit, i) => {
        const range = { path: hit.filePath, start: hit.startLine, end: hit.endLine };
        ranges.push(range);
        seen.push({ ...range, text: String(results[i]?.content ?? ''), whole: false });
      });
    } else if (summary.kind === 'read_file' && summary.filePath && summary.lineRange[0] >= 1) {
      const [start, end] = summary.lineRange;
      if (end < start) continue;
      ranges.push({ path: forward(summary.filePath), start, end });
      // The tool numbers each line: "  12  text".
      for (const line of String(object(event.output).content ?? '').split('\n')) {
        const numbered = /^ *(\d+) {2}(.*)$/s.exec(line);
        if (!numbered) continue;
        const n = Number(numbered[1]);
        seen.push({ path: forward(summary.filePath), start: n, end: n, text: numbered[2], whole: true });
      }
    }
  }
  return { steps, ranges, seen };
}

function excerpts(path: string, document: Document, ranges: Range[]): RecordedFile {
  const total = document.lines.length;
  const spans = ranges
    .map((r) => ({ start: Math.max(1, r.start - CONTEXT), end: Math.min(total, r.end + CONTEXT) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end + 1) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return { path, totalLines: total, excerpts: merged.map((s) => ({ start: s.start, lines: document.lines.slice(s.start - 1, s.end) })) };
}

const folderOf = (path: string) => (posix.dirname(path) === '.' ? '' : posix.dirname(path));

/** Why a recording must not be published, or null. Never repeats what it found. */
function forbidden(recording: Recording, ids: string[]): string | null {
  const reason = (value: string, kind: 'prose' | 'source', extension?: string): string | null => {
    const lower = value.toLowerCase();
    if (ids.some((id) => lower.includes(id))) return 'contains a workspace or user id';
    return unpublishable(value, kind, extension);
  };
  const scan = (value: unknown, at: string): string | null => {
    if (typeof value === 'string') {
      const found = reason(value, 'prose');
      return found && `${at} ${found}`;
    }
    for (const [key, entry] of Object.entries(object(value))) {
      const found = scan(entry, `${at}.${key}`);
      if (found) return found;
    }
    return null;
  };
  const { files, ...rest } = recording;
  for (const file of files) {
    for (const excerpt of file.excerpts) {
      // As one text: a key can span lines.
      const found = reason(excerpt.lines.join('\n'), 'source', posix.extname(file.path).toLowerCase());
      if (found) return `${file.path} from line ${excerpt.start} ${found}`;
    }
  }
  return scan(rest, 'recording') ?? scan(files.map((f) => f.path), 'files');
}

function slugOf(question: string, taken: Set<string>): string {
  const words = question.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const cut = words.length > 60 ? words.slice(0, 61).replace(/-[^-]*$/, '').slice(0, 60) : words;
  const base = cut.replace(/-$/, '') || 'question';
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  taken.add(slug);
  return slug;
}

export type ExportOptions = {
  outDir: string;
  /** By example id: why Cortex struggled, in a person's words. */
  notes?: Record<string, string>;
};

async function buildRecordings(runId: string, exampleIds: string[], notes: Record<string, string>): Promise<Recording[]> {
  if (exampleIds.length === 0) throw new Error('No question was selected');
  if (new Set(exampleIds).size !== exampleIds.length) throw new Error('A question was selected twice');
  const stray = Object.keys(notes).find((id) => !exampleIds.includes(id));
  if (stray) throw new Error(`A note names a question that is not exported: ${stray}`);
  if (!UUID.test(runId)) throw new Error(`Run not found: ${runId}`);

  const [row] = await db
    .select({ run: evalRuns, repo: repositories })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalDatasets.id, evalRuns.datasetId))
    .innerJoin(repositories, eq(repositories.id, evalDatasets.repositoryId))
    .where(eq(evalRuns.id, runId));
  if (!row) throw new Error(`Run not found: ${runId}`);
  const { run, repo } = row;

  const fullName = repo.githubFullName ?? '';
  if (!PUBLIC_REPOSITORIES.includes(fullName)) {
    throw new Error(`Run ${runId} is about a repository that is not on the list of public repositories (${PUBLIC_REPOSITORIES.join(', ')})`);
  }
  if (runKind(run.config) !== 'agent') throw new Error(`Run ${runId} is a retrieval run: it stores no answers`);
  const model = object(run.config).agentModel;
  if (typeof model !== 'string') throw new Error(`Run ${runId} does not record its model`);
  const commitSha = repo.lastSyncedCommitSha;
  if (!commitSha) throw new Error('The indexed commit of the repository is not recorded: sync it again');

  const ids = [
    ...(await db.select({ id: users.id }).from(users)),
    ...(await db.select({ id: workspaces.id }).from(workspaces)),
  ].map((r) => r.id.toLowerCase());
  const indexed = (await db.select({ path: documents.path }).from(documents).where(eq(documents.repositoryId, repo.id)))
    .map((d) => d.path);
  const slugs = new Set<string>();
  const recordings: Recording[] = [];

  for (const exampleId of exampleIds) {
    const [found] = UUID.test(exampleId)
      ? await db
        .select({ result: evalResults, question: evalExamples.question })
        .from(evalResults)
        .innerJoin(evalExamples, eq(evalExamples.id, evalResults.exampleId))
        .where(and(eq(evalResults.runId, runId), eq(evalResults.exampleId, exampleId)))
      : [];
    if (!found) throw new Error(`The run has no answer for question ${exampleId}`);
    const { result, question } = found;
    const refuse = (why: string) => new Error(`Question ${exampleId} was refused: ${why}`);
    if (!result.answer || result.costUsd === null || result.latencyMs === null) {
      throw refuse('its answer, cost or time was not stored');
    }

    let read: ReturnType<typeof readTrace>;
    try {
      read = readTrace(result.trace);
    } catch (error) {
      throw refuse((error as Error).message);
    }
    const { steps, ranges, seen } = read;
    const paths = [...new Set(ranges.map((r) => r.path))].sort();
    const stored = paths.length
      ? await db
        .select({ path: documents.path, content: documents.content, sourceRef: documents.sourceRef })
        .from(documents)
        .where(and(eq(documents.repositoryId, repo.id), inArray(documents.path, paths)))
      : [];
    const byPath = new Map<string, Document>(stored.map((d) => {
      const lines = d.content.split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      return [d.path, { lines, sourceRef: d.sourceRef }];
    }));

    const files = paths.map((path) => {
      const document = byPath.get(path);
      if (!document) throw refuse(`${path} is not among the indexed documents: sync the repository at the commit the run saw`);
      // A working copy has no commit, so its text cannot be tied to one.
      if (!document.sourceRef) throw refuse(`${path} was not indexed from a commit`);
      // The pages link to the last synced commit, so the text has to come from it.
      if (document.sourceRef !== commitSha) throw refuse(`${path} was indexed at another commit than the last synced one, and a later sync leaves an unchanged file there: `
        + 'sync the repository into an empty database, record the answers there and export that run');
      return excerpts(path, document, ranges.filter((r) => r.path === path));
    });
    // The run stores no commit, so the text it saw is what ties it to this index.
    for (const { path, start, end, text, whole } of seen) {
      const there = byPath.get(path)!.lines.slice(start - 1, end).join('\n').replaceAll('\r', '');
      const saw = text.replaceAll('\r', '');
      if (end > byPath.get(path)!.lines.length || (whole ? there !== saw : !there.includes(saw))) {
        throw refuse(`${path}:${start} in the index is not the text the run saw: index the commit of the run`);
      }
    }

    const recording: Recording = {
      format: RECORDING_FORMAT,
      slug: slugOf(question, slugs),
      repository: { fullName, defaultBranch: repo.defaultBranch ?? 'main', commitSha },
      recordedAt: result.createdAt.toISOString(),
      model,
      costUsd: result.costUsd,
      latencyMs: result.latencyMs,
      question,
      struggled: notes[exampleId]?.trim() || null,
      answer: result.answer,
      steps,
      files,
      folders: [...new Set(paths.map(folderOf))].sort().map((folder) => (
        { path: folder, files: indexed.filter((p) => folderOf(p) === folder).length }
      )),
    };
    const why = forbidden(recording, ids);
    if (why) throw refuse(why);
    recordings.push(parseRecording(recording));
  }
  return recordings;
}

/** Writes nothing unless every selected question passes. Returns the files written. */
export async function exportRecordings(runId: string, exampleIds: string[], { outDir, notes = {} }: ExportOptions) {
  const recordings = await buildRecordings(runId, exampleIds, notes);
  // The number carries the order: the first one is the home page.
  const files = recordings.map((r, i) => ({ name: `${i + 1}-${r.slug}.json`, recording: r }));
  mkdirSync(outDir, { recursive: true });
  const others = readdirSync(outDir).filter((name) => name.endsWith('.json') && !files.some((f) => f.name === name));
  if (others.length > 0) throw new Error(`${outDir} holds other recordings, move them aside first: ${others.join(', ')}`);
  for (const { name, recording } of files) writeFileSync(join(outDir, name), `${JSON.stringify(recording, null, 2)}\n`);
  return files.map((f) => ({ path: join(outDir, f.name), recording: f.recording }));
}
