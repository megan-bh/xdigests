/**
 * Injected into the page's main world to intercept X's internal GraphQL API responses.
 * Patches both fetch() AND XMLHttpRequest to catch all bookmark-related data.
 *
 * Also captures the full request URL and Authorization header so the extension
 * can make direct GraphQL calls without needing the tab open.
 *
 * X uses XMLHttpRequest for most GraphQL calls, not fetch.
 */
(function () {
  'use strict';

  const BOOKMARK_PATTERN = /\/graphql\/[^/]+\/.*[Bb]ookmark/;

  // --- Patch fetch ---
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);

    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
      if (url && BOOKMARK_PATTERN.test(url)) {
        // Extract Authorization header from fetch options
        const options = args[1] || {};
        let authHeader = null;
        if (options.headers) {
          if (options.headers instanceof Headers) {
            authHeader = options.headers.get('Authorization');
          } else if (Array.isArray(options.headers)) {
            const entry = options.headers.find(([k]) => k.toLowerCase() === 'authorization');
            authHeader = entry ? entry[1] : null;
          } else if (typeof options.headers === 'object') {
            // Plain object — case-insensitive search
            for (const key of Object.keys(options.headers)) {
              if (key.toLowerCase() === 'authorization') {
                authHeader = options.headers[key];
                break;
              }
            }
          }
        }

        const clone = response.clone();
        clone.json().then(data => {
          console.log('[XBA] Intercepted fetch bookmark response:', url.split('?')[0].split('/').pop());
          postData(url, data, authHeader);
        }).catch(() => {});
      }
    } catch {}

    return response;
  };

  // --- Patch XMLHttpRequest ---
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this._xbaUrl = url;
    this._xbaMethod = method;
    this._xbaHeaders = {};
    return originalOpen.apply(this, [method, url, ...rest]);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    // Capture headers for bookmark requests
    if (this._xbaHeaders) {
      this._xbaHeaders[name] = value;
    }
    return originalSetRequestHeader.apply(this, [name, value]);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const url = this._xbaUrl;
        if (url && BOOKMARK_PATTERN.test(url)) {
          const data = JSON.parse(this.responseText);
          const authHeader = this._xbaHeaders?.['authorization'] || this._xbaHeaders?.['Authorization'] || null;
          console.log('[XBA] Intercepted XHR bookmark response:', url.split('?')[0].split('/').pop());
          postData(url, data, authHeader);
        }
      } catch {}
    });

    return originalSend.apply(this, args);
  };

  function postData(url, data, authHeader) {
    window.postMessage({
      type: 'XBA_GRAPHQL_RESPONSE',
      endpoint: url,
      data,
      requestUrl: url,
      authHeader: authHeader || null,
    }, window.location.origin);
  }

  console.log('[XBA] Fetch + XHR interceptor installed');
})();
