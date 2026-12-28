// What a recording gives the answer workspace. Pure and safe in the browser: the pages
// pass a recording as a prop, so citations, map and source work without a request.
import type { Recording } from '@cortex/shared/demo-recording';
import { savedInterruption, type SourceFile, type SourceLoader } from '../components/workspace/model';
import type { ChatMessage } from './use-cortex-chat';
import { evidenceFromToolCalls, toolCallsFromTrace, type Evidence } from './evidence';

/** The public address of the site, for the canonical link. */
export const SITE_URL = 'https://cortex-kappa-orcin.vercel.app';

/**
 * The notice each repository's license asks to travel with copies of its code. A
 * recording of a repository that is not here cannot be shown.
 * Text of https://github.com/honojs/hono/blob/main/LICENSE, read 2026-12-23.
 */
export const LICENSES: Record<string, { project: string; name: string; copyright: string; terms: string[] }> = {
  'honojs/hono': {
    project: 'Hono',
    name: 'MIT License',
    copyright: 'Copyright (c) 2021 - present, Yusuke Wada and Hono contributors',
    terms: [
      'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:',
      'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.',
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
    ],
  },
};

export function recordingView(recording: Recording) {
  const toolCalls = toolCallsFromTrace(recording.steps);
  const answer: ChatMessage = {
    id: 'answer', role: 'assistant', content: recording.answer, toolCalls,
    interrupted: savedInterruption('complete', recording.steps),
  };
  const messages: ChatMessage[] = [{ id: 'question', role: 'user', content: recording.question }, answer];
  const evidence: Record<string, Evidence[]> = { answer: evidenceFromToolCalls(toolCalls ?? []) };
  return { messages, evidence };
}

const plural = (n: number) => `${n} ${n === 1 ? 'file was' : 'files were'}`;

/** Serves source from the recording only. */
export function recordingLoader(recording: Recording): SourceLoader {
  const { fullName, commitSha } = recording.repository;
  const license = LICENSES[fullName];
  const notice = license && ` ${license.name}, ${license.copyright}.`;

  return async (path) => {
    const file = recording.files.find((f) => f.path === path);
    const lines: SourceFile['lines'] = [];
    const gaps: SourceFile['gaps'] = [];
    let next = 1;
    for (const excerpt of file?.excerpts ?? []) {
      if (excerpt.start > next) gaps.push({ start: next, end: excerpt.start - 1 });
      excerpt.lines.forEach((text, i) => lines.push({ n: excerpt.start + i, text }));
      next = excerpt.start + excerpt.lines.length;
    }
    const totalLines = file?.totalLines ?? 0;
    if (next <= totalLines) gaps.push({ start: next, end: totalLines });

    const slash = path.lastIndexOf('/');
    const folder = recording.folders.find((f) => f.path === path.slice(0, Math.max(slash, 0)));
    const note = file
      ? `Excerpts saved with the recording.${folder ? ` ${plural(folder.files)} indexed in ${folder.path ? `${folder.path}/` : 'the repository root'}.` : ''}${notice ?? ''}`
      : 'The recording holds no lines of this file.';

    return { path, lines, gaps, totalLines, start: 1, end: totalLines, truncated: false, exact: true, commitSha, recording: { note } };
  };
}
