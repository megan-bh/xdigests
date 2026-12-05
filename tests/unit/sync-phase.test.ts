import { describe, expect, it } from 'vitest';
import {
  RESUME_TOKEN_MAX_AGE_MS,
  importStateAfterRun,
  isRunResumable,
  resolveSyncPhase,
  shouldDropResumeTokenOnFailure,
  type ImportStateColumns,
} from '@/lib/x-api/sync-phase';

/**
 * The import lifecycle as a pure state machine. sync-logic.test.ts proves the
 * engine *behaves* per phase (probe, cooldown, pagination, billing); this file
 * pins the phase derivation and the transitions themselves, so a change to the
 * rules shows up as a one-line table diff rather than a puzzling engine test.
 */

const NOW = Date.parse('2026-11-10T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

const neverSynced: ImportStateColumns = {
  last_sync_at: null,
  sync_resume_token: null,
  sync_resume_token_at: null,
  backfill_complete: false,
};

const finishedImport: ImportStateColumns = {
  last_sync_at: minutesAgo(120),
  sync_resume_token: null,
  sync_resume_token_at: null,
  backfill_complete: true,
};

describe('resolveSyncPhase', () => {
  it('starts a never-synced user in `first`', () => {
    expect(resolveSyncPhase(neverSynced, NOW)).toEqual({
      phase: 'first',
      isBackfill: true,
      isFirstSync: true,
      resumeToken: null,
      staleResumeToken: null,
    });
  });

  it('resumes from a fresh token', () => {
    const r = resolveSyncPhase(
      { last_sync_at: minutesAgo(1), sync_resume_token: 'cur-50', sync_resume_token_at: minutesAgo(1), backfill_complete: false },
      NOW
    );
    expect(r).toMatchObject({ phase: 'resume', isBackfill: true, isFirstSync: false, resumeToken: 'cur-50' });
    expect(r.staleResumeToken).toBeNull();
  });

  it('turns an aged-out token into a `restart` and reports it for clearing', () => {
    const age = RESUME_TOKEN_MAX_AGE_MS + 60_000;
    const r = resolveSyncPhase(
      {
        last_sync_at: minutesAgo(90),
        sync_resume_token: 'cur-50',
        sync_resume_token_at: new Date(NOW - age).toISOString(),
        backfill_complete: false,
      },
      NOW
    );
    expect(r).toMatchObject({ phase: 'restart', isBackfill: true, resumeToken: null });
    expect(r.staleResumeToken).toEqual({ ageMs: age });
  });

  it('treats a token with no timestamp as stale — its age is unknowable', () => {
    const r = resolveSyncPhase(
      { last_sync_at: minutesAgo(5), sync_resume_token: 'cur-50', sync_resume_token_at: null, backfill_complete: false },
      NOW
    );
    expect(r.phase).toBe('restart');
    expect(r.staleResumeToken).toEqual({ ageMs: Infinity });
  });

  it('restarts an interrupted import (slice ran, token gone, not complete)', () => {
    const r = resolveSyncPhase({ ...finishedImport, backfill_complete: false }, NOW);
    expect(r).toMatchObject({ phase: 'restart', isBackfill: true, isFirstSync: false, resumeToken: null });
  });

  it('goes `incremental` only once the initial import completed', () => {
    expect(resolveSyncPhase(finishedImport, NOW)).toEqual({
      phase: 'incremental',
      isBackfill: false,
      isFirstSync: false,
      resumeToken: null,
      staleResumeToken: null,
    });
  });

  it('treats a missing backfill_complete (pre-migration row) as not complete', () => {
    const r = resolveSyncPhase({ ...finishedImport, backfill_complete: null }, NOW);
    expect(r.phase).toBe('restart');
  });

  it('keeps isFirstSync independent of the phase when a token exists without last_sync_at', () => {
    const r = resolveSyncPhase(
      { last_sync_at: null, sync_resume_token: 'cur-50', sync_resume_token_at: minutesAgo(1), backfill_complete: false },
      NOW
    );
    expect(r).toMatchObject({ phase: 'resume', isFirstSync: true, resumeToken: 'cur-50' });
  });

  it('accepts a token exactly one tick inside the max age', () => {
    const r = resolveSyncPhase(
      {
        last_sync_at: minutesAgo(59),
        sync_resume_token: 'cur-50',
        sync_resume_token_at: new Date(NOW - RESUME_TOKEN_MAX_AGE_MS + 1).toISOString(),
        backfill_complete: false,
      },
      NOW
    );
    expect(r.phase).toBe('resume');
  });
});

describe('isRunResumable', () => {
  it('is resumable only for a backfill that stopped with a token and without filling the cap', () => {
    expect(isRunResumable({ isBackfill: true, hitCap: false, nextToken: 'n' })).toBe(true);
    expect(isRunResumable({ isBackfill: true, hitCap: true, nextToken: 'n' })).toBe(false);
    expect(isRunResumable({ isBackfill: true, hitCap: false, nextToken: undefined })).toBe(false);
    expect(isRunResumable({ isBackfill: false, hitCap: false, nextToken: 'n' })).toBe(false);
  });
});

describe('importStateAfterRun', () => {
  it('stores the token and keeps the import open after a resumable slice (→ resume)', () => {
    expect(importStateAfterRun({ resumable: true, nextToken: 'cur-100' }, NOW)).toEqual({
      sync_resume_token: 'cur-100',
      sync_resume_token_at: new Date(NOW).toISOString(),
      backfill_complete: false,
    });
  });

  it('clears the token and closes the import after a completed run (→ incremental)', () => {
    expect(importStateAfterRun({ resumable: false, nextToken: 'ignored' }, NOW)).toEqual({
      sync_resume_token: null,
      sync_resume_token_at: null,
      backfill_complete: true,
    });
  });

  it('round-trips: a resumable slice resolves to `resume`, a completed run to `incremental`', () => {
    const afterSlice = { last_sync_at: new Date(NOW).toISOString(), ...importStateAfterRun({ resumable: true, nextToken: 'c' }, NOW) };
    expect(resolveSyncPhase(afterSlice, NOW + 1000).phase).toBe('resume');

    const afterDone = { last_sync_at: new Date(NOW).toISOString(), ...importStateAfterRun({ resumable: false, nextToken: undefined }, NOW) };
    expect(resolveSyncPhase(afterDone, NOW + 1000).phase).toBe('incremental');
  });
});

describe('shouldDropResumeTokenOnFailure', () => {
  it('keeps the token through a transient failure so the next run resumes', () => {
    expect(shouldDropResumeTokenOnFailure({ resumeToken: 'c', transient: true })).toBe(false);
  });

  it('drops the token on a non-transient failure so the next run restarts', () => {
    expect(shouldDropResumeTokenOnFailure({ resumeToken: 'c', transient: false })).toBe(true);
  });

  it('has nothing to drop when the run did not start from a token', () => {
    expect(shouldDropResumeTokenOnFailure({ resumeToken: null, transient: false })).toBe(false);
  });
});
