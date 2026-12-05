import type { XBookmarksResponse, XTokenResponse, XUser } from '@/types';

/**
 * X API v2 client for fetching bookmarks.
 * Handles authentication, pagination, and rate limiting.
 */

/**
 * Base URLs are resolved per call rather than captured at module load so tests
 * can point the client at a local mock server via X_API_BASE. Server-side fetch
 * cannot be intercepted by the browser-level mocking in Playwright.
 */
function apiBase(): string {
  return process.env.X_API_BASE ?? 'https://api.x.com/2';
}

function authBase(): string {
  return process.env.X_AUTH_BASE ?? 'https://api.x.com/2/oauth2';
}

/**
 * X's bookmarks endpoint accepts max_results up to 100, but values above 50
 * have been observed returning incomplete pages — items silently missing from
 * the response while pagination continues. We clamp rather than trust the
 * documented ceiling; a missing bookmark is worse than an extra request, and
 * billing is per post returned, not per request.
 */
export const MAX_SAFE_PAGE_SIZE = 50;

/** Retries on transient failures only: rate limits and server-side errors. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;

interface XApiClientConfig {
  accessToken: string;
}

export class XApiClient {
  private accessToken: string;

  /**
   * Cumulative posts returned by the API over this client's lifetime.
   * This is the billing driver ($0.001/post under owned reads), so it counts
   * what X actually returned — not what we chose to keep after dedup.
   */
  postsRead = 0;

  constructor(config: XApiClientConfig) {
    this.accessToken = config.accessToken;
  }

  /**
   * Makes an authenticated request to the X API, retrying transient failures
   * with exponential backoff. Honours Retry-After when the API supplies it.
   */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = `${apiBase()}${endpoint}`;
    let lastError: XApiError | null = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          ...options,
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json',
            ...options.headers,
          },
        });
      } catch (networkErr) {
        // Network-level failure (DNS, socket reset) — treat as retryable.
        lastError = new XApiError(
          networkErr instanceof Error ? networkErr.message : 'Network error',
          0,
          networkErr
        );
        if (attempt < MAX_RETRIES) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw lastError;
      }

      if (response.ok) {
        return response.json() as Promise<T>;
      }

      const error = await response.json().catch(() => ({}));
      lastError = new XApiError(
        error.detail || error.title || 'X API request failed',
        response.status,
        error
      );

      if (!RETRYABLE_STATUSES.has(response.status) || attempt === MAX_RETRIES) {
        throw lastError;
      }

      const retryAfter = Number(response.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : backoffMs(attempt);

      console.warn(`[XApi] ${response.status} on ${endpoint} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
      await sleep(waitMs);
    }

    throw lastError ?? new XApiError('X API request failed', 0);
  }

  /**
   * Fetches the authenticated user's profile.
   */
  async getMe(): Promise<XUser> {
    const response = await this.request<{ data: XUser }>(
      '/users/me?user.fields=profile_image_url,name,username'
    );
    return response.data;
  }

  /**
   * Fetches a page of bookmarks for the authenticated user.
   */
  async getBookmarks(
    userId: string,
    options: { maxResults?: number; paginationToken?: string } = {}
  ): Promise<XBookmarksResponse> {
    const requested = options.maxResults || MAX_SAFE_PAGE_SIZE;
    const params = new URLSearchParams({
      max_results: String(Math.min(requested, MAX_SAFE_PAGE_SIZE)),
      'tweet.fields': 'created_at,public_metrics,entities,conversation_id,in_reply_to_user_id,attachments,article,note_tweet',
      'user.fields': 'profile_image_url,name,username',
      'media.fields': 'type,url,preview_image_url',
      expansions: 'author_id,attachments.media_keys,article.cover_media,article.media_entities,entities.note.mentions.username',
    });

    if (options.paginationToken) {
      params.set('pagination_token', options.paginationToken);
    }

    const response = await this.request<XBookmarksResponse>(
      `/users/${userId}/bookmarks?${params.toString()}`
    );

    this.postsRead += response.data?.length ?? 0;
    return response;
  }

  /**
   * Fetches all bookmarks with automatic pagination.
   * Yields pages of bookmarks for streaming/progress updates.
   * Adds a delay between pages to respect X API rate limits.
   */
  async *getAllBookmarks(
    userId: string,
    options: {
      maxResults?: number;
      maxPages?: number;
      delayMs?: number;
      startToken?: string;
      /** Absolute epoch-ms deadline. Pagination stops cleanly once passed. */
      deadline?: number;
      onProgress?: (page: number, total: number) => void;
    } = {}
  ): AsyncGenerator<XBookmarksResponse, void, unknown> {
    let paginationToken: string | undefined = options.startToken;
    let pageCount = 0;
    const maxResults = options.maxResults || MAX_SAFE_PAGE_SIZE;
    const maxPages = options.maxPages || Infinity;
    const delayMs = options.delayMs ?? 1000;
    const deadline = options.deadline ?? Infinity;

    do {
      let response: XBookmarksResponse;
      try {
        response = await this.getBookmarks(userId, {
          maxResults,
          paginationToken,
        });
      } catch (error) {
        console.error(`[XApi] Page ${pageCount + 1} failed:`, error);
        throw error;
      }

      pageCount++;
      console.log(`[XApi] Page ${pageCount}: ${response.data?.length ?? 0} posts, next_token: ${response.meta?.next_token ? 'yes' : 'no'}`);

      if (options.onProgress) {
        const totalEstimate = response.meta?.result_count
          ? Math.ceil(response.meta.result_count / maxResults)
          : pageCount;
        options.onProgress(pageCount, totalEstimate);
      }

      yield response;

      paginationToken = response.meta?.next_token;

      if (paginationToken && pageCount < maxPages) {
        // Stop before spending another request we may not have time to finish.
        if (Date.now() + delayMs >= deadline) {
          console.log(`[XApi] Time budget reached after ${pageCount} page(s) — pausing for resume.`);
          return;
        }
        if (delayMs > 0) await sleep(delayMs);
      }
    } while (paginationToken && pageCount < maxPages && Date.now() < deadline);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter: ~1s, ~2s, ~4s. */
function backoffMs(attempt: number): number {
  const base = 1000 * Math.pow(2, attempt);
  return base + Math.floor(Math.random() * 250);
}

/**
 * Custom error class for X API errors.
 */
export class XApiError extends Error {
  status: number;
  details: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'XApiError';
    this.status = status;
    this.details = details;
  }
}

/**
 * Exchanges an authorization code for tokens.
 */
export async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string
): Promise<XTokenResponse> {
  const clientId = process.env.X_CLIENT_ID;
  const clientSecret = process.env.X_CLIENT_SECRET;
  
  if (!clientId) {
    throw new Error('X_CLIENT_ID environment variable is not set');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  // Add Basic auth if client secret is available (confidential client)
  if (clientSecret) {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    headers['Authorization'] = `Basic ${credentials}`;
  }

  const response = await fetch(`${authBase()}/token`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      client_id: clientId,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new XApiError('Failed to exchange code for tokens', response.status, error);
  }

  return response.json();
}

/**
 * Revokes an OAuth 2.0 access or refresh token.
 * Should be called before generating new tokens to stay under the 3-active-token limit.
 */
export async function revokeToken(
  token: string,
  tokenTypeHint: 'access_token' | 'refresh_token' = 'access_token'
): Promise<void> {
  const clientId = process.env.X_CLIENT_ID;
  const clientSecret = process.env.X_CLIENT_SECRET;

  if (!clientId) {
    throw new Error('X_CLIENT_ID environment variable is not set');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  if (clientSecret) {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    headers['Authorization'] = `Basic ${credentials}`;
  }

  const response = await fetch(`${authBase()}/revoke`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({
      token,
      token_type_hint: tokenTypeHint,
      client_id: clientId,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    console.error('Token revocation failed:', error);
    // Don't throw — revocation failure shouldn't block the flow
  }
}

/**
 * Refreshes an access token using a refresh token.
 */
export async function refreshAccessToken(refreshToken: string): Promise<XTokenResponse> {
  const clientId = process.env.X_CLIENT_ID;
  const clientSecret = process.env.X_CLIENT_SECRET;
  
  if (!clientId) {
    throw new Error('X_CLIENT_ID environment variable is not set');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  // Add Basic auth if client secret is available (confidential client)
  if (clientSecret) {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    headers['Authorization'] = `Basic ${credentials}`;
  }

  const response = await fetch(`${authBase()}/token`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new XApiError('Failed to refresh token', response.status, error);
  }

  return response.json();
}

/**
 * Generates the OAuth 2.0 authorization URL with PKCE.
 */
export function generateAuthUrl(
  state: string,
  codeChallenge: string,
  redirectUri: string
): string {
  const clientId = process.env.X_CLIENT_ID;
  
  if (!clientId) {
    throw new Error('X_CLIENT_ID environment variable is not set');
  }

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'bookmark.read tweet.read users.read offline.access',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  return `https://x.com/i/oauth2/authorize?${params.toString()}`;
}
