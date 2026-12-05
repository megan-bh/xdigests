import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const COMPONENT = process.env.SHORTCUTS_UNDER_TEST ?? '@/components/keyboard-shortcuts';
const { KeyboardShortcuts } = await import(/* @vite-ignore */ COMPONENT);

const press = (key: string) => fireEvent.keyDown(window, { key });

describe('keyboard chords', () => {
  beforeEach(() => { push.mockReset(); vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());

  it('"g s" goes to Settings — the chord outranks the single-key search shortcut', () => {
    render(<KeyboardShortcuts />);
    press('g');
    press('s');
    expect(push).toHaveBeenCalledWith('/settings');
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('"g b" goes to the Library', () => {
    render(<KeyboardShortcuts />);
    press('g');
    press('b');
    expect(push).toHaveBeenCalledWith('/bookmarks');
  });

  it('"g r" goes to Read and "g a" to Ask', () => {
    render(<KeyboardShortcuts />);
    press('g');
    press('r');
    press('g');
    press('a');
    expect(push).toHaveBeenNthCalledWith(1, '/read');
    expect(push).toHaveBeenNthCalledWith(2, '/ask');
  });

  it('"/" focuses the Library search box when it is on screen', () => {
    const input = document.createElement('input');
    input.setAttribute('data-library-search', '');
    document.body.appendChild(input);
    render(<KeyboardShortcuts />);
    press('/');
    expect(document.activeElement).toBe(input);
    expect(push).not.toHaveBeenCalled();
    input.remove();
  });

  it('"/" goes to the Library when there is no search box', () => {
    render(<KeyboardShortcuts />);
    press('/');
    expect(push).toHaveBeenCalledWith('/bookmarks');
  });

  it('a stale chord timer cannot cancel a newer chord', () => {
    render(<KeyboardShortcuts />);
    press('g');
    act(() => { vi.advanceTimersByTime(700); });
    press('g'); // new chord at 700ms
    act(() => { vi.advanceTimersByTime(500); }); // first chord's timer (1000ms) has fired
    press('b');
    expect(push).toHaveBeenCalledWith('/bookmarks');
  });

  it('a chord expires after a second', () => {
    render(<KeyboardShortcuts />);
    press('g');
    act(() => { vi.advanceTimersByTime(1100); });
    press('b');
    expect(push).not.toHaveBeenCalled();
  });
});
