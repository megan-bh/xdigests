import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const { firstRunPhase } = await import('@/components/library/first-run');

const base = { total: 0, uncategorized: 0, syncActive: false, syncSettled: false, waitedLong: false };

describe('first run: what a new reader sees while their library arrives', () => {
  it('waits for the automatic first import, then offers a button if it never starts', () => {
    expect(firstRunPhase(base)).toBe('waiting');
    expect(firstRunPhase({ ...base, waitedLong: true })).toBe('idle');
  });

  it('shows the import while it runs, before anything has arrived', () => {
    expect(firstRunPhase({ ...base, syncActive: true })).toBe('importing');
  });

  it('says plainly when an import finished with nothing in it', () => {
    expect(firstRunPhase({ ...base, syncSettled: true })).toBe('nothing');
  });

  it('counts posts arriving while none are grouped yet', () => {
    expect(firstRunPhase({ ...base, total: 40, uncategorized: 40, syncActive: true })).toBe('importing');
  });

  it('shows grouping progress once some posts are in topics', () => {
    expect(firstRunPhase({ ...base, total: 40, uncategorized: 12, syncActive: true })).toBe('grouping');
    expect(firstRunPhase({ ...base, total: 40, uncategorized: 40, syncSettled: true })).toBe('grouping');
  });

  it('is done only when everything is grouped and the import is over', () => {
    expect(firstRunPhase({ ...base, total: 40, uncategorized: 0, syncActive: true })).toBe('grouping');
    expect(firstRunPhase({ ...base, total: 40, uncategorized: 0, syncSettled: true })).toBe('done');
  });
});
