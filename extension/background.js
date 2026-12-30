'use strict';

const DETAIL_BASE = 'https://conference-api.ieee.org/public/details?id=';
const SEARCH_URL = 'https://conference-api.ieee.org/public/searchfacet';
const REQUEST_TIMEOUT_MS = 15000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const ENABLED_KEY = 'ieeeDfEnabled';
const IEEE_TAB_PATTERN = 'https://conferences.ieee.org/conferences_events/conferences/*';

const ICONS_ON = {
  16: 'icons/icon16.png',
  32: 'icons/icon32.png',
  48: 'icons/icon48.png',
  128: 'icons/icon128.png',
};

const ICONS_OFF = {
  16: 'icons/icon16-off.png',
  32: 'icons/icon32-off.png',
  48: 'icons/icon48-off.png',
  128: 'icons/icon128-off.png',
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getEnabledState() {
  const items = await chrome.storage.local.get([ENABLED_KEY]);
  return items[ENABLED_KEY] !== false;
}

async function applyActionAppearance(enabled) {
  await Promise.all([
    chrome.action.setIcon({ path: enabled ? ICONS_ON : ICONS_OFF }),
    chrome.action.setBadgeText({ text: enabled ? '' : 'OFF' }),
    chrome.action.setBadgeBackgroundColor({ color: '#64748b' }),
    chrome.action.setTitle({
      title: enabled
        ? 'IEEE Conference Deadline Finder (ON) — Click to disable'
        : 'IEEE Conference Deadline Finder (OFF) — Click to enable',
    }),
  ]);
}

async function broadcastEnabledState(enabled) {
  try {
    const tabs = await chrome.tabs.query({ url: IEEE_TAB_PATTERN });
    await Promise.all(
      tabs.map((tab) =>
        chrome.tabs.sendMessage(tab.id, { type: 'SET_ENABLED', enabled }).catch(() => {})
      )
    );
  } catch {
    // Ignore tab query/message failures.
  }
}

async function setEnabledState(enabled) {
  const next = Boolean(enabled);
  await chrome.storage.local.set({ [ENABLED_KEY]: next });
  await applyActionAppearance(next);
  await broadcastEnabledState(next);
  return next;
}

chrome.runtime.onInstalled.addListener(() => {
  getEnabledState().then(applyActionAppearance).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  getEnabledState().then(applyActionAppearance).catch(() => {});
});

chrome.action.onClicked.addListener(async () => {
  const current = await getEnabledState();
  await setEnabledState(!current);
});

getEnabledState().then(applyActionAppearance).catch(() => {});

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      credentials: 'omit',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, options = {}) {
  const res = await fetchWithTimeout(url, options);
  if (!RETRYABLE_STATUSES.has(res.status)) return res;

  const retryAfterHeader = res.headers.get('retry-after');
  const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const waitMs =
    Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(retryAfterSec * 1000, 3000)
      : 800;
  await delay(waitMs);
  return fetchWithTimeout(url, options);
}

async function handleFetchDetail(eventId) {
  const id = String(eventId || '').trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, status: 0, error: 'Invalid conference ID' };
  }

  try {
    const res = await fetchWithRetry(`${DETAIL_BASE}${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }

    const json = await res.json();
    const detail = json && json.entity && json.entity.eventDetail;
    if (!detail || typeof detail !== 'object') {
      return { ok: false, status: res.status, error: 'Missing eventDetail in response' };
    }

    return { ok: true, status: res.status, eventDetail: detail };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? 'Request timed out' : String((err && err.message) || err);
    return { ok: false, status: 0, error: msg };
  }
}

async function handleFetchSearch(body) {
  try {
    const res = await fetchWithRetry(SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: typeof body === 'string' ? body : '',
    });

    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }

    const json = await res.json();
    const entity = json && json.entity;
    if (!entity || !Array.isArray(entity.results)) {
      return { ok: false, status: res.status, error: 'Missing search results in response' };
    }

    return {
      ok: true,
      status: res.status,
      results: entity.results,
      totalResults: entity.totalResults,
      returnOffset: entity.returnOffset,
      pageSize: entity.pageSize,
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? 'Request timed out' : String((err && err.message) || err);
    return { ok: false, status: 0, error: msg };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'FETCH_DETAIL') {
    handleFetchDetail(message.eventId).then(sendResponse);
    return true;
  }

  if (message.type === 'FETCH_SEARCH') {
    handleFetchSearch(message.body).then(sendResponse);
    return true;
  }

  if (message.type === 'GET_ENABLED') {
    getEnabledState().then((enabled) => sendResponse({ ok: true, enabled }));
    return true;
  }

  if (message.type === 'TOGGLE_ENABLED') {
    getEnabledState()
      .then((current) => setEnabledState(!current))
      .then((enabled) => sendResponse({ ok: true, enabled }));
    return true;
  }

  return false;
});
