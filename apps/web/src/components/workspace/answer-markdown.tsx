'use client';
import { createContext, useContext, useId } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/components/ui/lib/cn';
import { evidenceId, type Citation } from '@/lib/evidence';
import { remarkCitations } from './citation-markdown';

type CitationContextValue = {
  /** By the id of the cited range. */
  citations: Map<string, Citation>;
  selectedId: string | null;
  /** False when the answer's evidence was lost. */
  evidenceKnown: boolean;
  onSelect: (citation: Citation, elementId: string) => void;
};

const CitationContext = createContext<CitationContextValue | null>(null);

function CitationButton({ cite, children }: { cite: string; children: React.ReactNode }) {
  const context = useContext(CitationContext);
  const id = useId();
  const citation = context?.citations.get(cite);
  // Normal wrapping: the wrapper that keeps a "(" with it must not hold a long path to one line.
  if (!context || !citation) return <span className="whitespace-normal">{children}</span>;
  const unmatched = context.evidenceKnown && !citation.matched;
  const selected = context.selectedId !== null
    && (citation.matched ? citation.evidenceIds.includes(context.selectedId) : context.selectedId === cite);
  return (
    <button
      type="button"
      id={id}
      aria-pressed={selected}
      title={unmatched ? 'No search or read returned these lines' : undefined}
      onClick={() => context.onSelect(citation, id)}
      className={cn(
        'focus-ring hit-area transition-state inline max-w-full cursor-pointer rounded-mark border px-0.5 text-left align-baseline font-mono text-label break-all text-accent hover:border-accent-interactive',
        selected ? 'border-accent-interactive bg-accent-subtle' : 'border-subtle bg-canvas',
        unmatched && 'border-dashed',
      )}
    >
      {children}
      {unmatched && <span className="sr-only"> (no search or read returned these lines)</span>}
    </button>
  );
}

// Module constants: a new component type per render would remount every citation and drop focus.
const COMPONENTS: Components = {
  a: ({ node, children, ...props }) => {
    const cite = node?.properties?.dataCite;
    if (typeof cite === 'string') return <CitationButton cite={cite}>{children}</CitationButton>;
    return (
      <a {...props} target="_blank" rel="noopener noreferrer" className="focus-ring rounded-mark text-accent underline">
        {children}
      </a>
    );
  },
  code: ({ className, children }) =>
    // Inline code has no language class; block code is wrapped in <pre>.
    /language-/.test(className ?? '')
      ? <code className={cn(className, 'block')}>{children}</code>
      : <code className="rounded-mark bg-hover px-1 py-0.5 font-mono text-body">{children}</code>,
};

const PLUGINS = [remarkGfm, remarkCitations] as never;

export function AnswerMarkdown({ text, citations, selectedId, evidenceKnown, onSelect }: {
  text: string;
  citations: Citation[];
  selectedId: string | null;
  evidenceKnown: boolean;
  onSelect: CitationContextValue['onSelect'];
}) {
  const byRange = new Map(citations.map((c) => [evidenceId(c.path, c.startLine, c.endLine), c]));
  return (
    <CitationContext value={{ citations: byRange, selectedId, evidenceKnown, onSelect }}>
      <div className="cortex-md text-reading break-words text-primary">
        <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>{text}</ReactMarkdown>
      </div>
    </CitationContext>
  );
}
