'use client';

import Image from 'next/image';
import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import type { TopicFace } from '@/lib/library-data';
import { isOptimizable } from './post-body';

const hide = (e: React.SyntheticEvent<HTMLImageElement>) => {
  (e.currentTarget as HTMLImageElement).style.visibility = 'hidden';
};

function Face({ face }: { face: TopicFace }) {
  return (
    <span className="relative flex size-7 items-center justify-center overflow-hidden rounded-full bg-muted text-[11px] font-semibold text-muted-foreground ring-2 ring-card">
      {(face.username[0] ?? '?').toUpperCase()}
      {face.avatar && (
        <Image
          src={face.avatar}
          alt=""
          fill
          sizes="28px"
          className="object-cover"
          unoptimized={!isOptimizable(face.avatar)}
          onError={hide}
        />
      )}
    </span>
  );
}

/**
 * One topic on the Library home: its name, how much is in it, a line about
 * what's inside, and the people most recently saved there.
 */
export function TopicCard({
  id,
  name,
  count,
  hint,
  faces,
}: {
  id: string;
  name: string;
  count: number;
  hint?: string;
  faces: TopicFace[];
}) {
  return (
    <Link
      href={`/bookmarks/${id}`}
      className="group flex h-full flex-col rounded-2xl border border-border/80 bg-card p-4 transition-[border-color,box-shadow,transform] duration-200 hover:border-foreground/20 hover:shadow-[0_10px_30px_-18px_oklch(0.35_0.06_280/0.45)] active:scale-[0.99] sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-[17px] font-semibold leading-snug tracking-tight text-balance">{name}</h3>
        <ArrowUpRight className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground/50 transition-[color,transform] duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-foreground" />
      </div>

      {hint && <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-muted-foreground">{hint}</p>}

      <div className="mt-auto flex items-center justify-between gap-3 pt-4">
        <span className="flex -space-x-1.5" aria-hidden>
          {faces.map((f) => (
            <Face key={f.username} face={f} />
          ))}
        </span>
        <span className="text-sm tabular-nums text-muted-foreground">
          {count.toLocaleString()} {count === 1 ? 'bookmark' : 'bookmarks'}
        </span>
      </div>
    </Link>
  );
}
