// How one run of the agent benchmark starts Claude Code, and what it must report back.
// Flags: code.claude.com/docs/en/cli-reference and /headless, checked against claude --help
// of 2.1.358. --max-turns is documented but not listed by --help, which does not list every flag.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { foldCase } from '@cortex/indexer';
import type { Denied } from './denied';

export const CONDITIONS = ['A', 'B', 'C'] as const;
export type Condition = (typeof CONDITIONS)[number];

/** All that the agent has of Claude Code's own tools: they read, and nothing else. */
export const BUILT_IN = ['Read', 'Glob', 'Grep'];
export const CORTEX_TOOLS = ['get_context', 'search', 'read_source'].map((name) => `mcp__cortex__${name}`);
// Claude Code does not let --tools remove it while there are others; it touches nothing.
const ALWAYS_THERE = ['EndConversation'];

export function arguments_(run: {
  condition: Condition; model: string; maxTurns: number; budgetUsd: number; folders: readonly string[];
  settings: string; mcpConfig?: string;
}): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    // No user, project or local settings (so no hooks and plugins), and the file tools
    // stay inside the folders. Unlike --bare, the sign-in still works.
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
    '--tools', BUILT_IN.join(','),
    // Whatever would ask is denied: reading inside the folders does not ask.
    '--permission-mode', 'dontAsk',
    '--settings', run.settings,
    '--model', run.model,
    '--max-turns', String(run.maxTurns),
    '--max-budget-usd', String(run.budgetUsd),
    ...(run.condition === 'A' ? [] : ['--mcp-config', run.mcpConfig!, '--allowedTools', CORTEX_TOOLS.join(',')]),
    ...run.folders.flatMap((folder) => ['--add-dir', folder]),
  ];
}

// An allowlist: a shell that loaded .env.local or a Claude Code session holds much more.
const PASSED = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'PROGRAMW6432', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME',
  'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  // Where and how the sign-in is found. Only the names are passed on: nothing here reads it.
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH',
]);
const API_KEY = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];
// Names from the env-vars page of the docs.
const OFF = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_ARTIFACT: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  // Cortex's tools are loaded from the start, not looked up by another tool.
  ENABLE_TOOL_SEARCH: 'false',
  DISABLE_AUTOUPDATER: '1',
};

/** `repo` is this repository: nothing on the PATH of a run may lead into it. */
export function claudeEnv(
  condition: Condition, source: NodeJS.ProcessEnv, { repo, apiKey }: { repo: string; apiKey: boolean },
): Record<string, string> {
  const wanted = new Set([...PASSED, ...(apiKey ? API_KEY : []), ...(condition === 'C' ? ['VOYAGE_API_KEY'] : [])]);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || !wanted.has(name.toUpperCase())) continue;
    env[name] = name.toUpperCase() === 'PATH'
      ? value.split(path.delimiter).filter((dir) => !dir.toLowerCase().startsWith(repo.toLowerCase())).join(path.delimiter)
      : value;
  }
  return { ...env, ...OFF };
}

// The file names the indexer refuses (packages/indexer/src/secrets.ts), and no more: a source
// file the index holds, such as secrets.ts, must stay readable without Cortex too.
const DATA = ['json', 'yaml', 'yml', 'toml', 'ini', 'txt'];
const SECRET_FILES = [
  '.env*', '*.env', '.env*/**', 'env.local', 'env.*.local',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.ppk',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.pgpass', '.git-credentials', '.htpasswd',
  'credentials', ...[...DATA, 'xml'].map((ext) => `credentials.${ext}`),
  ...['secret', 'secrets'].flatMap((name) => DATA.flatMap((ext) => [`${name}.${ext}`, `${name}.*.${ext}`])),
  'client_secret*.json', 'serviceaccount*.json', 'service-account*.json', 'service_account*.json',
  '*.tfstate', '*.tfstate.backup', '*.tfvars', '*.tfvars.backup', '*.tfvars.json', 'kubeconfig',
];

const literal = (file: string) => file.replace(/[*?[\]]/g, '\\$&');
// The characters that excludeMatcher takes for one another, by what they fold to.
let folded: Map<string, string[]> | undefined;
function variants(c: string): string[] {
  if (!folded) {
    folded = new Map();
    for (let code = 0; code <= 0xffff; code++) {
      const char = String.fromCharCode(code);
      const key = foldCase(char);
      folded.set(key, [...folded.get(key) ?? [], char]);
    }
  }
  return [...new Set([c.toLowerCase(), foldCase(c), ...folded.get(foldCase(c))!])]
    .filter((v) => v.length === 1 && foldCase(v) === foldCase(c));
}
// gitignore has no flag for it: a letter is written as the class of all its cases.
const anyCase = (rule: string) => rule.replace(/[^\x00-\x40[-`{-\x7f]/g, (c) => {
  const all = variants(c);
  return all.length > 1 ? `[${all.join('')}]` : c;
});

/** A path as a Read rule wants it: C:\x is //c/x, and gitignore's wildcards are escaped. */
const rulePath = (root: string) => `//${literal(root.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase())
  .replace(/^\/+/, '').replace(/\/$/, ''))}`;

/**
 * What no condition may read. Windows file names ignore case, so there the excludes and the
 * secret names are written to hold whatever the case; the check run shows whether they do.
 */
export function denyRules(
  projects: readonly { root: string; exclude?: readonly string[]; denied?: readonly Denied[] }[],
  ignoreCase = process.platform === 'win32',
): string[] {
  const spelled = ignoreCase ? anyCase : (rule: string) => rule;
  return [
    'Read(//**/.git)', 'Read(//**/.git/**)',
    ...SECRET_FILES.map((name) => `Read(//**/${spelled(name)})`),
    ...projects.flatMap(({ root, exclude = [], denied = [] }) => [
      ...exclude.flatMap((glob) => {
        // As globMatcher reads it: from the root, a folder covers what is in it, and [ ] are letters.
        const from = glob.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '').replace(/[[\]]/g, '\\$&');
        const rule = `${rulePath(root)}/${spelled(from)}`;
        return [`Read(${rule})`, `Read(${rule}/**)`];
      }),
      ...denied.flatMap(({ path: file, folder }) => {
        const rule = file === '.' ? rulePath(root) : `${rulePath(root)}/${literal(file)}`;
        return folder ? [`Read(${rule})`, `Read(${rule}/**)`] : [`Read(${rule})`];
      }),
    ]),
  ];
}

type Line = Record<string, unknown>;
const names = (value: unknown): string[] | null => (Array.isArray(value)
  ? value.map((entry) => (typeof entry === 'string' ? entry : String((entry as { name?: unknown }).name)))
  : null);

// Claude Code 2.1.358 lists these parts of itself as plugins in every session, also with --restricted or --bare.
const OWN_PLUGINS = ['agents-md', 'telemetry', 'privacy', 'plugin-authoring', 'flag-gate', 'flag', 'verbs']
  .map((part) => `cc-plugin-${part}`);
const isOwnPlugin = (entry: unknown) => {
  const { name, path: from, source } = (entry ?? {}) as { name?: unknown; path?: unknown; source?: unknown };
  return typeof name === 'string' && OWN_PLUGINS.includes(name) && from === 'builtin' && source === `${name}@builtin`;
};

/** What in the `system/init` line of a run is not on the condition's list. Empty: it may go on. */
export function checkInit(condition: Condition, init: Line): string[] {
  const problems: string[] = [];
  const cortex = condition !== 'A';
  const allowed = new Set([...BUILT_IN, ...ALWAYS_THERE, ...(cortex ? CORTEX_TOOLS : [])]);
  const tools = names(init.tools);
  if (!tools) return ['no list of tools'];
  problems.push(...tools.filter((tool) => !allowed.has(tool)).map((tool) => `tool "${tool}"`));
  problems.push(...(cortex ? CORTEX_TOOLS : []).filter((tool) => !tools.includes(tool)).map((tool) => `tool "${tool}" missing`));
  const servers = init.mcp_servers as { name: string; status: string }[] | undefined;
  if (!Array.isArray(servers)) return [...problems, 'no list of MCP servers'];
  problems.push(...servers.filter((s) => !cortex || s.name !== 'cortex').map((s) => `server "${s.name}"`));
  if (cortex && !servers.some((s) => s.name === 'cortex' && s.status === 'connected')) {
    problems.push('server "cortex" is not connected');
  }
  const plugins = Array.isArray(init.plugins) ? init.plugins.filter((entry) => !isOwnPlugin(entry)) : init.plugins;
  for (const [value, what] of [[plugins, 'plugin'], [init.skills, 'skill']] as const) {
    problems.push(...(names(value) ?? []).map((name) => `${what} "${name}"`));
  }
  if (init.permissionMode !== 'dontAsk') problems.push(`permission mode "${String(init.permissionMode)}"`);
  return problems;
}

/** A run that shows what it must not have: the benchmark stops. */
export class IsolationError extends Error {}
/** A run that did not finish. It may have been paid for: `costUsd` is what it reported, if it did. */
export class RunFailed extends Error {
  constructor(message: string, readonly costUsd: number | null = null) {
    super(message);
  }
}

export type Answer = {
  answer: string;
  costUsd: number;
  /** Everything that was read and written, cached or not. */
  tokens: number;
  turns: number;
  ms: number;
  model: string;
  apiKeySource: string;
  tools: string[];
  /** The limit it reached, if it did: an outcome, with no answer to grade. */
  noAnswer: 'turns' | 'cap' | false;
  /** Each tool it used, with what came back. */
  calls: ToolCall[];
};
export type ToolCall = { name: string; input: Record<string, unknown>; result: string; isError: boolean };
type Part = {
  type: string; id?: string; name?: string; input?: Record<string, unknown>;
  tool_use_id?: string; content?: string | { text?: string }[]; is_error?: boolean;
};

/** A script runs in this Node; anything else runs as it is. */
const command = (claude: string, args: string[]): [string, string[]] =>
  (/\.[cm]?js$/.test(claude) ? [process.execPath, [claude, ...args]] : [claude, args]);

/** `claude` by itself: on Windows npm puts a .cmd there, which cannot be started safely. */
export function findClaude(given?: string): string {
  if (given) return path.resolve(given);
  if (process.platform !== 'win32') return 'claude';
  const found = (process.env.PATH ?? '').split(path.delimiter).flatMap((dir) => [
    path.join(dir, 'claude.exe'), path.join(dir, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'),
  ]).find((file) => fs.existsSync(file));
  if (!found) throw new Error('claude.exe is not on the PATH: give it with --claude <path>');
  return found;
}

export async function claudeVersion(claude: string): Promise<string> {
  const [file, args] = command(claude, ['--version']);
  const { execFileSync } = await import('node:child_process');
  return execFileSync(file, args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

export async function runClaude(run: {
  claude: string; args: string[]; env: Record<string, string>; cwd: string; prompt: string;
  condition: Condition; timeoutMs: number;
  /** Everything the run writes, as it comes. */
  onOutput?: (text: string) => void;
}): Promise<Answer> {
  const [file, args] = command(run.claude, run.args);
  const child = spawn(file, args, { cwd: run.cwd, env: run.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let init: Line | undefined;
  let result: Line | undefined;
  let broken: Error | undefined;
  let stderr = '';
  let timedOut = false;
  const stop = (err: Error) => {
    broken ??= err;
    child.kill();
  };
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (err) => { broken ??= new RunFailed(`Claude Code did not start: ${err.message}`, 0); resolve(null); });
    child.on('close', resolve);
  });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, run.timeoutMs);
  child.stderr.on('data', (data) => { run.onOutput?.(String(data)); stderr = (stderr + data).slice(-2000); });
  child.stdout.on('data', (data) => run.onOutput?.(String(data)));
  const calls = new Map<string, ToolCall>();
  child.stdin.on('error', () => {}); // A run that ends early is told from its exit.
  child.stdin.end(run.prompt);
  const allowed = new Set([...BUILT_IN, ...ALWAYS_THERE, ...(run.condition === 'A' ? [] : CORTEX_TOOLS)]);
  createInterface({ input: child.stdout }).on('line', (text) => {
    let line: Line;
    try {
      line = JSON.parse(text) as Line;
    } catch {
      return; // Not part of the protocol.
    }
    if (line.type === 'system' && line.subtype === 'init') {
      init = line;
      // Before it answers: what it may not have, it must not get to use.
      const problems = checkInit(run.condition, line);
      if (problems.length > 0) stop(new IsolationError(`Isolation of ${run.condition} failed: ${problems.join(', ')}`));
    } else if (line.type === 'assistant' || line.type === 'user') {
      const content = (line.message as { content?: Part[] | string } | undefined)?.content;
      for (const part of Array.isArray(content) ? content : []) {
        if (part.type === 'tool_use') {
          calls.set(part.id!, { name: part.name!, input: part.input ?? {}, result: '', isError: false });
          if (!allowed.has(part.name!)) stop(new IsolationError(`Isolation of ${run.condition} failed: it called "${part.name}"`));
        } else if (part.type === 'tool_result' && calls.has(part.tool_use_id!)) {
          const call = calls.get(part.tool_use_id!)!;
          call.result = typeof part.content === 'string' ? part.content : (part.content ?? []).map((c) => c.text ?? '').join('');
          call.isError = part.is_error === true;
        }
      }
    } else if (line.type === 'result') {
      result = line;
    }
  });
  const code = await closed;
  clearTimeout(timer);

  const cost = typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null;
  if (broken) throw broken;
  if (timedOut) throw new RunFailed(`No answer within ${run.timeoutMs / 60_000} minutes`, cost);
  if (!result) throw new RunFailed(`Claude Code ended (${code}) without a result: ${stderr.trim().slice(-500)}`);
  const noAnswer = result.subtype === 'error_max_turns' ? 'turns' : result.subtype === 'error_max_budget_usd' ? 'cap' : false;
  if (!noAnswer && (result.subtype !== 'success' || result.is_error || typeof result.result !== 'string')) {
    throw new RunFailed(`${String(result.subtype)}: ${String(result.result ?? '').slice(0, 300)}`, cost);
  }
  if (!init) throw new IsolationError('The run did not report its tools, so its isolation is not known');
  const usage = result.usage as Record<string, number> | undefined;
  // At the cap, `usage` leaves out the response that crossed it; `modelUsage` has it.
  const models = noAnswer === 'cap'
    ? Object.values((result.modelUsage ?? {}) as Record<string, Record<string, number>>) : [];
  const tokens = models.length > 0
    ? models.reduce((sum, m) => sum + ['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens']
      .reduce((part, key) => part + (m[key] ?? 0), 0), 0)
    : ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
      .reduce((sum, key) => sum + (usage?.[key] ?? 0), 0);
  if (cost === null || !usage) throw new RunFailed('The result reports no cost or no tokens', cost);
  return {
    answer: noAnswer ? '' : result.result as string,
    noAnswer,
    calls: [...calls.values()],
    costUsd: cost,
    tokens,
    turns: Number(result.num_turns),
    ms: Number(result.duration_ms),
    model: String(init.model),
    apiKeySource: String(init.apiKeySource),
    tools: names(init.tools)!,
  };
}
