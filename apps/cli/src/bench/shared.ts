// What the benchmarks of `cortex bench` have in common: where they keep their files, the
// question file, and how they say things.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { configDir } from '@cortex/shared/local-config';

export const evalsDir = () => path.join(configDir(), 'evals');
export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
export const money = (usd: number) => (usd === 0 ? '$0' : `$${usd.toFixed(usd < 0.0001 ? 6 : 4)}`);

export function table(rows: (string | number)[][]) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  return rows.map((row) => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** The commit of this code. Null when git does not answer: unknown is not clean. */
export function gitState(): { sha: string | null; dirty: boolean | null } {
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', ['-C', __dirname, ...args], { encoding: 'utf8', timeout: 10_000 }).trim();
    } catch (err) {
      process.stderr.write(`git did not answer: ${(err as Error).message.split('\n')[0]}\n`);
      return null;
    }
  };
  const status = git('status', '--porcelain');
  return { sha: git('rev-parse', 'HEAD'), dirty: status === null ? null : status !== '' };
}

export function readQuestions(): string {
  const file = path.join(evalsDir(), 'reuse.json');
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throw new Error(`No question file at ${file}. docs/local-use.md says how to write it`);
  }
}

/** Written whole or not at all: a reader never sees half a file. */
export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** The lines of a JSON-lines file; none when it does not exist. A line cut short is skipped. */
export function readJsonLines<T>(file: string): T[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return text.split('\n').flatMap((line) => {
    if (!line) return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      process.stderr.write(`Skipped an unreadable line of ${path.basename(file)}\n`);
      return [];
    }
  });
}

export function appendJsonLine(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // On a line of its own, also after one that was cut short.
  fs.appendFileSync(file, `\n${JSON.stringify(value)}\n`);
}
