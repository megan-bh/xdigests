import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ExtensionConnectPage from '@/app/extension/connect/page';

const { waitForExtension, storeExtensionKey } = vi.hoisted(() => ({
  waitForExtension: vi.fn(),
  storeExtensionKey: vi.fn(),
}));

vi.mock('@/lib/extension-bridge', () => ({
  CHROME_STORE_URL: 'https://chromewebstore.google.com/detail/test-extension',
  waitForExtension,
  storeExtensionKey,
}));

describe('Extension setup', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/extension/connect');
    document.documentElement.removeAttribute('data-xba-extension');
  });

  it('shows the Chrome install action without creating a key when the extension is absent', async () => {
    waitForExtension.mockResolvedValue(false);
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 200 }));

    render(<ExtensionConnectPage />);

    expect(await screen.findByRole('heading', { name: 'Install xDigests for Chrome' })).toBeVisible();
    expect(screen.getByRole('link', { name: /add to chrome/i })).toHaveAttribute(
      'href',
      'https://chromewebstore.google.com/detail/test-extension'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalledWith('/api/extension/keys', expect.anything());
  });

  it('reports connected only after Chrome acknowledges key storage', async () => {
    waitForExtension.mockResolvedValue(true);
    storeExtensionKey.mockResolvedValue(true);
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ key: 'ext_valid_key' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    render(<ExtensionConnectPage />);

    expect(await screen.findByRole('heading', { name: 'Extension connected' })).toBeVisible();
    expect(storeExtensionKey).toHaveBeenCalledWith('ext_valid_key');
    expect(screen.getByRole('link', { name: 'Import bookmarks' })).toHaveAttribute(
      'href',
      '/bookmarks?auto_sync=true'
    );
  });

  it('lets a Free user connect but says importing needs Pro, instead of offering an import', async () => {
    waitForExtension.mockResolvedValue(true);
    storeExtensionKey.mockResolvedValue(true);
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({ tier: 'free', is_pro: false }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ key: 'ext_valid_key' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    render(<ExtensionConnectPage />);

    expect(await screen.findByRole('heading', { name: 'Extension connected' })).toBeVisible();
    expect(screen.getByText(/Importing with the extension is part of/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'See Pro' })).toHaveAttribute('href', '/pricing');
    expect(screen.queryByRole('link', { name: 'Import bookmarks' })).not.toBeInTheDocument();
  });

  it('writes the backwards-compatible hash for an extension-initiated handoff', async () => {
    window.history.replaceState({}, '', '/extension/connect?source=extension');
    waitForExtension.mockResolvedValue(false);
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ key: 'ext_fallback_key' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    render(<ExtensionConnectPage />);

    expect(await screen.findByRole('heading', { name: 'Finishing in the extension' })).toBeVisible();
    await waitFor(() => expect(window.location.hash).toBe('#key=ext_fallback_key'));
    expect(storeExtensionKey).not.toHaveBeenCalled();
  });
});
