'use client';

import { type ComponentPropsWithoutRef } from 'react';
import dynamic from 'next/dynamic';
import type { Components } from 'react-markdown';
import { cn } from '@/lib/utils';
import type { StudioCitation, StudioMessage } from '@/types';

interface MarkdownProps {
  content: string;
  citationIndices: number[];
  onCitation: (index: number) => void;
}

// react-markdown + remark-gfm (~60-90KB gzipped) load only once an answer
// mounts. While loading, the raw text shows — a flash on the first answer only.
const Markdown = dynamic(
  async () => {
    const [{ default: ReactMarkdown }, { default: remarkGfm }] = await Promise.all([
      import('react-markdown'),
      import('remark-gfm'),
    ]);
    function MarkdownInner({ content, citationIndices, onCitation }: MarkdownProps) {
      return (
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components(new Set(citationIndices), onCitation)}>
          {content}
        </ReactMarkdown>
      );
    }
    return MarkdownInner;
  },
  { loading: () => <div className="reading whitespace-pre-wrap" /> }
);

function CitationBadge({ num, available, onClick }: { num: string; available: boolean; onClick: () => void }) {
  const base =
    'mx-0.5 inline-flex h-[1.35em] min-w-[1.35em] items-center justify-center rounded-md px-1 align-[0.1em] text-[0.72em] font-semibold tabular-nums';
  if (!available) {
    return <span className={cn(base, 'bg-muted text-muted-foreground')}>{num}</span>;
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Open source ${num}`}
      className={cn(
        base,
        'cursor-pointer bg-brand-soft text-brand transition-colors hover:bg-brand hover:text-brand-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
      )}
    >
      {num}
    </button>
  );
}

function withCitations(text: string, available: Set<number>, onCitation: (i: number) => void) {
  return text.split(/(\[\d+\])/g).map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/);
    if (!m) return part;
    const n = Number(m[1]);
    return <CitationBadge key={i} num={m[1]} available={available.has(n)} onClick={() => onCitation(n)} />;
  });
}

function processChildren(children: React.ReactNode, available: Set<number>, onCitation: (i: number) => void): React.ReactNode {
  if (typeof children === 'string') return withCitations(children, available, onCitation);
  if (Array.isArray(children)) {
    return children.map((child, i) =>
      typeof child === 'string' ? <span key={i}>{withCitations(child, available, onCitation)}</span> : child
    );
  }
  return children;
}

function components(available: Set<number>, onCitation: (i: number) => void): Components {
  const p = (children: React.ReactNode) => processChildren(children, available, onCitation);
  return {
    p: ({ children, ...props }: ComponentPropsWithoutRef<'p'>) => (
      <p className="mb-4 last:mb-0" {...props}>{p(children)}</p>
    ),
    strong: ({ children, ...props }: ComponentPropsWithoutRef<'strong'>) => (
      <strong className="font-semibold" {...props}>{p(children)}</strong>
    ),
    em: ({ children, ...props }: ComponentPropsWithoutRef<'em'>) => <em {...props}>{p(children)}</em>,
    h1: ({ children, ...props }: ComponentPropsWithoutRef<'h1'>) => (
      <h3 className="mb-2 mt-6 text-lg font-semibold first:mt-0" {...props}>{p(children)}</h3>
    ),
    h2: ({ children, ...props }: ComponentPropsWithoutRef<'h2'>) => (
      <h3 className="mb-2 mt-6 text-base font-semibold first:mt-0" {...props}>{p(children)}</h3>
    ),
    h3: ({ children, ...props }: ComponentPropsWithoutRef<'h3'>) => (
      <h4 className="mb-1.5 mt-5 font-semibold first:mt-0" {...props}>{p(children)}</h4>
    ),
    ul: ({ children, ...props }: ComponentPropsWithoutRef<'ul'>) => (
      <ul className="mb-4 list-disc space-y-1.5 pl-5 marker:text-muted-foreground" {...props}>{children}</ul>
    ),
    ol: ({ children, ...props }: ComponentPropsWithoutRef<'ol'>) => (
      <ol className="mb-4 list-decimal space-y-1.5 pl-5 marker:text-muted-foreground" {...props}>{children}</ol>
    ),
    li: ({ children, ...props }: ComponentPropsWithoutRef<'li'>) => <li {...props}>{p(children)}</li>,
    table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
      <div className="mb-4 overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm" {...props}>{children}</table>
      </div>
    ),
    th: ({ children, ...props }: ComponentPropsWithoutRef<'th'>) => (
      <th className="border-b border-border px-3 py-2 text-left font-semibold" {...props}>{children}</th>
    ),
    td: ({ children, ...props }: ComponentPropsWithoutRef<'td'>) => (
      <td className="border-b border-border/60 px-3 py-2" {...props}>{p(children)}</td>
    ),
    code: ({ children, className, ...props }: ComponentPropsWithoutRef<'code'>) =>
      className?.includes('language-') ? (
        <code className="mb-4 block overflow-x-auto rounded-lg bg-muted px-4 py-3 text-[13px]" {...props}>{children}</code>
      ) : (
        <code className="rounded bg-muted px-1.5 py-0.5 text-[0.85em]" {...props}>{children}</code>
      ),
    blockquote: ({ children, ...props }: ComponentPropsWithoutRef<'blockquote'>) => (
      <blockquote className="mb-4 border-l-2 border-brand/50 pl-4 text-muted-foreground" {...props}>{children}</blockquote>
    ),
    hr: (props: ComponentPropsWithoutRef<'hr'>) => <hr className="my-5 border-border" {...props} />,
    a: ({ children, href, ...props }: ComponentPropsWithoutRef<'a'>) => (
      <a href={href} className="text-brand underline underline-offset-2" target="_blank" rel="noopener noreferrer" {...props}>
        {children}
      </a>
    ),
  };
}

/**
 * One answer: prose with numbered citations, then the sources it used. Every
 * citation — inline number or source row — opens the cited post.
 */
export function Answer({
  message,
  onOpenSource,
  onGoDeeper,
  busy,
}: {
  message: StudioMessage;
  onOpenSource: (citation: StudioCitation) => void;
  onGoDeeper?: () => void;
  busy?: boolean;
}) {
  const citations = message.citations ?? [];
  const byIndex = new Map(citations.map((c) => [c.index, c]));
  const open = (n: number) => {
    const c = byIndex.get(n);
    if (c) onOpenSource(c);
  };
  const coverage = message.coverage;
  const remaining = coverage ? coverage.totalFound - coverage.analyzedCount : 0;

  return (
    <div className="reading">
      <Markdown content={message.content} citationIndices={citations.map((c) => c.index)} onCitation={open} />

      {citations.length > 0 && (
        <section className="mt-6" aria-label="Sources">
          <h3 className="text-[13px] font-medium text-muted-foreground">
            {citations.length} {citations.length === 1 ? 'source' : 'sources'}
          </h3>
          <ul className="mt-2 divide-y divide-border/70 border-y border-border/70">
            {citations.map((c) => (
              <li key={c.index}>
                <button
                  type="button"
                  onClick={() => onOpenSource(c)}
                  className="flex min-h-12 w-full items-start gap-3 py-3 text-left text-sm transition-colors hover:bg-accent/50"
                >
                  <span className="mt-0.5 flex h-5 min-w-5 items-center justify-center rounded-md bg-brand-soft px-1 text-[11px] font-semibold tabular-nums text-brand">
                    {c.index}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{c.author}</span>
                    <span className="mt-0.5 line-clamp-1 text-muted-foreground">{c.content}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {onGoDeeper && remaining > 0 && (
        <button
          type="button"
          onClick={onGoDeeper}
          disabled={busy}
          className="mt-3 h-11 text-sm font-medium text-brand disabled:opacity-50"
        >
          Look through {remaining} more matching {remaining === 1 ? 'post' : 'posts'}
        </button>
      )}
    </div>
  );
}
