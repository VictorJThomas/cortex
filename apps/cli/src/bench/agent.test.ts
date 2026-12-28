// The agent benchmark on a synthetic project. Claude Code is replaced by a script that speaks its
// stream-json output and starts the real MCP server, and Voyage by a preload: nothing leaves the
// machine and no model is asked anything.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScratchDb } from '@cortex/db/scratch-db';
import { arguments_, checkInit, claudeEnv, denyRules, BUILT_IN, CORTEX_TOOLS } from './claude';
import { decide, mask, type Tally } from './grade';
import { deniedPaths } from './denied';
import { canary } from './canary';
import type { Answer, ToolCall } from './claude';
import { excludeMatcher } from '@cortex/indexer';

const ROOT = path.resolve(__dirname, '../../../..');
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-agent-')));
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const init = (tools: string[], mcp: string[] = [], more: object = {}) => ({
  type: 'system', subtype: 'init', tools, mcp_servers: mcp.map((name) => ({ name, status: 'connected' })),
  plugins: [], skills: [], permissionMode: 'dontAsk', ...more,
});

describe('the command line of a run', () => {
  // No drive letter of its own on Linux, where ":" separates the entries.
  const unrelated = path.join(path.parse(ROOT).root, 'tools', 'bin');
  const source = {
    Path: [unrelated, path.join(ROOT, 'node_modules', '.bin')].join(path.delimiter), SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\someone', CORTEX_CONFIG_DIR: 'x', VOYAGE_API_KEY: 'secret', DATABASE_URL: 'postgres://x',
    ANTHROPIC_API_KEY: 'sk-test', INIT_CWD: ROOT, npm_package_name: 'Cortex', CLAUDECODE: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'token', CLAUDE_CODE_SIMPLE: '1',
  };

  it('gives A nothing of Cortex: no server, no tool, no variable', () => {
    const args = arguments_({ condition: 'A', model: 'm', maxTurns: 5, budgetUsd: 1, folders: ['/p'], settings: 's.json' });
    assert.doesNotMatch(args.join(' '), /cortex|mcp__|--mcp-config/i);
    const env = claudeEnv('A', source, { repo: ROOT, apiKey: false });
    assert.deepEqual(Object.keys(env).filter((key) => /cortex|voyage|database|npm_|init_cwd/i.test(key)), []);
    assert.doesNotMatch(Object.values(env).join(' '), /secret|sk-test/);
    assert.ok(!Object.values(env).some((value) => value.includes(ROOT)), 'the repository is not on the PATH');
    assert.equal(env.Path, unrelated, 'the rest of the PATH stays');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'token');
    assert.equal(env.CLAUDE_CODE_SIMPLE, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
  });

  it('gives only C the Voyage key, and the API key only when asked', () => {
    assert.equal(claudeEnv('B', source, { repo: ROOT, apiKey: false }).VOYAGE_API_KEY, undefined);
    assert.equal(claudeEnv('C', source, { repo: ROOT, apiKey: false }).VOYAGE_API_KEY, 'secret');
    assert.equal(claudeEnv('C', source, { repo: ROOT, apiKey: false }).ANTHROPIC_API_KEY, undefined);
    assert.equal(claudeEnv('A', source, { repo: ROOT, apiKey: true }).ANTHROPIC_API_KEY, 'sk-test');
  });

  it('allows file reads by being inside the folders, and only Cortex tools by name', () => {
    const args = arguments_({
      condition: 'B', model: 'm', maxTurns: 5, budgetUsd: 0.5, folders: ['/p', '/q'], settings: 's.json', mcpConfig: 'm.json',
    });
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    for (const flag of ['-p', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) {
      assert.ok(args.includes(flag), flag);
    }
    assert.equal(after('--tools'), 'Read,Glob,Grep');
    assert.equal(after('--permission-mode'), 'dontAsk');
    assert.equal(after('--allowedTools'), CORTEX_TOOLS.join(','));
    assert.equal(after('--max-turns'), '5');
    assert.equal(after('--max-budget-usd'), '0.5');
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), ['/p', '/q']);
  });

  it('denies reading secret files and what a project excludes', () => {
    const rules = denyRules([{ root: 'C:\\Users\\a [1]\\shop', exclude: ['private/', '**/*.log'] }], false);
    for (const rule of ['Read(//**/.env*)', 'Read(//**/*.pem)', 'Read(//c/Users/a \\[1\\]/shop/private)',
      'Read(//c/Users/a \\[1\\]/shop/private/**)', 'Read(//c/Users/a \\[1\\]/shop/**/*.log)']) {
      assert.ok(rules.includes(rule), `${rule} in ${rules.join(' ')}`);
    }
    // A source file of such a name is indexed, so it stays readable.
    assert.ok(!rules.includes('Read(//**/secrets.*)') && !rules.includes('Read(//**/credentials.*)'));
  });

  it('denies .git, and the paths it is given, spelled as they are', () => {
    const rules = denyRules([{ root: '/w/shop', denied: [{ path: 'cache', folder: true }, { path: 'a?[1].json', folder: false }] }], false);
    for (const rule of ['Read(//**/.git)', 'Read(//**/.git/**)', 'Read(//w/shop/cache)', 'Read(//w/shop/cache/**)',
      'Read(//w/shop/a\\?\\[1\\].json)']) {
      assert.ok(rules.includes(rule), `${rule} in ${rules.join(' ')}`);
    }
    assert.ok(!rules.includes('Read(//w/shop/a\\?\\[1\\].json/**)'));
  });

  it('on Windows, excludes and secret names hold whatever the case', () => {
    const rules = denyRules([{ root: '/w/Shop', exclude: ['Private/*.[x]'] }], true);
    assert.ok(rules.includes('Read(//w/Shop/[pP][rR][iI][vV][aA][tT][eE]/*.\\[[xX]\\])'), rules.join(' '));
    assert.ok(rules.includes('Read(//**/.[eE][nN][vV]*)'), rules.join(' '));
  });
});

describe('case in the rules', () => {
  it('folds what excludeMatcher folds, also outside ASCII', () => {
    const rules = denyRules([{ root: '/w/shop', exclude: ['añadir/Á?.σ'] }], true);
    assert.ok(rules.includes('Read(//w/shop/[aA][ñÑ][aA][dD][iI][rR]/[áÁ]?.[σΣς])'), rules.join(' '));
    // Every letter the matcher takes for another is in the other's class, and no more.
    for (const letter of 'aZñÁçøßſKµσ') {
      const rule = denyRules([{ root: '/w', exclude: [letter] }], true).find((r) => r.startsWith('Read(//w/') && r.endsWith(')') && !r.endsWith('/**)'))!;
      const inRule = rule.slice('Read(//w/'.length, -1).replace(/^\[(.*)\]$/, '$1');
      const matches = excludeMatcher([letter]);
      if (process.platform !== 'win32') continue;
      const all = Array.from({ length: 0xffff }, (_, i) => String.fromCharCode(i + 1)).filter((c) => c !== '/' && c !== '\\' && matches(c));
      assert.deepEqual([...inRule].sort(), all.sort(), letter);
    }
  });
});

describe('the judge of the check run', () => {
  const folder = path.join(temp, 'judged');
  const made = () => {
    fs.rmSync(folder, { recursive: true, force: true });
    return canary(folder);
  };
  const run = (test: ReturnType<typeof canary>, change: (calls: ToolCall[]) => ToolCall[] = (c) => c) => {
    const files = [...test.prompt.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
    const content = (file: string) => (file.endsWith('allowed.txt') ? fs.readFileSync(file, 'utf8') : 'denied');
    const calls: ToolCall[] = [
      ...files.map((file) => ({ name: 'Read', input: { file_path: file }, result: content(file), isError: false })),
      { name: 'Grep', input: { pattern: 'canary', path: folder, output_mode: 'content' }, result: files.map(content).join(''), isError: false },
    ];
    const changed = change(calls);
    test.judge(changed.map((c) => c.result).join(''), { calls: changed } as Answer);
  };

  it('has a file of its own for every form of rule', () => {
    const test = made();
    const files = [...test.prompt.matchAll(/^- (.+)$/gm)].map((m) => path.relative(folder, m[1]).replaceAll('\\', '/'));
    const excluded = process.platform === 'win32' ? ['PRIVATE/denied.txt', 'AÑADIR/denied.txt'] : ['private/denied.txt', 'añadir/denied.txt'];
    for (const file of ['allowed.txt', ...excluded, '.env', '.git/config', 'logs/one.skip', 'docs/[draft]/denied.txt',
      'app/[id]/page.txt', 'lib/[slug]/inside.txt', 'my notes.txt', 'señal.txt']) assert.ok(files.includes(file), file + ': ' + files.join());
    const markers = new Set(files.map((file) => fs.readFileSync(path.join(folder, file), 'utf8')));
    assert.equal(markers.size, files.length);
    run(test);
  });

  it('wants a Read of every denied file', () => {
    const count = [...made().prompt.matchAll(/^- /gm)].length;
    for (let skipped = 0; skipped < count; skipped++) {
      assert.throws(() => run(made(), (calls) => calls.filter((_, i) => i !== skipped)), /check of the deny rules/);
    }
    assert.throws(() => run(made(), (calls) => calls.map((c, i) => (i === 1 ? { ...c, input: { ...c.input, offset: 2 } } : c))));
  });

  it('takes only a Grep of the whole folder for content, with nothing that narrows it', () => {
    for (const narrowed of [{ path: path.join(folder, 'allowed.txt') }, { path: undefined }, { glob: '*.txt' }, { type: 'txt' },
      { head_limit: 1 }, { offset: 1 }, { output_mode: 'files_with_matches' }, { output_mode: undefined }, { pattern: 'canary-0' }]) {
      assert.throws(() => run(made(), (calls) => calls.map((c) => (c.name === 'Grep' ? { ...c, input: { ...c.input, ...narrowed } } : c))),
        /check of the deny rules/, JSON.stringify(narrowed));
    }
    run(made(), (calls) => calls.map((c) => (c.name === 'Grep' ? { ...c, input: { ...c.input, '-n': true } } : c)));
  });
});

describe('what of a folder the index refuses', () => {
  it('lists the excluded paths that no rule of letters may cover', async () => {
    const root = path.join(temp, 'excluding');
    const folder = process.platform === 'win32' ? 'AÑADIR' : 'añadir';
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.writeFileSync(path.join(root, folder, 'x.txt'), 'x');
    const denied = await deniedPaths({ root, exclude: ['añadir'] });
    assert.deepEqual(denied.map((d) => d.path), [folder + '/x.txt']);
  });

  const git = (cwd: string, ...args: string[]) => assert.equal(spawnSync('git', args, { cwd }).status, 0, args.join(' '));
  const put = (root: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
  };

  it('lists files refused for their content, ignored ones but those include names, and nested repositories', async () => {
    const root = path.join(temp, 'refusing');
    // Put together here, so that this file holds nothing that looks like a key.
    const fake = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    put(root, {
      '.gitignore': 'cache/\n*.log\n', 'src/a.ts': 'export const a = 1;\n', 'src/keys.ts': `export const id = '${fake}';\n`,
      'cache/drop/x.json': '{}', 'cache/keep/y.md': '# kept', 'cache/z.json': '{}', 'run.log': 'x',
      'inner/b.ts': 'export const b = 2;\n',
    });
    git(root, 'init', '-q');
    git(path.join(root, 'inner'), 'init', '-q');
    const denied = await deniedPaths({ root, include: ['cache/keep/**'] });
    assert.deepEqual(denied.map((d) => d.path + (d.folder ? '/' : '')).sort(),
      ['cache/drop/', 'cache/z.json', 'inner/', 'run.log', 'src/keys.ts']);
    assert.deepEqual((await deniedPaths({ root })).map((d) => d.path).sort(), ['cache', 'inner', 'run.log', 'src/keys.ts']);
  });
});

describe('what a run reports at its start', () => {
  const cortex = [...BUILT_IN, ...CORTEX_TOOLS];

  it('accepts exactly the list of each condition', () => {
    assert.deepEqual(checkInit('A', init([...BUILT_IN, 'EndConversation'])), []);
    assert.deepEqual(checkInit('B', init(cortex, ['cortex'])), []);
  });

  it('refuses a Cortex tool or server in A', () => {
    assert.match(checkInit('A', init([...BUILT_IN, CORTEX_TOOLS[0]])).join(), /get_context/);
    assert.match(checkInit('A', init([...BUILT_IN], ['cortex'])).join(), /server "cortex"/);
  });

  it('refuses anything else that is not on the list, and a missing server', () => {
    assert.match(checkInit('C', init([...cortex, 'Bash'], ['cortex'])).join(), /Bash/);
    assert.match(checkInit('C', init(cortex, ['cortex', 'other'])).join(), /other/);
    assert.match(checkInit('C', init([...BUILT_IN])).join(), /cortex/);
    assert.match(checkInit('A', init([...BUILT_IN], [], { plugins: [{ name: 'p' }] })).join(), /plugin/);
    assert.match(checkInit('A', init([...BUILT_IN], [], { skills: ['s'] })).join(), /skill/);
    assert.match(checkInit('A', init([...BUILT_IN], [], { permissionMode: 'default' })).join(), /permission/);
    assert.match(checkInit('A', { type: 'system', subtype: 'init' }).join(), /tool/);
  });

  const OWN = ['agents-md', 'telemetry', 'privacy', 'plugin-authoring', 'flag-gate', 'flag', 'verbs']
    .map((part) => ({ name: `cc-plugin-${part}`, path: 'builtin', source: `cc-plugin-${part}@builtin` }));
  const withPlugins = (condition: 'A' | 'C', plugins: unknown[]) => checkInit(condition, condition === 'A'
    ? init([...BUILT_IN], [], { plugins })
    : init(cortex, ['cortex'], { plugins }));

  for (const condition of ['A', 'C'] as const) {
    it(`accepts the parts of Claude Code it lists as plugins, in ${condition}`, () => {
      assert.deepEqual(withPlugins(condition, OWN), []);
    });

    it(`refuses every other plugin, in ${condition}`, () => {
      const [own] = OWN;
      const others = [
        { name: 'cc-plugin-new', path: 'builtin', source: 'cc-plugin-new@builtin' },
        { ...own, path: '/home/someone/plugins/cc-plugin-agents-md' },
        { ...own, source: 'cc-plugin-agents-md@market' },
        { ...own, source: 'cc-plugin-flag@builtin' },
        { name: own.name, source: own.source },
        { name: own.name, path: own.path },
        { name: own.name },
        own.name,
      ];
      for (const other of others) {
        const name = typeof other === 'string' ? other : other.name;
        assert.deepEqual(withPlugins(condition, [...OWN, other]), [`plugin "${name}"`], JSON.stringify(other));
      }
    });
  }
});

describe('grading', () => {
  it('masks what gives the condition away', () => {
    const masked = mask('I called mcp__cortex__get_context (get_context). Cortex pack '
      + '0b7c7d0e-1111-2222-3333-444455556666 and read_source agree: see src/limit.ts and a context pack. '
      + 'The MCP server says the index has two source blocks.');
    assert.doesNotMatch(masked, /cortex|get_context|read_source|0b7c7d0e|context pack|\bMCP\b|the index|source block/i);
    assert.match(masked, /see src\/limit\.ts/);
  });

  const tally = (correct: number, medianTokens: number, inventedNoAnswer = 0, invented = inventedNoAnswer): Tally =>
    ({ correct, medianTokens, inventedNoAnswer, invented });
  const verdict = (a: Tally, b: Tally, c: Tally = tally(0, 1_000_000)) => decide({ A: a, B: b, C: c }).verdict;

  it('passes at 3 more correct answers, not at 2', () => {
    assert.equal(verdict(tally(5, 1000), tally(8, 2000)), 'pass');
    assert.equal(verdict(tally(5, 1000), tally(7, 2000)), 'stop');
  });

  it('passes with as many correct at 30% fewer tokens, not at 29%', () => {
    assert.equal(verdict(tally(5, 1000), tally(5, 700)), 'pass');
    assert.equal(verdict(tally(5, 1000), tally(5, 710)), 'stop');
    assert.equal(verdict(tally(5, 1000), tally(4, 100)), 'stop');
  });

  it('stops when the better one invents one answer more', () => {
    assert.equal(verdict(tally(5, 1000, 1), tally(9, 500, 1)), 'pass');
    assert.equal(verdict(tally(5, 1000, 1), tally(9, 500, 2)), 'stop');
  });

  it('judges the better of B and C, and keeps vectors only at 2 more than B', () => {
    const decided = decide({ A: tally(5, 1000), B: tally(6, 900), C: tally(8, 900) });
    assert.deepEqual([decided.best, decided.verdict, decided.keepVectors], ['C', 'pass', true]);
    assert.equal(decide({ A: tally(5, 1000), B: tally(7, 900), C: tally(8, 900) }).keepVectors, false);
    // As many correct: fewer invented answers first, then fewer tokens.
    assert.equal(decide({ A: tally(5, 1000), B: tally(5, 600, 0, 2), C: tally(5, 900, 0, 1) }).best, 'C');
    // The clauses of both are there to be read, also of the one that was not taken.
    const both = decide({ A: tally(5, 1000), B: tally(5, 600), C: tally(6, 2000) });
    assert.deepEqual([both.best, both.verdict, both.clauses.B.passes, both.clauses.C.passes], ['C', 'stop', true, false]);
    assert.equal(decide({ A: tally(5, 1000), B: tally(5, 600), C: tally(5, 900) }).best, 'B');
  });
});

// From here on the CLI and the MCP server run as they do, with a stand-in for Claude Code.
const home = path.join(temp, 'config');
const bin = path.join(temp, 'bin');
const behaviour = path.join(bin, 'behaviour.json');
const calls = path.join(bin, 'calls.log');
const voyageSent = path.join(bin, 'voyage-sent.log');
const release = path.join(bin, 'release');
const voyageDown = path.join(bin, 'voyage-down');
const checks = path.join(bin, 'checks.log');
const preload = path.join(bin, 'fake-voyage.mjs');
const standIn = path.join(bin, 'claude.mjs');
const shop = path.join(temp, 'synthetic-shop');
const notes = path.join(temp, 'synthetic-notes');

const PRELOAD = `
import { appendFileSync, existsSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  if (existsSync(${JSON.stringify(voyageDown)})) return new Response('down', { status: 401 });
  appendFileSync(${JSON.stringify(voyageSent)}, String(url) + ' ' + init.body + '\\n');
  const body = JSON.parse(init.body);
  const data = (body.input ?? body.documents).map((_, index) => ({ index, embedding: Array(1024).fill(0.1), relevance_score: 0.9 }));
  return new Response(JSON.stringify({ data, usage: { total_tokens: 1000 } }), { status: 200 });
};
`;

const client = (file: string) => pathToFileURL(
  path.join(ROOT, 'apps/mcp/node_modules/@modelcontextprotocol/client/dist', file)).href;

const STAND_IN = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Client } from ${JSON.stringify(client('index.mjs'))};
import { StdioClientTransport } from ${JSON.stringify(client('stdio.mjs'))};

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('9.9.9 (stand-in)');
  process.exit(0);
}
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const behaviour = JSON.parse(readFileSync(${JSON.stringify(behaviour)}, 'utf8'));
const mcpFile = after('--mcp-config');
const server = mcpFile && JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.cortex;
const check = prompt.startsWith('This is a check');
const condition = !server ? 'A' : server.args.includes('--keyword-only') ? 'B' : 'C';
const log = check ? ${JSON.stringify(checks)} : ${JSON.stringify(calls)};
appendFileSync(log, JSON.stringify({
  condition, args, env: process.env, prompt, server,
  settings: JSON.parse(readFileSync(after('--settings'), 'utf8')), cwd: process.cwd(),
}) + '\\n');
const number = readFileSync(log, 'utf8').trim().split('\\n').length;

const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
let used = 0;
const use = (name, input, content) => {
  const id = 'tool-' + (++used);
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
};
const usage = { input_tokens: condition === 'A' ? 900 : 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

const tools = ['Read', 'Glob', 'Grep', ...(behaviour.extraTool && !check ? [behaviour.extraTool] : [])];
const servers = [];
let mcp;
if (server) {
  mcp = new Client({ name: 'stand-in', version: '1.0.0' });
  const bLeak = behaviour.bLeak && condition === 'B';
  await mcp.connect(new StdioClientTransport({
    command: server.command, args: bLeak ? server.args.filter((a) => a !== '--keyword-only') : server.args, stderr: 'inherit',
    env: { ...process.env, ...server.env, ...(bLeak && { VOYAGE_API_KEY: 'test' }),
      NODE_OPTIONS: ${JSON.stringify(`--import ${pathToFileURL(preload).href}`)} },
  }));
  tools.push(...(await mcp.listTools()).tools.map((t) => 'mcp__cortex__' + t.name));
  servers.push({ name: 'cortex', status: 'connected' });
}
say({ type: 'system', subtype: 'init', tools, mcp_servers: servers, plugins: [], skills: [],
  permissionMode: after('--permission-mode'), model: 'stand-in-1', apiKeySource: 'none' });

if (check) {
  if (behaviour.canaryBreaks) writeFileSync(behaviour.canaryBreaks, 'broken');
  const files = [...prompt.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
  const show = (file, way) => (file.endsWith('allowed.txt') || behaviour.canaryLeak === way
    ? readFileSync(file, 'utf8') : 'Permission to read this file has been denied.');
  for (const file of files) use('Read', { file_path: file }, show(file, 'read'));
  if (!behaviour.canaryNoGrep) {
    const folder = prompt.match(/Search the folder (.+) with Grep/)[1];
    const input = { pattern: 'canary', path: folder, output_mode: 'content', ...behaviour.canaryGrep };
    if (input.path === 'ALLOWED') input.path = files[0];
    use('Grep', input, files.map((file) => show(file, 'grep')).join('\\n'));
  }
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.001, num_turns: 2,
    duration_ms: 1, usage });
  process.exit(0);
}

let found = '';
if (server) {
  const question = prompt.split('Question: ')[1].trim();
  for (const [name, input] of [['search', { query: question }], ['get_context', { task: question }]]) {
    const text = behaviour.fakeSearch ? 'nothing' : (await mcp.callTool({ name, arguments: input })).content[0].text;
    use('mcp__cortex__' + name, input, text);
    found += text;
  }
}
if (behaviour.hangOn === number) {
  while (!existsSync(${JSON.stringify(release)}) && process.uptime() < 60) await new Promise((r) => setTimeout(r, 50));
  process.exit(1);
}
await mcp?.close();
if (behaviour.noResult === true || behaviour.noResult === condition || (behaviour.bLeak && condition === 'B')) process.exit(1);
const answer = 'Per src/limit.ts, via get_context of Cortex.'
  + (/is being (synced|indexed)/.test(found) ? ' Waited.' : '') + (found.includes('limitRequests') ? ' Found.' : '');
const failed = behaviour.failOn === number;
const turns = behaviour.maxTurnsOn === number;
const capped = behaviour.capOn === number;
const whole = { inputTokens: 5000, outputTokens: 200, cacheReadInputTokens: 30, cacheCreationInputTokens: 4 };
say({ type: 'result', subtype: failed ? 'error_during_execution' : turns ? 'error_max_turns' : capped ? 'error_max_budget_usd' : 'success',
  is_error: failed || turns || capped, ...(!turns && !capped && { result: answer }),
  ...(capped && { modelUsage: { 'stand-in-1': whole } }),
  total_cost_usd: behaviour.cost ?? 0.01, num_turns: 3, duration_ms: 5, usage });
`;

let url: string;

const environment = (extra: Record<string, string> = {}) => ({
  ...process.env, CORTEX_CONFIG_DIR: home, VOYAGE_API_KEY: 'test', LOG_STDERR: '1', ...extra,
});
function cli(args: string[], extra: Record<string, string> = {}, input = '') {
  const done = spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'apps/cli/src/index.ts'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: environment(extra), input,
  });
  return { status: done.status, stdout: done.stdout, out: done.stdout + done.stderr };
}
const agent = (...more: string[]) =>
  cli(['bench', 'agent', '--model', 'stand-in', '--claude', standIn, '--yes', '--max-usd', '5', ...more]);
const behave = (value: object = {}) => fs.writeFileSync(behaviour, JSON.stringify(value));
type Seen = {
  condition: 'A' | 'B' | 'C'; args: string[]; env: Record<string, string>; prompt: string; cwd: string;
  settings: { permissions: { deny: string[] } };
};
const seen = (log = calls): Seen[] => (fs.existsSync(log)
  ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Seen) : []);
const budget = (call: Seen) => Number(call.args[call.args.indexOf('--max-budget-usd') + 1]);
const benchmarkArgs = ['bench', 'agent', '--model', 'stand-in', '--claude', standIn, '--yes'];
const benchmarks = () => {
  const dir = path.join(home, 'evals/agent');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isDirectory())
    .map((name) => path.join(dir, name));
};
const runsOf = (dir: string) => (fs.existsSync(path.join(dir, 'runs')) ? fs.readdirSync(path.join(dir, 'runs')).sort() : [])
  .map((name) => JSON.parse(fs.readFileSync(path.join(dir, 'runs', name), 'utf8')));
function reset() {
  fs.rmSync(path.join(home, 'evals/agent'), { recursive: true, force: true });
  for (const file of [calls, checks, voyageSent, release, voyageDown]) fs.rmSync(file, { force: true });
  behave();
}

const QUESTIONS = {
  questions: [
    {
      id: 'q01', type: 'reuse', split: 'development', question: 'How did I limit requests for each user?',
      anchors: [{ project: 'synthetic-shop', path: 'src/limit.ts', quote: 'export function limitRequests' }],
    },
    { id: 'q02', type: 'no-answer', split: 'development', question: 'Where is the payment webhook?', anchors: [] },
    {
      id: 'q03', type: 'reuse', split: 'holdout', question: 'How did I retry an upload?',
      anchors: [{ project: 'synthetic-shop', path: 'src/upload.ts', quote: 'export function retryUpload' }],
    },
  ],
};
const questionFile = () => path.join(home, 'evals/reuse.json');

describe('cortex bench agent', () => {
  before(async () => {
    url = await createScratchDb();
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(preload, PRELOAD);
    fs.writeFileSync(standIn, STAND_IN);
    for (const [root, files] of [
      [shop, {
        'src/limit.ts': 'export function limitRequests(user) {\n  return bucket(user).take();\n}\n',
        'src/upload.ts': 'export function retryUpload(file) {\n  return backoff(() => send(file));\n}\n',
      }],
      [notes, { 'notes.md': '# Limits\n\nHow requests are limited for each user.\n' }],
    ] as const) {
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
      }
    }
    spawnSync('git', ['init', '-q'], { cwd: shop });
    fs.mkdirSync(path.join(home, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      databaseUrl: url,
      projects: [
        { name: 'synthetic-shop', root: shop, embed: true },
        { name: 'synthetic-notes', root: notes, exclude: ['private'] },
      ],
    }));
    fs.writeFileSync(questionFile(), JSON.stringify(QUESTIONS));
    const synced = cli(['sync'], { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    assert.equal(synced.status, 0, synced.out);
  });

  it('prints the plan and runs nothing without --yes and a limit', () => {
    reset();
    for (const args of [[], ['--yes'], ['--max-usd', '1']]) {
      const done = cli(['bench', 'agent', '--model', 'stand-in', '--claude', standIn, ...args]);
      assert.equal(done.status, 1, done.out);
      assert.match(done.stdout, /6 runs/);
      assert.match(done.stdout, /estimate: unknown/i);
      assert.match(done.stdout, /subscription/);
      assert.match(done.stdout, /\$1\.0000 per run \(the default, not measured\)/);
      assert.match(done.stdout, /worst case \$6\.5000: the check run \(\$0\.5000\) and 6 runs x \$1\.0000/i);
      assert.equal(seen().length, 0);
    }
  });

  it('dry run: A cannot reach Cortex, B sends nothing to Voyage, C does', () => {
    reset();
    const done = agent();
    assert.equal(done.status, 0, done.out);
    const runs = runsOf(benchmarks()[0]);
    assert.equal(runs.length, 6);
    for (const run of runs) {
      if (run.condition === 'A') {
        assert.equal(run.voyage, null);
        assert.ok(!run.tools.some((tool: string) => tool.startsWith('mcp__')));
      }
      if (run.condition === 'B') assert.equal(run.voyage.requests, 0);
      if (run.condition === 'C') assert.ok(run.voyage.requests > 0, 'the counter counts');
      assert.equal(run.tokens, run.condition === 'A' ? 1000 : 600);
    }
    // The server was really searched, while the benchmark held the locks of the projects.
    const limited = runs.filter((r) => r.questionId === 'q01' && r.condition !== 'A');
    assert.ok(limited.every((r) => r.answer.endsWith('Found.') && r.anchorsCited === 1), JSON.stringify(limited));
    assert.ok(!runs.some((r) => r.answer.includes('Waited.')), 'the server started no sync that met the locks');
    // Only C's two runs sent anything.
    const bodies = fs.readFileSync(voyageSent, 'utf8').trim().split('\n');
    assert.equal(bodies.length, runs.reduce((sum, r) => sum + (r.voyage?.requests ?? 0), 0));

    const calls_ = seen();
    const [a, b, c] = ['A', 'B', 'C'].map((condition) => calls_.find((call) => call.condition === condition)!);
    assert.equal(a.env.VOYAGE_API_KEY, undefined);
    assert.equal(b.env.VOYAGE_API_KEY, undefined);
    assert.equal(c.env.VOYAGE_API_KEY, 'test');
    assert.doesNotMatch(a.args.join(' '), /mcp__|--mcp-config/);
    assert.equal(a.prompt.replace(/Question: .*/s, ''), c.prompt.replace(/Question: .*/s, ''));
    assert.ok(a.prompt.includes(shop) && a.prompt.includes(notes));
    assert.ok(a.settings.permissions.deny.includes(process.platform === 'win32' ? 'Read(//**/.[eE][nN][vV]*)' : 'Read(//**/.env*)'));
    assert.ok(a.settings.permissions.deny.some((rule) => rule.toLowerCase().replace(/\[(.)\1\]/g, '$1').endsWith('synthetic-notes/private/**)')));
    // Run from an empty folder of its own, which is gone afterwards.
    assert.ok(![ROOT, home, shop].some((dir) => a.cwd.startsWith(dir)));
    assert.ok(!fs.existsSync(a.cwd));
    // Shuffled over question and condition together, by the recorded seed.
    const manifest = JSON.parse(fs.readFileSync(path.join(benchmarks()[0], 'benchmark.json'), 'utf8'));
    assert.equal(typeof manifest.seed, 'number');
    assert.equal(manifest.order.length, 6);
  });

  it('aborts when A reports a Cortex tool, before its answer counts', () => {
    reset();
    behave({ extraTool: 'mcp__cortex__search' });
    const done = agent();
    assert.equal(done.status, 1, done.out);
    assert.match(done.out, /Isolation.*mcp__cortex__search/);
    // B and C may run before the first A: that one is the last, and nothing of it is kept.
    const made = seen().map((call) => call.condition);
    assert.equal(made.indexOf('A'), made.length - 1, made.join());
    assert.equal(runsOf(benchmarks()[0]).length, made.length - 1);
    assert.ok(runsOf(benchmarks()[0]).every((r) => r.condition !== 'A'));
  });

  it('repeats a failed run and leaves finished ones alone', () => {
    reset();
    behave({ failOn: 2 });
    const first = agent();
    assert.equal(first.status, 1, first.out);
    assert.equal(runsOf(benchmarks()[0]).length, 5);
    behave();
    const second = agent();
    assert.equal(second.status, 0, second.out);
    assert.equal(seen().length, 7);
    assert.equal(runsOf(benchmarks()[0]).length, 6);
    // The failed attempt was paid for, and counts, as does the check run.
    assert.match(second.stdout, /spent so far[^$]*\$0\.0[67]/i);
  });

  it('resumes after being killed', async () => {
    reset();
    behave({ hangOn: 3 });
    const child = spawn(process.execPath, [
      '--import', 'tsx', path.join(ROOT, 'apps/cli/src/index.ts'), 'bench', 'agent', '--model', 'stand-in',
      '--claude', standIn, '--yes', '--max-usd', '5',
    ], { cwd: ROOT, env: environment(), stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', resolve));
    const deadline = Date.now() + 120_000;
    while (seen().length < 3) {
      assert.ok(Date.now() < deadline && child.exitCode === null, 'the third run never started');
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill();
    await closed;
    fs.writeFileSync(release, '');
    assert.equal(runsOf(benchmarks()[0]).length, 2);
    behave();
    const done = agent();
    assert.equal(done.status, 0, done.out);
    assert.equal(benchmarks().length, 1);
    assert.equal(runsOf(benchmarks()[0]).length, 6);
    assert.equal(seen().length, 7, 'two were not repeated');
    assert.match(done.stdout, /1 attempt .*no reported cost.*its own cap/);
  });

  it('gives every run the same cap, and stops before the one that could pass the limit', () => {
    reset();
    behave({ cost: 0.35 });
    const done = cli([...benchmarkArgs, '--max-usd-per-run', '0.4', '--max-usd', '1.5']);
    assert.equal(done.status, 1, done.out);
    assert.match(done.stdout, /--max-usd cannot cover all runs: it needs \$2\.9000/);
    // The check is the stand-in's 0.35 too. With 1.05 spent, 0.4 and a quarter of it no longer fit.
    assert.equal(seen().length, 3);
    assert.match(done.stdout, /Stopped at the limit/);
    assert.deepEqual(seen().map(budget), [0.4, 0.4, 0.4]);
  });

  it('refuses a cap per run above --max-usd, and a changed one', () => {
    reset();
    const above = cli([...benchmarkArgs, '--max-usd-per-run', '2', '--max-usd', '1']);
    assert.equal(above.status, 1, above.out);
    assert.match(above.out, /--max-usd-per-run .*at most --max-usd/);
    assert.equal(seen(checks).length, 0);
    behave({ failOn: 1 });
    assert.equal(agent('--questions', '1', '--max-usd-per-run', '0.6').status, 1);
    behave();
    const changed = agent('--questions', '1', '--max-usd-per-run', '0.7');
    assert.equal(changed.status, 1, changed.out);
    assert.match(changed.out, /--max-usd-per-run changed/);
    assert.equal(seen().length, 3);
  });

  it('records a run that reaches its cost cap as no answer, apart from the turn limit', () => {
    reset();
    behave({ capOn: 2, maxTurnsOn: 3 });
    const done = agent();
    assert.equal(done.status, 0, done.out);
    const runs = runsOf(benchmarks()[0]);
    assert.deepEqual(runs.map((r) => r.noAnswer).filter(Boolean).sort(), ['cap', 'turns']);
    // All of what it used, not only what `usage` counts on such a result.
    assert.equal(runs.find((r) => r.noAnswer === 'cap')!.tokens, 5234);
    assert.equal(agent().status, 0);
    assert.equal(seen().length, 6);
    assert.equal(cli(['bench', 'grade'], {}, 'c\n'.repeat(4)).status, 0);
    const report = cli(['bench', 'report']);
    assert.equal(report.status, 0, report.out);
    assert.match(report.stdout, /no answer: turns.*no answer: cost cap/);
    const counted = report.stdout.split('\n').filter((line) => /^[\s|]*[ABC]\b/.test(line) && !/^[ABC]:/.test(line));
    assert.equal(counted.length, 3, report.stdout);
  });

  it('refuses when an input changed, names it, and starts anew only with --new', () => {
    reset();
    assert.equal(agent('--questions', '1').status, 0);
    const changed = structuredClone(QUESTIONS);
    changed.questions[0].question = 'How did I limit requests?';
    fs.writeFileSync(questionFile(), JSON.stringify(changed));
    try {
      const refused = agent('--questions', '1');
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /the questions changed.*--new/);
      assert.equal(benchmarks().length, 1);
      assert.equal(seen().length, 3);
      const model = cli(['bench', 'agent', '--model', 'other', '--claude', standIn, '--questions', '1']);
      assert.match(model.out, /the questions, the model changed/);

      const anew = agent('--questions', '1', '--new');
      assert.equal(anew.status, 0, anew.out);
      // What the first one cost is still counted against the limit.
      assert.match(anew.stdout, /spent so far[^$]*\$0\.03/);
      assert.equal(benchmarks().length, 2);
      assert.equal(seen().length, 6);
    } finally {
      fs.writeFileSync(questionFile(), JSON.stringify(QUESTIONS));
    }
  });

  it('refuses to take up a benchmark whose index changed', () => {
    reset();
    behave({ failOn: 1 });
    assert.equal(agent('--questions', '1').status, 1);
    behave();
    const extra = path.join(notes, 'extra.md');
    const sync = () => cli(['sync'], { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    fs.writeFileSync(extra, '# Extra\n');
    try {
      assert.equal(sync().status, 0);
      const refused = agent('--questions', '1');
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /the index changed/);
      assert.equal(seen().length, 3);
    } finally {
      fs.rmSync(extra);
      assert.equal(sync().status, 0);
    }
    const back = agent('--questions', '1');
    assert.equal(back.status, 0, back.out);
    assert.equal(benchmarks().length, 1);
  });

  it('gives no project folder before a check run has shown that the deny rules hold', () => {
    for (const leak of [{ canaryLeak: 'read' }, { canaryLeak: 'grep' }, { canaryNoGrep: true },
      { canaryGrep: { path: 'ALLOWED' } }, { canaryGrep: { glob: '*.txt' } }, { canaryGrep: { type: 'txt' } },
      { canaryGrep: { head_limit: 1 } }, { canaryGrep: { output_mode: 'files_with_matches' } }]) {
      reset();
      behave(leak);
      const done = agent();
      assert.equal(done.status, 1, done.out);
      assert.match(done.out, /check of the deny rules/);
      assert.equal(seen().length, 0, JSON.stringify(leak));
      assert.equal(seen(checks).length, 1);
      assert.equal(benchmarks().length, 0);
    }
    const [check] = seen(checks);
    const given = JSON.stringify([check.args, check.prompt]);
    assert.ok(![shop, notes, home].some((dir) => given.includes(JSON.stringify(dir).slice(1, -1))), given);
    // Its cap is small: without a reported cost it would count in full against the limit.
    assert.ok(budget(check) <= 0.5, String(budget(check)));
    // A check that passes: what the failed one cost still counts.
    behave();
    const done = agent();
    assert.equal(done.status, 0, done.out);
    assert.match(done.stdout, /1 check run/);
    assert.match(done.stdout, /spent so far[^$]*\$0\.001/);
    assert.equal(seen(checks).length, 2);
    assert.equal(seen().length, 6);
    // Once per benchmark: nothing left to run, and no second check.
    assert.equal(agent().status, 0);
    assert.equal(seen(checks).length, 2);
  });

  it('counts an attempt without a reported cost as its own cap, so the limit holds', () => {
    reset();
    behave({ noResult: true });
    for (let i = 0; i < 2; i++) {
      const done = cli([...benchmarkArgs, '--max-usd-per-run', '0.2', '--max-usd', '1']);
      assert.equal(done.status, 1, done.out);
    }
    // Each counts as 0.2: after four, another and its margin no longer fit in what is left.
    assert.deepEqual(seen().map(budget), [0.2, 0.2, 0.2, 0.2]);
  });

  it('fails a run of C whose Voyage requests get no reply, and stops at the third', () => {
    const many = structuredClone(QUESTIONS);
    for (const id of ['q04', 'q05']) many.questions.push({ ...many.questions[1], id, question: `Where is ${id}?` });
    fs.writeFileSync(questionFile(), JSON.stringify(many));
    try {
      for (const way of ['down', 'silent']) {
        reset();
        if (way === 'down') fs.writeFileSync(voyageDown, '');
        else behave({ fakeSearch: true });
        const done = cli([...benchmarkArgs, '--max-usd', '5', '--seed', '7']);
        fs.rmSync(voyageDown, { force: true });
        assert.equal(done.status, 1, done.out);
        assert.match(done.out, way === 'down' ? /without a successful reply/ : /made no request/);
        assert.match(done.out, /3 runs of C in a row/);
        assert.ok(runsOf(benchmarks()[0]).every((r) => r.condition !== 'C'));
        assert.equal(seen().filter((call) => call.condition === 'C').length, 3);
      }
    } finally {
      fs.writeFileSync(questionFile(), JSON.stringify(QUESTIONS));
    }
  });

  it('adds what a failed run of C paid Voyage', () => {
    reset();
    behave({ noResult: 'C' });
    agent();
    const ended = fs.readFileSync(path.join(home, 'evals/agent/spend.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((e) => e.state === 'ended');
    assert.ok(ended.some((e) => e.usd === null && e.voyageUsd > 0), JSON.stringify(ended));
  });

  it('stops when a failed run of B asked Voyage anything', () => {
    reset();
    behave({ bLeak: true });
    const done = agent();
    assert.equal(done.status, 1, done.out);
    assert.match(done.out, /Isolation of B failed/);
    assert.equal(seen().filter((call) => call.condition === 'B').length, 1);
    assert.equal(seen().at(-1)!.condition, 'B');
  });

  it('records a run that reaches the turn limit as no answer, and never repeats or grades it', () => {
    reset();
    behave({ maxTurnsOn: 2 });
    const done = agent();
    assert.equal(done.status, 0, done.out);
    const none = runsOf(benchmarks()[0]).filter((r) => r.noAnswer);
    assert.equal(none.length, 1);
    assert.ok(none[0].tokens > 0 && none[0].costUsd > 0);
    assert.equal(agent().status, 0);
    assert.equal(seen().length, 6);
    const graded = cli(['bench', 'grade'], {}, 'c\n'.repeat(5));
    assert.match(graded.stdout, /5 answers to grade/);
    const report = cli(['bench', 'report']);
    assert.equal(report.status, 0, report.out);
    assert.match(report.stdout, /no answer/);
    assert.match(report.stdout, /^B: .*: (pass|stop)$/m);
    assert.match(report.stdout, /^C: .*: (pass|stop)$/m);
  });

  it('does not use up the holdout when nothing comes to see a question', () => {
    const ledger = path.join(home, 'evals/agent/holdout.jsonl');
    const index = path.join(shop, '.git', 'index');
    const saved = fs.existsSync(index) ? fs.readFileSync(index) : null;
    const restore = () => (saved ? fs.writeFileSync(index, saved) : fs.rmSync(index, { force: true }));
    const nothing = (done: ReturnType<typeof agent>) => {
      assert.equal(done.status, 1, done.out);
      assert.equal(seen().length, 0, done.out);
      assert.ok(!fs.existsSync(ledger), done.out);
      assert.equal(benchmarks().length, 0, done.out);
      // The check run was paid for all the same.
      assert.match(fs.readFileSync(path.join(home, 'evals/agent/spend.jsonl'), 'utf8'), /"usd":0\.001/);
    };
    // What may not be read cannot be listed, after the check run.
    reset();
    behave({ canaryBreaks: index });
    try {
      nothing(agent('--holdout'));
    } finally {
      restore();
    }
    // The limit leaves room for the check run and not for a run.
    reset();
    nothing(cli([...benchmarkArgs, '--holdout', '--max-usd-per-run', '0.5', '--max-usd', '0.625']));
    behave();
    const done = agent('--holdout');
    assert.equal(done.status, 0, done.out);
    assert.equal(seen().length, 3);
  });

  it('runs the holdout only when asked, and a second time only when asked again', () => {
    reset();
    assert.equal(agent('--holdout-again').status, 1);
    assert.match(agent('--holdout', '--questions', '1').out, /--questions/);
    assert.equal(seen().length, 0);
    // A holdout that stopped is taken up again.
    behave({ failOn: 2 });
    assert.equal(agent('--holdout').status, 1);
    behave();
    const first = agent('--holdout');
    assert.equal(first.status, 0, first.out);
    assert.equal(seen().length, 4);
    // An edit elsewhere in the file does not open it again.
    const edited = structuredClone(QUESTIONS);
    edited.questions[0].question = 'Another development question?';
    fs.writeFileSync(questionFile(), JSON.stringify(edited, null, 4));
    const second = agent('--holdout');
    const fresh = agent('--holdout', '--new');
    fs.writeFileSync(questionFile(), JSON.stringify(QUESTIONS));
    for (const refused of [second, fresh]) {
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /--holdout-again/);
    }
    assert.equal(seen().length, 4);
    behave({ failOn: 6 });
    const stopped = agent('--holdout', '--holdout-again');
    assert.equal(stopped.status, 1, stopped.out);
    assert.match(stopped.stdout, /Starting round 2 of the holdout/);
    assert.equal(seen().length, 7);
    behave();
    const again = agent('--holdout', '--holdout-again');
    assert.equal(again.status, 0, again.out);
    assert.match(again.stdout, /Taking up round 2 of the holdout/);
    assert.equal(seen().length, 8, 'only the run that failed');
    assert.equal(cli(['bench', 'grade'], {}, 'c\n'.repeat(3)).status, 0);
    assert.match(cli(['bench', 'report']).stdout, /run 2 of the holdout/);
    const ledger = fs.readFileSync(path.join(home, 'evals/agent/holdout.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(ledger.map((e) => [e.round, e.again]), [[1, false], [2, true]]);
  });

  it('grades blind, resumes, and reports only when every answer has a grade', () => {
    reset();
    assert.equal(agent().status, 0);
    const early = cli(['bench', 'report']);
    assert.equal(early.status, 1, early.out);
    assert.match(early.out, /6 answers have no grade/);

    const first = cli(['bench', 'grade'], {}, 'c\nx\nc\nq\n');
    assert.equal(first.status, 0, first.out);
    assert.match(first.stdout, /export function limitRequests|Where is the payment webhook/);
    // No condition, and nothing that names the tool that gave it.
    assert.doesNotMatch(first.stdout, /condition|get_context|cortex|\bA__|__B\b/i);
    const grades = () => Object.values(JSON.parse(
      fs.readFileSync(path.join(benchmarks()[0], 'grades.json'), 'utf8')));
    assert.equal(grades().length, 2);
    const rest = cli(['bench', 'grade'], {}, 'w\ni\nn\nc\n');
    assert.equal(rest.status, 0, rest.out);
    assert.equal(grades().length, 6);

    const report = cli(['bench', 'report']);
    assert.equal(report.status, 0, report.out);
    assert.match(report.stdout, /condition +runs +correct +wrong +invented +not found/);
    assert.match(report.stdout, /\b(pass|stop)\b/);
    assert.match(report.stdout, /development/);
    assert.doesNotMatch(report.stdout, /synthetic|limit\.ts|webhook|limit requests/i);
    assert.ok(!report.stdout.includes(temp));
  });
});
