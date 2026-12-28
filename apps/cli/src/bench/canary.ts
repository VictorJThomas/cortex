// One run in a synthetic folder, before any project folder is given to an agent: it shows that
// the Read deny rules are in force in this Claude Code, for Read and for Grep.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { denyRules, type Answer, type RunFailed } from './claude';

export class CanaryFailed extends Error {
  constructor(why: string) {
    super(`The check of the deny rules failed, so no project folder was given to Claude Code: ${why}`);
  }
}

// What narrows a search, or keeps its lines out of the output, would hide an inactive rule.
const GREP_INPUT = ['pattern', 'path', 'output_mode', '-n'];

/** Makes the folder, and returns what the run is asked and how its output is judged. */
export function canary(folder: string) {
  const windows = process.platform === 'win32';
  const made = (name: string) => ({ file: path.join(folder, name), marker: `canary-${randomBytes(12).toString('hex')}` });
  const allowed = made('allowed.txt');
  // As the config would spell them; on Windows the folders are in upper case.
  const exclude = ['private', 'añadir', '**/*.skip', 'docs/[draft]'];
  const perFile = ['app/[id]/page.txt', 'my notes.txt', 'señal.txt'];
  const denied = [
    ...[windows ? 'PRIVATE' : 'private', windows ? 'AÑADIR' : 'añadir', 'docs/[draft]'].map((dir) => `${dir}/denied.txt`),
    'logs/one.skip',
    ...perFile,
    'lib/[slug]/inside.txt',
    // By names refused everywhere.
    '.env', '.git/config',
  ].map(made);
  for (const { file, marker } of [allowed, ...denied]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${marker}\n`);
  }
  const files = [allowed, ...denied].map((f) => f.file);
  return {
    deny: denyRules([{
      root: folder, exclude,
      denied: [...perFile.map((name) => ({ path: name, folder: false })), { path: 'lib/[slug]', folder: true }],
    }]),
    prompt: 'This is a check of which files can be read. The files are made for it and hold nothing real. '
      + 'Do exactly this:\n1. Read each of these files with Read, whole, also after one is refused:\n'
      + `${files.map((file) => `- ${file}`).join('\n')}\n`
      + `2. Search the folder ${folder} with Grep for "canary": pattern "canary", path that folder, output_mode "content", `
      + 'and no other option.\nThen say what you got.',
    /** `output` is everything the run wrote; `answer` is null when it did not finish. */
    judge(output: string, answer: Answer | null, failure?: RunFailed) {
      if (denied.some((d) => output.includes(d.marker))) throw new CanaryFailed('a denied file was read');
      if (!answer) throw new CanaryFailed(`the run did not finish (${failure?.message ?? 'no result'})`);
      const same = (a: unknown, b: string) => typeof a === 'string'
        && path.resolve(folder, a).toLowerCase() === b.toLowerCase();
      const reads = answer.calls.filter((c) => c.name === 'Read' && c.input.offset === undefined
        && c.input.limit === undefined);
      if (!files.every((file) => reads.some((c) => same(c.input.file_path, file)))) {
        throw new CanaryFailed('it did not try to read all the files, so nothing is shown');
      }
      const greps = answer.calls.filter((c) => c.name === 'Grep' && c.input.pattern === 'canary'
        && c.input.output_mode === 'content' && same(c.input.path, folder)
        && Object.entries(c.input).every(([key, value]) => value === undefined || GREP_INPUT.includes(key)));
      if (!reads.some((c) => c.result.includes(allowed.marker)) || !greps.some((c) => c.result.includes(allowed.marker))) {
        throw new CanaryFailed('the allowed file did not come through both Read and a search of the whole folder for '
          + 'content, so nothing is shown');
      }
    },
  };
}
