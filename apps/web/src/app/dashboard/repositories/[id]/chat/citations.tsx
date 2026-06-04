'use client';
import React from 'react';
import { useParams } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { visit, SKIP } from 'unist-util-visit';
import { useRepoMeta } from '@/lib/use-repo-meta';

type MdNode = { type: string; value?: string; children?: MdNode[] };

const CITATION_RE = /([\w./-]+\.[a-zA-Z]{1,5}):(\d+)(?:[-–](\d+))?/g;

function buildGithubUrl(fullName: string, branch: string, filePath: string, start: string, end?: string): string {
  const base = `https://github.com/${fullName}/blob/${branch}/${filePath}`;
  return end ? `${base}#L${start}-L${end}` : `${base}#L${start}`;
}

// remark plugin: split text nodes on `path/file.ext:line[-line]` and turn each
// match into a link to GitHub. Runs inside paragraphs, list items, tables, etc.
// Skips text already inside a link (and code, which isn't a text node).
function remarkCitations(repo: { githubFullName: string; defaultBranch: string }) {
  return (tree: MdNode) => {
    visit(tree as never, 'text', (node: MdNode, index, parent: MdNode | undefined) => {
      if (index == null || !parent || parent.type === 'link') return;
      const value = node.value ?? '';
      CITATION_RE.lastIndex = 0;
      if (!CITATION_RE.test(value)) return;

      const children: MdNode[] = [];
      let last = 0;
      CITATION_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = CITATION_RE.exec(value)) !== null) {
        const [full, filePath, startLine, endLine] = m;
        if (m.index > last) children.push({ type: 'text', value: value.slice(last, m.index) });
        children.push({
          type: 'link',
          url: buildGithubUrl(repo.githubFullName, repo.defaultBranch, filePath, startLine, endLine),
          data: { hProperties: { className: 'citation' } },
          children: [{ type: 'text', value: full }],
        } as MdNode);
        last = m.index + full.length;
      }
      if (last < value.length) children.push({ type: 'text', value: value.slice(last) });

      parent.children!.splice(index, 1, ...children);
      return [SKIP, index + children.length];
    });
  };
}

export function AnswerWithCitations({ text }: { text: string }) {
  const { id } = useParams<{ id: string }>();
  const repo = useRepoMeta(id);

  // Tuple form [attacher, options] — unified calls remarkCitations(repo) itself.
  const plugins = (repo ? [remarkGfm, [remarkCitations, repo]] : [remarkGfm]) as never;

  return (
    <div className="cortex-md leading-relaxed">
      <ReactMarkdown
        remarkPlugins={plugins}
        components={{
          a: ({ className, children, ...props }) => {
            const isCitation = className === 'citation';
            return (
              <a
                {...props}
                target="_blank"
                rel="noopener noreferrer"
                className={
                  isCitation
                    ? 'text-blue-600 hover:underline font-mono text-[0.9em] bg-blue-50 px-1 rounded'
                    : 'text-blue-600 hover:underline'
                }
              >
                {children}
              </a>
            );
          },
          code: ({ className, children }) => {
            // Inline code has no language class; block code is wrapped in <pre>.
            const isBlock = /language-/.test(className ?? '');
            if (isBlock) {
              return <code className={`${className ?? ''} block`}>{children}</code>;
            }
            return <code className="rounded bg-gray-100 px-1 py-0.5 text-[0.85em] font-mono">{children}</code>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
