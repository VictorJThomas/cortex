// The one format of the recorded answers on the public pages: written by `demo:export`,
// checked by a test and again when the site is built, so a stale file cannot be served.
// Every object is closed: a field that is not named here is an error.

export const RECORDING_FORMAT = 1;

export type RecordedStep =
  | { type: 'tool_call'; toolUseId: string; toolName: StepTool; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; toolName: StepTool; isError: boolean; latencyMs: number; output: unknown }
  // Present only when the agent finished its answer.
  | { type: 'final_answer' };

export type StepTool = 'search_codebase' | 'read_file' | 'list_directory';

export type RecordedFile = {
  path: string;
  totalLines: number;
  /** In line order and apart. Only the lines around the evidence. */
  excerpts: { start: number; lines: string[] }[];
};

export type Recording = {
  format: typeof RECORDING_FORMAT;
  slug: string;
  repository: { fullName: string; defaultBranch: string; commitSha: string };
  recordedAt: string;
  model: string;
  costUsd: number;
  latencyMs: number;
  question: string;
  /** Written by a person: why Cortex struggled with this question. */
  struggled: string | null;
  answer: string;
  steps: RecordedStep[];
  files: RecordedFile[];
  /** Indexed files directly in each folder that holds evidence; '' is the root. */
  folders: { path: string; files: number }[];
  /** Invented data for tests and local checks. Never accepted among the committed ones. */
  synthetic?: true;
};

type Check = (value: unknown, at: string) => void;

const fail = (at: string, expected: string): never => {
  throw new Error(`Recording field "${at}" ${expected}`);
};

const is = (ok: (value: unknown) => boolean, expected: string): Check => (value, at) => {
  if (!ok(value)) fail(at, expected);
};

const text = is((v) => typeof v === 'string', 'must be a string');
const count = is((v) => Number.isInteger(v) && (v as number) >= 0, 'must be a whole number');
const amount = is((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0, 'must be a number');
const flag = is((v) => typeof v === 'boolean', 'must be true or false');
const matches = (pattern: RegExp, expected: string) => is((v) => typeof v === 'string' && pattern.test(v), expected);
const nullable = (check: Check): Check => (value, at) => { if (value !== null) check(value, at); };
const optional = (check: Check): Check => (value, at) => { if (value !== undefined) check(value, at); };
const list = (item: Check): Check => (value, at) => {
  if (!Array.isArray(value)) fail(at, 'must be a list');
  (value as unknown[]).forEach((entry, i) => item(entry, `${at}[${i}]`));
};

function object(shape: Record<string, Check>): Check {
  return (value, at) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(at, 'must be an object');
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) if (!Object.hasOwn(shape, key)) fail(`${at}.${key}`, 'is not part of the format');
    for (const [key, check] of Object.entries(shape)) check(record[key], `${at}.${key}`);
  };
}

// Relative to the repository root, with forward slashes.
const path = is(
  (v) => typeof v === 'string' && v !== '' && !/^\/|\\|^[A-Za-z]:|(^|\/)\.\.(\/|$)/.test(v),
  'must be a path inside the repository',
);

const TOOLS: Record<StepTool, { input: Check; output: Check }> = {
  search_codebase: {
    input: object({ query: text }),
    output: object({
      results: list(object({
        file_path: path, start_line: count, end_line: count,
        symbol: nullable(text), symbol_kind: nullable(text), score: amount,
      })),
    }),
  },
  read_file: {
    input: object({ file_path: text, start_line: optional(count), end_line: optional(count) }),
    // Empty when the tool found no such file.
    output: object({
      file_path: optional(text), start_line: optional(count), end_line: optional(count),
      total_lines: optional(count), truncated: optional(flag),
    }),
  },
  list_directory: {
    input: object({ directory: optional(text) }),
    output: object({ directory: text, entries: list(text) }),
  },
};

const step: Check = (value, at) => {
  const { type, toolName, isError } = (value ?? {}) as { type?: unknown; toolName?: unknown; isError?: unknown };
  if (type === 'final_answer') return object({ type: text })(value, at);
  if (type !== 'tool_call' && type !== 'tool_result') fail(`${at}.type`, 'is not a kind of step');
  if (typeof toolName !== 'string' || !Object.hasOwn(TOOLS, toolName)) fail(`${at}.toolName`, 'is not a tool of a recording');
  const tool = TOOLS[toolName as StepTool];
  const common = { type: text, toolUseId: text, toolName: text };
  if (type === 'tool_call') return object({ ...common, input: tool.input })(value, at);
  object({ ...common, isError: flag, latencyMs: amount, output: isError === true ? text : tool.output })(value, at);
};

const excerpted: Check = (value, at) => {
  object({ path, totalLines: count, excerpts: list(object({ start: count, lines: list(text) })) })(value, at);
  const { totalLines, excerpts } = value as RecordedFile;
  let end = 0;
  for (const excerpt of excerpts) {
    if (excerpt.start <= end || excerpt.lines.length === 0) fail(`${at}.excerpts`, 'holds an excerpt out of order');
    end = excerpt.start + excerpt.lines.length - 1;
  }
  if (end > totalLines) fail(`${at}.excerpts`, 'holds an excerpt past the end of the file');
};

const recording = object({
  format: is((v) => v === RECORDING_FORMAT, `must be ${RECORDING_FORMAT}: export the recording again`),
  slug: matches(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be lowercase words joined by hyphens'),
  repository: object({
    fullName: matches(/^[\w.-]+\/[\w.-]+$/, 'must be owner/name'),
    defaultBranch: text,
    commitSha: matches(/^[0-9a-f]{40}$/, 'must be a commit SHA'),
  }),
  recordedAt: is((v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)), 'must be a date'),
  model: text,
  costUsd: amount,
  latencyMs: count,
  question: text,
  struggled: nullable(text),
  answer: text,
  steps: list(step),
  files: list(excerpted),
  folders: list(object({ path: is((v) => typeof v === 'string', 'must be a string'), files: count })),
  synthetic: optional(is((v) => v === true, 'must be true')),
});

/** Throws with the first field that does not fit. */
export function parseRecording(value: unknown): Recording {
  recording(value, 'recording');
  return value as Recording;
}
