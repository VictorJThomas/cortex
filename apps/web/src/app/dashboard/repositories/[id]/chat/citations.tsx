'use client';
// Not used by any page. The old export name over the merged citations in components/workspace.
import { useCallback } from 'react';
import { useParams } from 'next/navigation';
import { AnswerMarkdown } from '@/components/workspace/answer-markdown';
import { githubUrl } from '@/components/workspace/model';
import { matchCitations } from '@/lib/evidence';
import { useRepoMeta } from '@/lib/use-repo-meta';

/** For a view without a source pane: a citation opens its lines on GitHub. */
export function useOpenOnGithub() {
  const { id } = useParams<{ id: string }>();
  const repo = useRepoMeta(id);
  // A source that is not on GitHub has no full name, so there is nothing to link to.
  const fullName = repo?.githubFullName;
  const open = useCallback((path: string, start: number, end: number) => {
    if (fullName) window.open(githubUrl(fullName, repo.defaultBranch, path, start, end), '_blank', 'noopener,noreferrer');
  }, [fullName, repo]);
  return { linkable: !!fullName, open };
}

export function AnswerWithCitations({ text }: { text: string }) {
  const { linkable, open } = useOpenOnGithub();
  return (
    <AnswerMarkdown
      text={text}
      // Without a repository to link to, citations stay plain text.
      citations={linkable ? matchCitations(text, []) : []}
      selectedId={null}
      evidenceKnown={false}
      onSelect={(c) => open(c.path, c.startLine, c.endLine)}
    />
  );
}
