import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DELETE /api/bookmarks empties the library and resets the profile so the
 * next sync re-imports from the top. Today's Read queue (profiles.read_queue) must go with it:
 * its ids point at the deleted rows, so a same-day re-import would otherwise
 * open Read on "You've read everything you saved".
 */

const profileUpdate = vi.hoisted(() => vi.fn());

const userChain = {
  delete: vi.fn(() => userChain),
  eq: vi.fn(async () => ({ error: null })),
};
const userClient = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn(() => userChain),
};
const adminClient = {
  from: vi.fn(() => ({
    update: (values: unknown) => {
      profileUpdate(values);
      return { eq: async () => ({ error: null }) };
    },
  })),
};

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => userClient),
  createAdminClient: vi.fn(() => adminClient),
}));

const { DELETE } = await import('@/app/api/bookmarks/route');

beforeEach(() => {
  profileUpdate.mockReset();
});

describe('DELETE /api/bookmarks', () => {
  it("clears today's Read queue along with the import state", async () => {
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(adminClient.from).toHaveBeenCalledWith('profiles');
    expect(profileUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ read_queue: null, bookmarks_count: 0, backfill_complete: false })
    );
  });

  it('keeps last_sync_at, so a Free re-import still waits out the cooldown', async () => {
    // Clearing it made every wipe look like a brand-new account's first
    // import, which skips the cooldown: wipe → import was a loop of billed X
    // reads. The next sync is a `restart` instead (see sync-logic.test.ts,
    // "re-import after a library wipe").
    await DELETE();
    const values = profileUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(values).not.toHaveProperty('last_sync_at');
    expect(values).toMatchObject({ sync_resume_token: null, last_sync_cursor: null });
  });
});
