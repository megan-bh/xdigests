import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportDialog } from '@/components/export/export-dialog';

/**
 * ExportDialog regressions: closing mid-export let the old export's success
 * path close a re-opened dialog (and still download), and an HTML error body
 * made `.json()` toast a raw JSON parse error.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const fileResponse = () =>
  ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Disposition': 'attachment; filename="bookmarks.json"' }),
    blob: async () => new Blob(['[]']),
  }) as unknown as Response;
const jsonError = (body: unknown, status: number) =>
  ({
    ok: false,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;
const htmlError = (status: number) =>
  ({
    ok: false,
    status,
    json: async () => { throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"); },
    text: async () => '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>',
  }) as unknown as Response;

function deferred() {
  let resolve: (r: Response) => void = () => {};
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

const createObjectURL = vi.fn(() => 'blob:export');
const revokeObjectURL = vi.fn();

const open = () => fireEvent.click(screen.getByRole('button', { name: /^Export$/ }));
const isOpen = () => screen.queryByText('Export Bookmarks') !== null;
const download = () => fireEvent.click(screen.getByRole('button', { name: /Download JSON/ }));

describe('ExportDialog lifecycle', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockReset();
    Object.values(toast).forEach((fn) => fn.mockReset());
    createObjectURL.mockClear();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('happy path: downloads, toasts, and closes the dialog', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(fileResponse());
    render(<ExportDialog />);
    open();
    await act(async () => { download(); });

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Export downloaded');
    expect(isOpen()).toBe(false);
  });

  it('closing mid-export then re-opening: the old export cannot close the new dialog', async () => {
    const pending = deferred();
    vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
    render(<ExportDialog />);

    open();
    download();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(isOpen()).toBe(false);
    open();
    expect(isOpen()).toBe(true);

    await act(async () => { pending.resolve(fileResponse()); });

    expect(isOpen()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled(); // a cancelled export doesn't download later
    expect(screen.getByRole('button', { name: /Download JSON/ })).toBeEnabled();
  });

  it('closing mid-export aborts the request', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementationOnce((_url, init) => {
      signal = (init as RequestInit | undefined)?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    render(<ExportDialog />);
    open();
    download();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(signal?.aborted).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('an HTML error body toasts readable copy, not a JSON parse error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(htmlError(502));
    render(<ExportDialog />);
    open();
    await act(async () => { download(); });

    expect(toast.error).toHaveBeenCalledWith('Export failed. Please try again.');
    expect(isOpen()).toBe(true);
    expect(screen.getByRole('button', { name: /Download JSON/ })).toBeEnabled();
  });

  it('a JSON error body still surfaces the route\'s message', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonError({ error: 'No bookmarks to export' }, 404));
    render(<ExportDialog />);
    open();
    await act(async () => { download(); });

    expect(toast.error).toHaveBeenCalledWith('No bookmarks to export');
  });
});
