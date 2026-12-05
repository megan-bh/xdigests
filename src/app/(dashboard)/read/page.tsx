import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getTodayQueue, type TodayQueue } from '@/lib/read-queue-server';
import { ReadQueue } from '@/components/read/read-queue';

export const metadata = { title: 'Read · xDigests' };

/**
 * Read — "5 for today": a small daily queue of saved-but-never-opened posts,
 * stable for the day. See src/lib/read-queue.ts for how the five are chosen.
 */
export default async function ReadPage() {
  let queue: TodayQueue | null;
  try {
    queue = await getTodayQueue();
  } catch (err) {
    console.error('[read] queue failed:', err);
    return (
      <Frame>
        <h1 className="text-[28px] font-semibold tracking-tight">Today</h1>
        <div className="py-12" role="alert">
          <p className="font-medium">Today’s reading didn’t load.</p>
          <p className="mt-1 text-sm text-muted-foreground">Nothing is lost. Reload the page to try again.</p>
        </div>
      </Frame>
    );
  }
  if (!queue) redirect('/login');

  if (queue.libraryTotal === 0) {
    return (
      <Frame>
        <h1 className="text-[28px] font-semibold tracking-tight">Today</h1>
        <div className="py-12">
          <p className="text-lg font-medium">Nothing to read yet</p>
          <p className="mt-1 max-w-sm text-[15px] leading-relaxed text-muted-foreground">
            Once your bookmarks are in, this is where a few of them come back to you each day.
          </p>
          <Link
            href="/bookmarks?auto_sync=true"
            className="mt-6 inline-flex h-12 items-center rounded-full bg-foreground px-6 text-[15px] font-medium text-background"
          >
            Import my bookmarks
          </Link>
        </div>
      </Frame>
    );
  }

  return (
    <Frame>
      <ReadQueue
        key={queue.day}
        initialItems={queue.items}
        initialMore={queue.moreAvailable}
        initialDayFull={queue.dayFull}
      />
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto max-w-[40rem] px-4 pt-8 md:px-6 md:pt-12">{children}</div>;
}
