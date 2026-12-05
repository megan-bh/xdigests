import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionKeysCard } from '@/components/settings/extension-keys-card';

const { toast } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('sonner', () => ({ toast }));

const KEY = {
  id: 'key-1',
  key_prefix: 'ext_abcd',
  name: 'Chrome Extension (auto)',
  last_used_at: null,
  created_at: '2026-11-01T00:00:00Z',
};

/** The icon-only trash button on the key's row. */
function revokeButton() {
  return screen.getByRole('button', { name: /revoke key ext_abcd/i });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('ExtensionKeysCard', () => {
  beforeEach(() => {
    toast.success.mockReset();
    toast.error.mockReset();
    // Unconsumed mockResolvedValueOnce answers would leak into the next case.
    vi.mocked(fetch).mockReset();
  });

  it('reports a refused revoke as a failure and keeps the key listed', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ keys: [KEY] }))
      .mockResolvedValueOnce(json({ error: 'Failed to revoke key' }, 500));

    render(<ExtensionKeysCard />);
    expect(await screen.findByText('ext_abcd...')).toBeVisible();

    fireEvent.click(revokeButton());

    // The key still works, so "revoked" would be a lie.
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to revoke key'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText('ext_abcd...')).toBeVisible();
    // No refetch: the failed call was the last one made.
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('confirms a revoke the server accepted', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ keys: [KEY] }))
      .mockResolvedValueOnce(json({ success: true }))
      .mockResolvedValueOnce(json({ keys: [] }));

    render(<ExtensionKeysCard />);
    expect(await screen.findByText('ext_abcd...')).toBeVisible();

    fireEvent.click(revokeButton());

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Key revoked'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('describes the real connect flow, not a paste step the extension has no field for', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ keys: [] }));

    render(<ExtensionKeysCard />);

    expect(await screen.findByText(/choose Connect with X/i)).toBeVisible();
    expect(screen.queryByText(/paste it into the Chrome extension/i)).toBeNull();
  });
});
