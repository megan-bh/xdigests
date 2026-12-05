/**
 * Content script — bridges between the injected page script and the extension service worker.
 * Runs in an isolated world on x.com / twitter.com pages.
 *
 * Also handles auto-scroll for automated bookmark capture.
 */

// Inject the fetch interceptor into the page's main world
const script = document.createElement('script');
script.src = chrome.runtime.getURL('injected.js');
script.onload = () => script.remove();
(document.head || document.documentElement).prepend(script);

// Listen for intercepted GraphQL responses from the injected script
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (event.data?.type !== 'XBA_GRAPHQL_RESPONSE') return;

  // Forward to service worker (including auth context for direct API sync)
  chrome.runtime.sendMessage({
    type: 'BOOKMARK_DATA',
    endpoint: event.data.endpoint,
    data: event.data.data,
    requestUrl: event.data.requestUrl || null,
    authHeader: event.data.authHeader || null,
  }).catch(() => {});
});

// --- Auto-scroll for automated sync ---
let scrolling = false;
/** Bumped per autoScroll() so a stopped loop can never resume after a restart. */
let scrollGeneration = 0;

/**
 * Hard ceiling on one auto-scroll: 150 steps of ~0.8s is about 2 minutes, which
 * matches the worker's own cap. The worker normally sends STOP_AUTO_SCROLL long
 * before this. The ceiling is the backstop for the case where the worker never
 * does (it was restarted, or X's timeline keeps growing without ever settling).
 */
const MAX_SCROLL_STEPS = 150;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'START_AUTO_SCROLL') {
    // Acknowledge at once and scroll in the background. This used to reply
    // only when scrolling FINISHED, so the worker's `await` lasted the whole
    // scroll. Its progress writes, tab-closed checks and 2-minute cap all sat
    // behind that await, and an endlessly growing page never answered at all.
    if (!scrolling) void autoScroll();
    sendResponse({ started: true });
    return;
  }

  if (message.type === 'STOP_AUTO_SCROLL') {
    scrolling = false;
    sendResponse({ stopped: true });
  }
});

/**
 * Auto-scroll the page to trigger lazy-loading of bookmarks. Stops on
 * STOP_AUTO_SCROLL, when the page stops growing, or at MAX_SCROLL_STEPS.
 */
async function autoScroll() {
  const generation = ++scrollGeneration;
  const active = () => scrolling && generation === scrollGeneration;
  scrolling = true;
  let lastHeight = 0;
  let stableCount = 0;

  // Wait for initial content to load
  await sleep(1500);

  for (let step = 0; active() && step < MAX_SCROLL_STEPS; step++) {
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(800);

    const newHeight = document.body.scrollHeight;
    if (newHeight === lastHeight) {
      stableCount++;
      // After 5 stable checks (~4s), assume we've hit the bottom
      if (stableCount >= 5) break;
    } else {
      stableCount = 0;
      lastHeight = newHeight;
    }
  }

  if (generation === scrollGeneration) scrolling = false;
  return { done: true };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
