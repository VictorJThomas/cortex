'use client';
import React from 'react';
import { useParams } from 'next/navigation';
import { useRepoMeta } from '@/lib/use-repo-meta';

const CITATION_RE = /([\w./-]+\.[a-zA-Z]{1,5}):(\d+)(?:[-–](\d+))?/g;

export function AnswerWithCitations({ text }: { text: string }) {
  const { id } = useParams<{ id: string }>();
  const repo = useRepoMeta(id);

  if (!repo) return <div className="whitespace-pre-wrap leading-relaxed">{text}</div>;

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  CITATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CITATION_RE.exec(text)) !== null) {
    const [full, filePath, startLine, endLine] = match;
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index));
    const url = buildGithubUrl(repo.githubFullName, repo.defaultBranch, filePath, startLine, endLine);
    parts.push(
      <a
        key={key++}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-600 hover:underline font-mono text-[0.9em] bg-blue-50 px-1 rounded"
      >
        {full}
      </a>,
    );
    lastIndex = match.index + full.length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));

  return <div className="whitespace-pre-wrap leading-relaxed">{parts}</div>;
}

function buildGithubUrl(fullName: string, branch: string, filePath: string, start: string, end?: string): string {
  const base = `https://github.com/${fullName}/blob/${branch}/${filePath}`;
  return end ? `${base}#L${start}-L${end}` : `${base}#L${start}`;
}
