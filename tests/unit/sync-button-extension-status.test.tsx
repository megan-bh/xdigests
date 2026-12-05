import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncButton } from '@/components/sync/sync-button';

const mocks = vi.hoisted(() => ({
  getExtensionStatus: vi.fn(),
  isExtensionPresent: vi.fn(),
  requestExtensionSync: vi.fn(),
  toastInfo: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: mocks.toastInfo,
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/extension-bridge', () => ({
  getExtensionStatus: mocks.getExtensionStatus,
  // The probe reads through readExtensionStatus (which keeps "errored" apart
  // from "silent"); route it through the same mock so call counts stay honest.
  readExtensionStatus: async (timeoutMs?: number) => {
    const status = await mocks.getExtensionStatus(timeoutMs);
    return status ? { kind: 'ok', status } : { kind: 'no_reply' };
  },
  isExtensionPresent: mocks.isExtensionPresent,
  requestExtensionSync: mocks.requestExtensionSync,
}));

const idleStatus = {
  pending: 0,
  connected: true,
  syncing: false,
  totalSynced: 12,
  lastSyncAt: null,
  paused: null,
};

const activeStatus = {
  ...idleStatus,
  pending: 4,
  syncing: true,
};

function renderProSyncButton() {
  return render(
    <SyncButton initial={{ lastSyncAt: null, libraryLimit: 10_000, isPremium: true }} />
  );
}

describe('Pro extension sync status', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/bookmarks');
    mocks.isExtensionPresent.mockReturnValue(true);
    mocks.getExtensionStatus.mockReset();
    mocks.toastInfo.mockReset();
  });

  it('announces an extension-started sync found on page load', async () => {
    mocks.getExtensionStatus.mockResolvedValue(activeStatus);

    renderProSyncButton();

    await waitFor(() => {
      expect(mocks.toastInfo).toHaveBeenCalledWith(
        'Bookmark sync in progress in extension',
        {
          id: 'extension-sync-in-progress',
          description: 'You can keep using xDigests while the extension finishes.',
          duration: 8000,
        }
      );
    });
    expect(await screen.findByTitle('Sync bookmarks (via extension)')).toBeVisible();

    fireEvent.focus(window);
    await waitFor(() => expect(mocks.getExtensionStatus).toHaveBeenCalledTimes(2));
    expect(mocks.toastInfo).toHaveBeenCalledTimes(1);
  });

  it('announces a sync when the user returns from the extension', async () => {
    mocks.getExtensionStatus.mockResolvedValueOnce(idleStatus);

    renderProSyncButton();

    expect(await screen.findByTitle('Sync bookmarks (via extension)')).toBeVisible();
    expect(mocks.toastInfo).not.toHaveBeenCalled();

    mocks.getExtensionStatus.mockResolvedValue(activeStatus);
    fireEvent.focus(window);

    await waitFor(() => {
      expect(mocks.toastInfo).toHaveBeenCalledWith(
        'Bookmark sync in progress in extension',
        expect.objectContaining({ id: 'extension-sync-in-progress' })
      );
    });
  });
});
