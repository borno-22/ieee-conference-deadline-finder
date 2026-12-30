(() => {
  'use strict';

  if (window.__ieeeDfInterceptorInstalled) return;
  window.__ieeeDfInterceptorInstalled = true;

  const MSG_SOURCE = 'ieee-df-interceptor';
  const SEARCH_RE = /conference-api\.ieee\.org\/public\/searchfacet(?:\?|$)/i;
  const DETAIL_RE = /conference-api\.ieee\.org\/public\/details(?:\?|$)/i;

  function postToContent(payload) {
    try {
      window.postMessage({ source: MSG_SOURCE, ...payload }, window.location.origin);
    } catch {
      // Ignore postMessage failures during teardown.
    }
  }

  function handleApiPayload(url, requestBody, json) {
    if (!json || typeof json !== 'object') return;

    if (SEARCH_RE.test(url)) {
      const entity = json.entity;
      if (entity && Array.isArray(entity.results)) {
        postToContent({
          type: 'SEARCH_RESULTS',
          requestBody: typeof requestBody === 'string' ? requestBody : '',
          results: entity.results,
          totalResults: entity.totalResults,
          returnOffset: entity.returnOffset,
          pageSize: entity.pageSize,
        });
      }
      return;
    }

    if (DETAIL_RE.test(url)) {
      const detail = json.entity && json.entity.eventDetail;
      if (detail && detail.eventId != null) {
        postToContent({
          type: 'EVENT_DETAIL',
          eventId: String(detail.eventId),
          eventDetail: detail,
        });
      }
    }
  }

  function safeParseJson(text) {
    if (typeof text !== 'string' || text.length < 2) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function bodyToString(body) {
    if (!body) return '';
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    return '';
  }

  // Angular 5 HttpClient uses XMLHttpRequest.
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ieeeDfUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const reqUrl = this.__ieeeDfUrl || '';
    if (SEARCH_RE.test(reqUrl) || DETAIL_RE.test(reqUrl)) {
      const reqBody = bodyToString(body);
      this.addEventListener('load', () => {
        try {
          if (this.status >= 200 && this.status < 300) {
            const payload =
              this.responseType === 'json'
                ? this.response
                : safeParseJson(this.responseText);
            handleApiPayload(reqUrl, reqBody, payload);
          }
        } catch {
          // Never interfere with host page requests.
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // Also observe fetch() in case IEEE migrates callers.
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const reqUrl =
        typeof input === 'string'
          ? input
          : input && typeof input.url === 'string'
            ? input.url
            : '';
      const promise = origFetch.apply(this, arguments);
      if (SEARCH_RE.test(reqUrl) || DETAIL_RE.test(reqUrl)) {
        const reqBody = bodyToString(init && init.body);
        promise
          .then((response) => {
            if (!response || !response.ok) return;
            const clone = response.clone();
            clone
              .json()
              .then((json) => handleApiPayload(reqUrl, reqBody, json))
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Notify content script on SPA history navigation.
  const wrapHistory = (fnName) => {
    const orig = history[fnName];
    if (typeof orig !== 'function') return;
    history[fnName] = function () {
      const result = orig.apply(this, arguments);
      postToContent({ type: 'ROUTE_CHANGE', url: window.location.href });
      return result;
    };
  };
  wrapHistory('pushState');
  wrapHistory('replaceState');
})();
