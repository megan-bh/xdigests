/**
 * Direct X GraphQL API client for bookmark pagination.
 *
 * After capturing the first bookmark request from the tab, this module
 * can make subsequent paginated requests directly from the service worker
 * without needing the tab open.
 */

/**
 * Parse the intercepted bookmark request URL to extract query parameters.
 * The URL looks like:
 *   https://x.com/i/api/graphql/{queryId}/Bookmarks?variables={...}&features={...}
 *
 * @param {string} url - Full request URL from intercepted bookmark request
 * @returns {{ queryId: string, variables: object, features: object, baseUrl: string }}
 */
export function parseBookmarkRequestUrl(url) {
  const parsed = new URL(url);

  // Extract queryId from path: /i/api/graphql/{queryId}/Bookmarks
  const pathParts = parsed.pathname.split('/');
  const graphqlIdx = pathParts.indexOf('graphql');
  const queryId = graphqlIdx >= 0 ? pathParts[graphqlIdx + 1] : null;

  // Parse variables and features from query string
  const variablesRaw = parsed.searchParams.get('variables');
  const featuresRaw = parsed.searchParams.get('features');

  let variables = {};
  let features = {};

  try {
    if (variablesRaw) variables = JSON.parse(variablesRaw);
  } catch (err) {
    console.warn('[XBA] Failed to parse variables from URL:', err);
  }

  try {
    if (featuresRaw) features = JSON.parse(featuresRaw);
  } catch (err) {
    console.warn('[XBA] Failed to parse features from URL:', err);
  }

  // Reconstruct the base URL (scheme + host + path without query)
  const baseUrl = `${parsed.origin}${parsed.pathname}`;

  return { queryId, variables, features, baseUrl };
}

/**
 * Build a bookmark GraphQL URL for the next page.
 *
 * Reuses the ORIGINAL request's variables verbatim and only swaps the cursor.
 * X's GraphQL endpoints reject or misbehave on requests missing variables the
 * web client normally sends, and that set changes without notice — cloning
 * what X itself just sent is the only shape guaranteed to be accepted.
 *
 * @param {string} baseUrl - Base URL (e.g., https://x.com/i/api/graphql/{queryId}/Bookmarks)
 * @param {object} features - Features object from the original request
 * @param {string|null} cursor - Cursor for the next page (null = page 1)
 * @param {object} [originalVariables] - Variables from the captured request
 * @returns {string} Full URL with query parameters
 */
export function buildBookmarkUrl(baseUrl, features, cursor, originalVariables) {
  const variables = {
    count: 20,
    includePromotedContent: false,
    ...(originalVariables || {}),
  };
  if (cursor) variables.cursor = cursor;
  else delete variables.cursor;

  const params = new URLSearchParams();
  params.set('variables', JSON.stringify(variables));
  params.set('features', JSON.stringify(features));

  return `${baseUrl}?${params.toString()}`;
}

/**
 * Make a direct fetch call to the X GraphQL bookmarks endpoint.
 *
 * @param {string} url - Full URL with query parameters
 * @param {string} bearerToken - Bearer token (from captured Authorization header)
 * @param {string} csrfToken - ct0 cookie value (CSRF token)
 * @returns {Promise<{ ok: boolean, status: number, data?: object, error?: string }>}
 */
export async function fetchBookmarkPage(url, bearerToken, csrfToken) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': bearerToken,
        'x-csrf-token': csrfToken,
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': 'en',
        'Content-Type': 'application/json',
      },
      credentials: 'include',
    });

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status} ${response.statusText}`,
      };
    }

    const data = await response.json();
    return { ok: true, status: response.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err.message || 'Network error',
    };
  }
}

/**
 * Extract the bottom cursor (next page) from a GraphQL bookmark response.
 *
 * Cursors live in the timeline instructions entries. X has changed the cursor
 * format multiple times, so we check several known patterns:
 *   - entryId starts with "cursor-bottom-" or "cursor-bottom"
 *   - entry.content.cursorType === 'Bottom'
 *   - entry.content.content.cursorType === 'Bottom' (nested variant)
 *   - TimelineAddToModule instruction entries
 *
 * @param {object} responseData - Raw GraphQL response data
 * @returns {string|null} Next page cursor, or null if no more pages
 */
export function extractCursor(responseData) {
  try {
    const data = responseData?.data;
    if (!data) return null;

    // Find the timeline — same logic as transformer.js findTimeline()
    const timeline = findTimelineForCursor(data);
    if (!timeline) {
      console.warn('[XBA] extractCursor: no timeline found in response');
      return null;
    }

    const instructions = timeline.instructions || [];

    // Dump all entryIds for debugging cursor format changes
    for (const instruction of instructions) {
      const entries = instruction.entries || (instruction.entry ? [instruction.entry] : []);
      if (entries.length > 0) {
        const entryIds = entries.map(e => e.entryId).filter(Boolean);
        console.log(`[XBA] extractCursor: instruction type="${instruction.type || 'unknown'}" entryIds:`, JSON.stringify(entryIds));
      }
    }

    // Strategy 1: Check all instruction entries for cursor-bottom entryId prefix
    for (const instruction of instructions) {
      const entries = instruction.entries || (instruction.entry ? [instruction.entry] : []);

      for (const entry of entries) {
        const eid = entry.entryId || '';

        // Check both "cursor-bottom-" and "cursor-bottom" prefixes
        if (eid.startsWith('cursor-bottom')) {
          const value =
            entry.content?.value ||
            entry.content?.itemContent?.value ||
            (entry.content?.cursorType === 'Bottom' && entry.content?.value) ||
            entry.content?.content?.value;

          if (value) {
            console.log(`[XBA] extractCursor: found cursor via entryId "${eid}"`);
            return value;
          }
        }

        // Check cursorType === 'Bottom' regardless of entryId format
        if (entry.content?.cursorType === 'Bottom' && entry.content?.value) {
          console.log(`[XBA] extractCursor: found cursor via content.cursorType=Bottom (entryId: "${eid}")`);
          return entry.content.value;
        }

        // Check nested content.content.cursorType === 'Bottom'
        if (entry.content?.content?.cursorType === 'Bottom' && entry.content?.content?.value) {
          console.log(`[XBA] extractCursor: found cursor via content.content.cursorType=Bottom (entryId: "${eid}")`);
          return entry.content.content.value;
        }
      }
    }

    // Strategy 2: Check TimelineAddToModule instructions specifically
    for (const instruction of instructions) {
      if (instruction.type === 'TimelineAddToModule') {
        const moduleItems = instruction.moduleItems || [];
        for (const item of moduleItems) {
          const eid = item.entryId || '';
          if (eid.startsWith('cursor-bottom') || item.item?.content?.cursorType === 'Bottom') {
            const value =
              item.item?.content?.value ||
              item.item?.itemContent?.value ||
              item.content?.value;
            if (value) {
              console.log(`[XBA] extractCursor: found cursor in TimelineAddToModule (entryId: "${eid}")`);
              return value;
            }
          }
        }
      }
    }

    console.log('[XBA] extractCursor: no bottom cursor found in response');
    return null;
  } catch (err) {
    console.warn('[XBA] Failed to extract cursor:', err);
    return null;
  }
}

/**
 * Find the timeline object in GraphQL response data.
 * Mirrors the logic in transformer.js for consistency.
 */
function findTimelineForCursor(data) {
  if (!data) return null;

  // Direct known paths
  const knownPaths = [
    data.bookmark_timeline_v2?.timeline,
    data.bookmark_timeline?.timeline,
    data.bookmarkTimeline_v2?.timeline,
    data.bookmarkTimeline?.timeline,
  ];

  for (const t of knownPaths) {
    if (t?.instructions) return t;
  }

  // Fallback: search all top-level keys for anything with a timeline.instructions
  for (const key of Object.keys(data)) {
    const val = data[key];
    if (val?.timeline?.instructions) return val.timeline;
  }

  return null;
}
