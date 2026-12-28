// Reads the recorded answers while the site is built. Server only.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRecording, type Recording } from '@cortex/shared/demo-recording';
import { LICENSES } from './demo';

/** In file name order: the first one is the home page. Throws on anything that does not fit. */
export function recordingsFrom(dir: string, { synthetic }: { synthetic: boolean }): Recording[] {
  let names: string[];
  try {
    names = readdirSync(/* turbopackIgnore: true */ dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const slugs = new Set<string>();
  return names
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((name) => {
      const recording = parseRecording(JSON.parse(readFileSync(/* turbopackIgnore: true */ join(dir, name), 'utf-8')));
      if (recording.synthetic && !synthetic) throw new Error(`${name} is synthetic: invented data is never shown as recorded`);
      if (!LICENSES[recording.repository.fullName]) throw new Error(`${name}: no license notice for ${recording.repository.fullName}`);
      if (slugs.has(recording.slug)) throw new Error(`${name}: the slug "${recording.slug}" is used twice`);
      slugs.add(recording.slug);
      return recording;
    });
}

/**
 * The committed recordings. `CORTEX_DEMO_DIR` names another folder for local checks,
 * where invented ones are allowed and marked on the page; a Vercel build refuses it.
 */
export function loadRecordings(env: Record<string, string | undefined> = process.env): Recording[] {
  const other = env.CORTEX_DEMO_DIR;
  if (other && env.VERCEL) throw new Error('CORTEX_DEMO_DIR is for local checks and cannot be set on a Vercel build');
  return recordingsFrom(other || join(process.cwd(), 'src', 'demo'), { synthetic: Boolean(other) });
}
