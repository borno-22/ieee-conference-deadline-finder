(() => {
  'use strict';

  if (window.__ieeeDfContentInstalled) return;
  window.__ieeeDfContentInstalled = true;

  const INTERCEPTOR_SOURCE = 'ieee-df-interceptor';
  const SEARCH_PATH_RE = /\/conferences_events\/conferences\/search(?:\/|$|\?)/i;
  const DETAIL_URL_BASE = 'https://conferences.ieee.org/conferences_events/conferences/conferencedetails/';
  const CACHE_KEY = 'ieeeDfCacheV1';
  const INDEX_CACHE_KEY = 'ieeeDfSearchIndexV1';
  const ENABLED_KEY = 'ieeeDfEnabled';
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const INDEX_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const INDEX_REVALIDATE_AFTER_MS = 15 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 5000;
  const MAX_INDEX_QUERIES = 12;

  const NATIVE_DETAIL_CONCURRENCY = 4;
  const FULL_SEARCH_CONCURRENCY = 10;
  const FULL_DETAIL_CONCURRENCY = 14;
  const FALLBACK_SEARCH_DELAY_MS = 850;
  const PREFETCH_DELAY_MS = 220;
  const ALL_RENDER_THROTTLE_MS = 140;
  const SEARCH_DEBOUNCE_MS = 70;
  const STALE_CFP_DAYS = 365;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const MONTH_MAP = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
  };

  const state = {
    scope: 'all', // 'all' | 'page'
    query: '',
    preset: 'all', // 'all' | 'upcoming' | '14d' | '30d' | '60d' | '90d' | 'past' | 'custom'
    from: '',
    to: '',
    deadlineType: 'any', // 'any' | 'paper' | 'abstract'
    deadlineStatus: 'any', // 'any' | 'open' | 'soon' | 'past'
    hideUnlisted: false,
    excludeStale: false,
    sortMode: 'default', // 'default' | 'soonest' | 'latest' | 'conf_date' | 'title'
    perPage: 20,
    drawerOpen: false,
    allViewPage: 1,
  };

  let extensionEnabled = true;
  let enabledLoaded = false;
  let cacheLoaded = false;
  let diskCache = Object.create(null);
  let diskIndexCache = Object.create(null);
  let saveCacheTimer = null;
  let saveIndexTimer = null;
  let prefetchTimer = null;

  let latestSearchResults = [];
  let latestSearchUrl = '';
  let lastFallbackKey = '';
  let fallbackSearchTimer = null;

  let nativeScanGeneration = 0;
  let nativeActiveRequests = 0;
  const nativeQueue = [];
  const nativeInFlightIds = new Set();

  const runtimeRecords = new Map();
  const cardMetaMap = new WeakMap();
  let currentPageSetIds = [];

  const allQueryCache = new Map();
  let activeQueryKey = '';
  let activeQueryBaseBody = '';
  let allRenderTimer = null;
  let searchDebounceTimer = null;

  let isApplyingDom = false;
  let syncTimer = null;
  let observer = null;
  let lastKnownHref = window.location.href;

  // ---- Mode checks ----
  function isSearchPage() {
    return SEARCH_PATH_RE.test(window.location.pathname + window.location.search);
  }

  function hasActiveCriteria() {
    return (
      state.query.trim() !== '' ||
      state.preset !== 'all' ||
      Boolean(state.from) ||
      Boolean(state.to) ||
      state.deadlineType !== 'any' ||
      state.deadlineStatus !== 'any' ||
      state.hideUnlisted ||
      state.excludeStale ||
      state.sortMode !== 'default'
    );
  }

  function countDrawerFilters() {
    let n = 0;
    if (state.from || state.to) n += 1;
    if (state.deadlineType !== 'any') n += 1;
    if (state.deadlineStatus === 'past') n += 1;
    if (state.hideUnlisted) n += 1;
    if (state.excludeStale) n += 1;
    if (state.sortMode !== 'default') n += 1;
    if (state.scope === 'page') n += 1;
    return n;
  }

  function isAllViewActive() {
    return isSearchPage() && state.scope === 'all' && hasActiveCriteria();
  }

  // ---- Dates & URLs ----
  function formatYMD(year, month, day) {
    return (
      String(year).padStart(4, '0') +
      '-' +
      String(month).padStart(2, '0') +
      '-' +
      String(day).padStart(2, '0')
    );
  }

  function todayISO() {
    const now = new Date();
    return formatYMD(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  function isValidYMD(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
    if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }

  function isoToUtcMs(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function addDaysISO(iso, days) {
    const ms = isoToUtcMs(iso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms + days * 86400000);
    return formatYMD(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  function calcDaysRemaining(iso) {
    const targetMs = isoToUtcMs(iso);
    const todayMs = isoToUtcMs(todayISO());
    if (!Number.isFinite(targetMs) || !Number.isFinite(todayMs)) return null;
    return Math.round((targetMs - todayMs) / 86400000);
  }

  function parseDateToISO(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const ms = raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : NaN;
      if (!Number.isFinite(ms)) return null;
      const d = new Date(ms);
      if (Number.isNaN(d.getTime())) return null;
      return formatYMD(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    const s = String(raw).trim();
    if (!s || /^(null|undefined|n\/a|na|tbd|tba|none|-|—)$/i.test(s)) return null;
    if (/^\d{10,13}$/.test(s)) return parseDateToISO(Number(s));

    let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      return isValidYMD(y, mo, d) ? formatYMD(y, mo, d) : null;
    }
    m = /^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/.exec(s);
    if (m) {
      const d = Number(m[1]), mo = MONTH_MAP[m[2].toLowerCase()], y = Number(m[3]);
      return mo && isValidYMD(y, mo, d) ? formatYMD(y, mo, d) : null;
    }
    m = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
    if (m) {
      const mo = MONTH_MAP[m[1].toLowerCase()], d = Number(m[2]), y = Number(m[3]);
      return mo && isValidYMD(y, mo, d) ? formatYMD(y, mo, d) : null;
    }
    m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]), y = Number(m[3]);
      if (a > 12 && isValidYMD(y, b, a)) return formatYMD(y, b, a);
      if (isValidYMD(y, a, b)) return formatYMD(y, a, b);
      if (isValidYMD(y, b, a)) return formatYMD(y, b, a);
    }
    return null;
  }

  function normalizeExternalUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || /^(null|undefined|n\/a|na|none|-)$/i.test(trimmed) || /\s/.test(trimmed)) return '';
    let candidate = trimmed;
    if (!/^https?:\/\//i.test(candidate)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return '';
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+([/?#].*)?$/i.test(candidate)) return '';
      candidate = 'https://' + candidate;
    }
    try {
      const parsed = new URL(candidate);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
    } catch {
      return '';
    }
  }

  function normalizeTitle(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[\u00a0\s]+/g, ' ')
      .replace(/[^a-z0-9 ]+/g, '')
      .trim();
  }

  function formatLocation(loc) {
    if (!loc) return '';
    if (typeof loc === 'string') return loc.trim();
    return [loc.city, loc.region, loc.country]
      .map((x) => (x ? String(x).trim() : ''))
      .filter(Boolean)
      .join(', ');
  }

  const MONTH_FULL = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  function parseYmdParts(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return null;
    const monthIdx = Number(m[2]) - 1;
    if (monthIdx < 0 || monthIdx > 11) return null;
    return { year: m[1], monthIdx, month: MONTH_FULL[monthIdx], day: Number(m[3]) };
  }

  function formatCardDate(iso) {
    const p = parseYmdParts(iso);
    return p ? `${p.day} ${p.month} ${p.year}` : String(iso || '');
  }

  function formatConfDates(startRaw, endRaw) {
    const start = parseDateToISO(startRaw) || (startRaw ? String(startRaw).trim() : '');
    const end = parseDateToISO(endRaw) || (endRaw ? String(endRaw).trim() : '');
    const sp = parseYmdParts(start);
    const ep = parseYmdParts(end);
    if (sp && ep) {
      if (start === end) return `${sp.day} ${sp.month} ${sp.year}`;
      if (sp.year === ep.year && sp.monthIdx === ep.monthIdx) {
        return `${sp.day} - ${ep.day} ${sp.month} ${sp.year}`;
      }
      if (sp.year === ep.year) {
        return `${sp.day} ${sp.month} - ${ep.day} ${ep.month} ${sp.year}`;
      }
      return `${sp.day} ${sp.month} ${sp.year} - ${ep.day} ${ep.month} ${ep.year}`;
    }
    if (sp) return `${sp.day} ${sp.month} ${sp.year}`;
    if (ep) return `${ep.day} ${ep.month} ${ep.year}`;
    return start || end || '';
  }

  function formatEventFormatLabel(fmt) {
    const v = String(fmt || '').trim().toLowerCase();
    if (v === 'hybrid') return 'Hybrid (In-person and Virtual)';
    if (v === 'virtual') return 'Virtual';
    if (v === 'in-person' || v === 'inperson') return 'In-person';
    return fmt ? String(fmt).trim() : '';
  }

  function extractDeadlinesFromDetail(eventDetail, fallbackItem) {
    const d = eventDetail || {};
    const entries = [];
    const seen = new Set();

    const pushEntry = (label, category, rawVal, priority) => {
      const iso = parseDateToISO(rawVal);
      if (!iso) return;
      const key = `${label}|${iso}`;
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ label, category, date: iso, priority });
    };

    pushEntry('Full Paper Submission', 'full_paper', d.fullPaperDeadline, 1);
    pushEntry('Paper Submission', 'full_paper', d.paperSubmissionDeadline, 1);
    pushEntry('Paper Submission', 'full_paper', d.paperDeadline, 1);
    pushEntry('Manuscript Submission', 'full_paper', d.manuscriptDeadline, 1);

    pushEntry('Call for Papers', 'general', d.callForPapers, 2);
    pushEntry('Submission Deadline', 'general', d.submissionDeadline, 2);
    pushEntry('Call for Papers', 'general', d.cfpDeadline, 2);

    pushEntry('Abstract Submission', 'abstract', d.abstractDeadline, 3);
    pushEntry('Abstract Submission', 'abstract', d.abstractSubmissionDeadline, 3);

    pushEntry('Final Paper Submission', 'final_paper', d.finalPaperDeadline, 4);
    pushEntry('Camera-Ready Submission', 'final_paper', d.cameraReadyDeadline, 4);

    const infoDates = [];
    const notifIso = parseDateToISO(d.notificationDate);
    if (notifIso) infoDates.push({ label: 'Notification', category: 'notification', date: notifIso, priority: 10 });

    entries.sort((a, b) => a.priority - b.priority || a.date.localeCompare(b.date));
    const primary = entries.length > 0 ? entries[0] : null;
    const allDates = [...entries, ...infoDates];

    const eventId = String(d.eventId != null ? d.eventId : (fallbackItem && fallbackItem.eventId) || '');
    const title = String(d.eventTitle || (fallbackItem && fallbackItem.eventTitle) || '').trim();
    const startDate = parseDateToISO(d.startDate || (fallbackItem && fallbackItem.startDate)) || '';
    const endDate = parseDateToISO(d.endDate || (fallbackItem && fallbackItem.endDate)) || '';
    const location = formatLocation(d.location || (fallbackItem && fallbackItem.location));
    const sponsors = String(d.sponsors || (fallbackItem && fallbackItem.sponsors) || '').trim();
    const about = String(d.about || (fallbackItem && fallbackItem.about) || '').trim();
    const keywords = String(d.keywords || '').replace(/^undefined/i, '').trim().slice(0, 400);
    const eventFormat = String(d.eventFormat || (fallbackItem && fallbackItem.eventFormat) || '').trim();
    const externalUrl = normalizeExternalUrl(d.url);
    const ieeeUrl = eventId ? `${DETAIL_URL_BASE}${encodeURIComponent(eventId)}` : '';

    return {
      eventId,
      title,
      startDate,
      endDate,
      confDates: formatConfDates(startDate, endDate),
      location,
      sponsors,
      about,
      keywords,
      eventFormat,
      externalUrl,
      ieeeUrl,
      primary,
      allDates,
      hasAbstract: entries.some((e) => e.category === 'abstract'),
    };
  }

  function isStaleCfp(entry) {
    const rec = entry && entry.record ? entry.record : null;
    const primary = rec && rec.primary ? rec.primary : null;
    if (!primary || !primary.date || !rec.startDate) return false;
    const today = todayISO();
    if (rec.startDate < today) return false;
    const days = calcDaysRemaining(primary.date);
    return days !== null && days < -STALE_CFP_DAYS;
  }

  // ---- Query key normalization ----
  function buildSearchBodyFromLocation() {
    const params = new URLSearchParams(window.location.search);
    const defaults = {
      q: '*',
      subsequent_q: '',
      date: 'all',
      from: '',
      to: '',
      region: 'all',
      country: 'all',
      pos: '0',
      sortorder: 'desc',
      sponsor: '',
      sponsor_type: 'all',
      state: 'all',
      field_of_interest: 'all',
      sortfield: 'relevance',
      searchmode: 'basic',
      virtualConfReadOnly: 'N',
      eventformat: '',
    };
    for (const [k, v] of Object.entries(defaults)) {
      if (!params.has(k)) params.set(k, v);
    }
    return params.toString();
  }

  function stripPagingParams(bodyStr) {
    const params = new URLSearchParams(bodyStr || '');
    params.delete('pos');
    params.delete('returnhits');
    return params;
  }

  function canonicalizeQuery(bodyStr) {
    const params = stripPagingParams(bodyStr);
    const pairs = Array.from(params.entries()).sort((a, b) =>
      a[0] !== b[0] ? a[0].localeCompare(b[0]) : a[1].localeCompare(b[1])
    );
    return {
      queryKey: new URLSearchParams(pairs).toString(),
      baseBody: params.toString(),
    };
  }

  function extractPageNumberFromBody(bodyStr) {
    const p = Number(new URLSearchParams(bodyStr || '').get('pos'));
    return Number.isInteger(p) && p >= 0 ? p : 0;
  }

  function bodyForPage(baseBody, pos) {
    const cleaned = String(baseBody || '')
      .replace(/(^|&)returnhits=[^&]*/g, '')
      .replace(/^&+|&+$/g, '');
    if (/(^|&)pos=[^&]*/.test(cleaned)) {
      return cleaned.replace(/(^|&)pos=[^&]*/, `$1pos=${pos}`);
    }
    return cleaned ? `${cleaned}&pos=${pos}` : `pos=${pos}`;
  }

  function compactSearchItem(item) {
    return {
      eventId: item.eventId,
      eventTitle: item.eventTitle || '',
      startDate: item.startDate || '',
      endDate: item.endDate || '',
      about: item.about || '',
      location: item.location || null,
      sponsors: item.sponsors || '',
      url: item.url || '',
      isvirtual: item.isvirtual || '',
      eventFormat: item.eventFormat || '',
    };
  }

  function getOrCreateQueryScan(queryKey, baseBody) {
    let scan = allQueryCache.get(queryKey);
    if (!scan) {
      scan = {
        queryKey,
        baseBody,
        totalResults: null,
        pageSize: 10,
        pagesLoaded: new Set(),
        searchErrorPages: new Set(),
        itemsById: new Map(),
        orderedIds: [],
        errorIds: new Set(),
        scanning: false,
        aborted: false,
        runToken: 0,
        indexDone: false,
        detailsDone: false,
        scanStartedAt: 0,
        scanStartChecked: 0,
        revalidatedAt: 0,
      };
      allQueryCache.set(queryKey, scan);
      // Hydrate instantaneously from persistent search index cache if available.
      const saved = diskIndexCache[queryKey];
      if (saved && Date.now() - saved.cachedAt < INDEX_CACHE_TTL_MS && Array.isArray(saved.items)) {
        scan.totalResults = saved.totalResults;
        scan.pageSize = saved.pageSize || 10;
        const pageCount = Math.max(1, Math.ceil((saved.totalResults || saved.items.length) / scan.pageSize));
        for (let p = 0; p < pageCount; p++) scan.pagesLoaded.add(p);
        for (const it of saved.items) {
          if (!it || it.eventId == null) continue;
          const id = String(it.eventId);
          if (!scan.itemsById.has(id)) {
            scan.itemsById.set(id, it);
            scan.orderedIds.push(id);
          }
          isEntryResolved(id);
        }
        scan.indexDone = true;
        scan.revalidatedAt = saved.cachedAt;
        // Mark detailsDone immediately if every item is already in the 24h detail cache.
        if (scan.orderedIds.length > 0 && scan.orderedIds.every((id) => isEntryResolved(id))) {
          scan.detailsDone = true;
        }
      }
    } else if (baseBody) {
      scan.baseBody = baseBody;
    }
    return scan;
  }

  function seedQueryScanPage(queryKey, baseBody, pos, results, totalResults, pageSize) {
    const scan = getOrCreateQueryScan(queryKey, baseBody);
    if (typeof totalResults === 'number' && Number.isFinite(totalResults) && totalResults >= 0) {
      scan.totalResults = totalResults;
    }
    if (typeof pageSize === 'number' && Number.isFinite(pageSize) && pageSize > 0) {
      scan.pageSize = pageSize;
    }
    if (Number.isInteger(pos) && pos >= 0) {
      scan.pagesLoaded.add(pos);
      scan.searchErrorPages.delete(pos);
    }
    const added = [];
    for (const item of results || []) {
      if (!item || item.eventId == null) continue;
      const id = String(item.eventId);
      if (!scan.itemsById.has(id)) {
        scan.itemsById.set(id, item);
        scan.orderedIds.push(id);
        added.push(id);
      } else {
        scan.itemsById.set(id, item);
      }
      if (!runtimeRecords.has(id)) {
        const cached = diskCache[id];
        if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS && cached.record) {
          runtimeRecords.set(id, { status: cached.status, record: cached.record, error: null });
        }
      }
    }
    return added;
  }

  function pauseQueryScan(queryKey) {
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    const scan = allQueryCache.get(queryKey);
    if (!scan) return;
    scan.aborted = true;
    scan.scanning = false;
    scan.runToken += 1;
  }

  function stripPagingRaw(bodyStr) {
    return String(bodyStr || '')
      .replace(/(^|&)(?:pos|returnhits)=[^&]*/g, '')
      .replace(/^&+|&+$/g, '')
      .replace(/&&+/g, '&');
  }

  function switchActiveQuery(bodyStr) {
    const { queryKey } = canonicalizeQuery(bodyStr);
    const rawBase = stripPagingRaw(bodyStr);
    if (activeQueryKey && activeQueryKey !== queryKey) {
      pauseQueryScan(activeQueryKey);
      state.allViewPage = 1;
    }
    activeQueryKey = queryKey;
    activeQueryBaseBody = rawBase;
    return { queryKey, baseBody: rawBase };
  }

  function ensureActiveQueryInitialized() {
    if (!activeQueryKey) {
      switchActiveQuery(buildSearchBodyFromLocation());
    }
  }

  function syncQueryFromLocation() {
    const locBody = buildSearchBodyFromLocation();
    const { queryKey } = canonicalizeQuery(locBody);
    if (activeQueryKey && activeQueryKey !== queryKey) {
      switchActiveQuery(locBody);
      schedulePrefetch(150);
    }
  }

  // ---- Storage cache (detail records + search index) ----
  function loadCache() {
    if (cacheLoaded) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([CACHE_KEY, INDEX_CACHE_KEY], (items) => {
          if (chrome.runtime.lastError) {
            cacheLoaded = true;
            resolve();
            return;
          }
          const now = Date.now();
          const rawDetails = items && items[CACHE_KEY];
          const cleanedDetails = Object.create(null);
          if (rawDetails && typeof rawDetails === 'object') {
            for (const [id, entry] of Object.entries(rawDetails)) {
              if (
                entry &&
                typeof entry === 'object' &&
                (entry.status === 'found' || entry.status === 'not_listed') &&
                typeof entry.cachedAt === 'number' &&
                now - entry.cachedAt < CACHE_TTL_MS &&
                entry.record
              ) {
                cleanedDetails[id] = entry;
              }
            }
          }
          diskCache = cleanedDetails;

          const rawIdx = items && items[INDEX_CACHE_KEY];
          const cleanedIdx = Object.create(null);
          if (rawIdx && typeof rawIdx === 'object') {
            for (const [qk, entry] of Object.entries(rawIdx)) {
              if (
                entry &&
                typeof entry === 'object' &&
                typeof entry.cachedAt === 'number' &&
                now - entry.cachedAt < INDEX_CACHE_TTL_MS &&
                Array.isArray(entry.items)
              ) {
                cleanedIdx[qk] = entry;
              }
            }
          }
          diskIndexCache = cleanedIdx;
          cacheLoaded = true;
          resolve();
        });
      } catch {
        cacheLoaded = true;
        resolve();
      }
    });
  }

  function flushIndexCacheNow(scan) {
    if (saveIndexTimer) {
      clearTimeout(saveIndexTimer);
      saveIndexTimer = null;
    }
    if (scan && scan.indexDone && scan.orderedIds.length > 0) {
      diskIndexCache[scan.queryKey] = {
        cachedAt: Date.now(),
        totalResults: scan.totalResults != null ? scan.totalResults : scan.orderedIds.length,
        pageSize: scan.pageSize || 10,
        items: scan.orderedIds.map((id) => compactSearchItem(scan.itemsById.get(id))),
      };
      scan.revalidatedAt = Date.now();
    }
    const now = Date.now();
    const entries = Object.entries(diskIndexCache).filter(
      ([, v]) => v && typeof v.cachedAt === 'number' && now - v.cachedAt < INDEX_CACHE_TTL_MS
    );
    entries.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
    const trimmed = Object.create(null);
    for (let i = 0; i < Math.min(entries.length, MAX_INDEX_QUERIES); i++) {
      trimmed[entries[i][0]] = entries[i][1];
    }
    diskIndexCache = trimmed;
    try {
      chrome.storage.local.set({ [INDEX_CACHE_KEY]: diskIndexCache }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Context invalidated after reload.
    }
  }

  function scheduleIndexSave(scan) {
    if (saveIndexTimer) return;
    saveIndexTimer = setTimeout(() => flushIndexCacheNow(scan), 400);
  }

  function flushCacheNow() {
    if (saveCacheTimer) {
      clearTimeout(saveCacheTimer);
      saveCacheTimer = null;
    }
    const now = Date.now();
    const entries = Object.entries(diskCache).filter(
      ([, v]) => v && typeof v.cachedAt === 'number' && now - v.cachedAt < CACHE_TTL_MS
    );
    entries.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
    const trimmed = Object.create(null);
    for (let i = 0; i < Math.min(entries.length, MAX_CACHE_ENTRIES); i++) {
      trimmed[entries[i][0]] = entries[i][1];
    }
    diskCache = trimmed;
    try {
      chrome.storage.local.set({ [CACHE_KEY]: diskCache }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Context invalidated after reload.
    }
  }

  function scheduleCacheSave() {
    if (saveCacheTimer) return;
    saveCacheTimer = setTimeout(flushCacheNow, 450);
  }

  function clearAllCache() {
    for (const scan of allQueryCache.values()) {
      scan.aborted = true;
      scan.scanning = false;
      scan.runToken += 1;
    }
    allQueryCache.clear();
    diskCache = Object.create(null);
    diskIndexCache = Object.create(null);
    runtimeRecords.clear();
    nativeInFlightIds.clear();
    nativeQueue.length = 0;
    nativeScanGeneration += 1;
    currentPageSetIds = [];
    state.allViewPage = 1;
    try {
      chrome.storage.local.remove([CACHE_KEY, INDEX_CACHE_KEY], () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore invalidated context.
    }
  }

  function storeResolvedDetail(eventId, eventDetail, fallbackItem) {
    const id = String(eventId);
    const record = extractDeadlinesFromDetail(eventDetail, fallbackItem);
    const status = record.primary ? 'found' : 'not_listed';
    const entry = { status, cachedAt: Date.now(), record };
    diskCache[id] = entry;
    runtimeRecords.set(id, { status, record, error: null });
    scheduleCacheSave();
    return entry;
  }

  function isEntryResolved(id) {
    const existing = runtimeRecords.get(id);
    if (existing && (existing.status === 'found' || existing.status === 'not_listed')) return true;
    const cached = diskCache[id];
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS && cached.record) {
      runtimeRecords.set(id, { status: cached.status, record: cached.record, error: null });
      return true;
    }
    return false;
  }

  // ---- Background messaging with direct fetch fallback ----
  function sendRuntimeMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function fetchDetailData(eventId) {
    try {
      const resp = await sendRuntimeMessage({ type: 'FETCH_DETAIL', eventId: String(eventId) });
      if (resp && typeof resp.ok === 'boolean') return resp;
    } catch {
      // Direct CORS fallback.
    }
    const res = await fetch(
      `https://conference-api.ieee.org/public/details?id=${encodeURIComponent(String(eventId))}`,
      { method: 'GET', headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const json = await res.json();
    const detail = json && json.entity && json.entity.eventDetail;
    if (!detail || typeof detail !== 'object') {
      return { ok: false, status: res.status, error: 'Missing eventDetail' };
    }
    return { ok: true, status: res.status, eventDetail: detail };
  }

  async function fetchSearchPage(body) {
    try {
      const resp = await sendRuntimeMessage({ type: 'FETCH_SEARCH', body });
      if (resp && typeof resp.ok === 'boolean') return resp;
    } catch {
      // Direct CORS fallback.
    }
    const res = await fetch('https://conference-api.ieee.org/public/searchfacet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const json = await res.json();
    const entity = json && json.entity;
    if (!entity || !Array.isArray(entity.results)) {
      return { ok: false, status: res.status, error: 'Missing search results' };
    }
    return {
      ok: true,
      status: res.status,
      results: entity.results,
      totalResults: entity.totalResults,
      returnOffset: entity.returnOffset,
      pageSize: entity.pageSize,
    };
  }

  async function fetchFallbackSearchResults() {
    const body = buildSearchBodyFromLocation();
    const fallbackKey = window.location.href;
    if (lastFallbackKey === fallbackKey) return;
    lastFallbackKey = fallbackKey;

    try {
      const data = await fetchSearchPage(body);
      if (data && data.ok && Array.isArray(data.results) && isSearchPage()) {
        if (latestSearchUrl !== window.location.href) {
          latestSearchResults = data.results;
          latestSearchUrl = window.location.href;
          const { queryKey, baseBody } = switchActiveQuery(body);
          seedQueryScanPage(queryKey, baseBody, extractPageNumberFromBody(body), data.results, data.totalResults, data.pageSize);
          scheduleSync();
        }
      }
    } catch {
      lastFallbackKey = '';
    }
  }

  // ---- Shared filter & sort engine ----
  function getActiveDateBounds() {
    const today = todayISO();
    if (state.preset === 'upcoming') return { min: today, max: '' };
    if (state.preset === '14d') return { min: today, max: addDaysISO(today, 14) };
    if (state.preset === '30d') return { min: today, max: addDaysISO(today, 30) };
    if (state.preset === '60d') return { min: today, max: addDaysISO(today, 60) };
    if (state.preset === '90d') return { min: today, max: addDaysISO(today, 90) };
    if (state.preset === 'past') return { min: '', max: addDaysISO(today, -1) };
    return { min: state.from || '', max: state.to || '' };
  }

  function matchesInstantSearch(entry, fallbackItem, fallbackTitle) {
    const q = state.query.trim().toLowerCase();
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;

    const rec = entry && entry.record ? entry.record : null;
    const haystack = [
      rec ? rec.eventId : fallbackItem && fallbackItem.eventId,
      rec ? rec.title : fallbackItem && fallbackItem.eventTitle,
      fallbackTitle,
      rec ? rec.location : fallbackItem && formatLocation(fallbackItem.location),
      rec ? rec.sponsors : fallbackItem && fallbackItem.sponsors,
      rec ? rec.about : fallbackItem && fallbackItem.about,
      rec ? rec.keywords : '',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    return tokens.every((tok) => haystack.includes(tok));
  }

  function recordMatchesFilters(entry, fallbackItem, fallbackTitle) {
    const status = entry ? entry.status : 'checking';
    const rec = entry ? entry.record : null;
    const primary = rec && rec.primary ? rec.primary : null;

    if (!matchesInstantSearch(entry, fallbackItem, fallbackTitle)) {
      return false;
    }

    if (state.hideUnlisted && status === 'not_listed') {
      return false;
    }

    if (state.excludeStale && isStaleCfp(entry)) {
      return false;
    }

    if (state.deadlineType === 'paper') {
      if (!primary || (primary.category !== 'full_paper' && primary.category !== 'general')) {
        return false;
      }
    } else if (state.deadlineType === 'abstract') {
      if (!rec || !rec.hasAbstract) {
        return false;
      }
    }

    if (state.deadlineStatus !== 'any') {
      if (!primary || !primary.date) return false;
      const days = calcDaysRemaining(primary.date);
      if (days === null) return false;
      if (state.deadlineStatus === 'open' && days < 0) return false;
      if (state.deadlineStatus === 'soon' && (days < 0 || days > 14)) return false;
      if (state.deadlineStatus === 'past' && days >= 0) return false;
    }

    const { min, max } = getActiveDateBounds();
    if (min || max) {
      if (!primary || !primary.date) return false;
      if (min && primary.date < min) return false;
      if (max && primary.date > max) return false;
    }

    return true;
  }

  function getSortDate(entry) {
    return entry && entry.record && entry.record.primary ? entry.record.primary.date : '';
  }

  function getConfStartDate(entry, item) {
    return (entry && entry.record && entry.record.startDate) || (item && parseDateToISO(item.startDate)) || '';
  }

  function getTitleForSort(entry, item, fallbackTitle) {
    return String(
      (entry && entry.record && entry.record.title) || (item && item.eventTitle) || fallbackTitle || ''
    ).toLowerCase();
  }

  function compareItems(entryA, itemA, titleA, origIdxA, entryB, itemB, titleB, origIdxB) {
    if (state.sortMode === 'default') return origIdxA - origIdxB;

    if (state.sortMode === 'soonest' || state.sortMode === 'latest') {
      const dA = getSortDate(entryA);
      const dB = getSortDate(entryB);
      const gA = dA ? 0 : 1;
      const gB = dB ? 0 : 1;
      if (gA !== gB) return gA - gB;
      if (gA === 0 && dA !== dB) {
        return state.sortMode === 'soonest' ? dA.localeCompare(dB) : dB.localeCompare(dA);
      }
      return origIdxA - origIdxB;
    }

    if (state.sortMode === 'conf_date') {
      const sA = getConfStartDate(entryA, itemA);
      const sB = getConfStartDate(entryB, itemB);
      const gA = sA ? 0 : 1;
      const gB = sB ? 0 : 1;
      if (gA !== gB) return gA - gB;
      if (gA === 0 && sA !== sB) return sA.localeCompare(sB);
      return origIdxA - origIdxB;
    }

    if (state.sortMode === 'title') {
      const tA = getTitleForSort(entryA, itemA, titleA);
      const tB = getTitleForSort(entryB, itemB, titleB);
      if (tA !== tB) return tA.localeCompare(tB);
      return origIdxA - origIdxB;
    }

    return origIdxA - origIdxB;
  }

  function getScanStats(scan) {
    if (!scan) {
      return { totalResults: 0, indexedCount: 0, checkedCount: 0, foundCount: 0, notListedCount: 0, errorCount: 0, searchErrorCount: 0 };
    }
    let checkedCount = 0;
    let foundCount = 0;
    let notListedCount = 0;
    let errorCount = 0;
    for (const id of scan.orderedIds) {
      const entry = runtimeRecords.get(id);
      if (!entry || entry.status === 'checking') continue;
      if (entry.status === 'found') {
        checkedCount += 1;
        foundCount += 1;
      } else if (entry.status === 'not_listed') {
        checkedCount += 1;
        notListedCount += 1;
      } else if (entry.status === 'error') {
        errorCount += 1;
      }
    }
    return {
      totalResults: scan.totalResults != null ? scan.totalResults : scan.orderedIds.length,
      indexedCount: scan.orderedIds.length,
      checkedCount,
      foundCount,
      notListedCount,
      errorCount,
      searchErrorCount: scan.searchErrorPages.size,
    };
  }

  function getFilteredAndSortedAllItems(scan) {
    if (!scan) return [];
    const results = [];
    for (let i = 0; i < scan.orderedIds.length; i++) {
      const id = scan.orderedIds[i];
      const item = scan.itemsById.get(id);
      const entry = runtimeRecords.get(id) || null;
      if (!entry || entry.status === 'checking') continue;
      if (
        entry.status === 'error' &&
        (state.preset !== 'all' || state.from || state.to || state.deadlineType !== 'any' || state.deadlineStatus !== 'any' || state.excludeStale)
      ) {
        continue;
      }
      if (!recordMatchesFilters(entry, item, '')) continue;
      results.push({ id, item, entry, origIdx: i });
    }
    results.sort((a, b) =>
      compareItems(a.entry, a.item, '', a.origIdx, b.entry, b.item, '', b.origIdx)
    );
    return results;
  }

  // ---- Pipelined full-list scanner ----
  function scheduleAllViewRender(immediate = false) {
    if (immediate) {
      if (allRenderTimer) {
        clearTimeout(allRenderTimer);
        allRenderTimer = null;
      }
      if (isSearchPage()) refreshCurrentView();
      return;
    }
    if (allRenderTimer) return;
    allRenderTimer = setTimeout(() => {
      allRenderTimer = null;
      if (isSearchPage()) refreshCurrentView();
    }, ALL_RENDER_THROTTLE_MS);
  }

  function schedulePrefetch(delayMs = PREFETCH_DELAY_MS) {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    if (!extensionEnabled) return;
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (!extensionEnabled || !isSearchPage() || state.scope !== 'all') return;
      ensureActiveQueryInitialized();
      const scan = getOrCreateQueryScan(activeQueryKey, activeQueryBaseBody);
      if (scan.scanning || scan.detailsDone || scan.aborted) return;
      startFullScan(activeQueryKey, { background: true });
    }, delayMs);
  }

  function formatEtaText(scan, stats) {
    if (!scan || !scan.scanning || !scan.scanStartedAt || !stats.totalResults) return '';
    const elapsedSec = (Date.now() - scan.scanStartedAt) / 1000;
    const doneNow = stats.checkedCount - (scan.scanStartChecked || 0);
    if (elapsedSec < 0.8 || doneNow < 6) return '';
    const rate = doneNow / elapsedSec;
    const remaining = Math.max(0, stats.totalResults - stats.checkedCount);
    if (remaining === 0 || rate <= 0) return '';
    const etaSec = Math.ceil(remaining / rate);
    return etaSec <= 60 ? `~${etaSec}s left` : `~${Math.ceil(etaSec / 60)}m left`;
  }

  async function startFullScan(queryKey, options = {}) {
    await loadCache();
    if (!extensionEnabled) return;
    const isBackground = Boolean(options.background);
    if (!isSearchPage()) return;
    if (!isBackground && !isAllViewActive()) return;
    if (isBackground && state.scope !== 'all') return;

    const retryErrorsOnly = Boolean(options.retryErrorsOnly);
    const baseBody = activeQueryBaseBody || stripPagingRaw(buildSearchBodyFromLocation());
    const scan = getOrCreateQueryScan(queryKey, baseBody);
    if (scan.scanning) return;

    if (latestSearchResults.length && scan.orderedIds.length === 0) {
      seedQueryScanPage(queryKey, scan.baseBody, extractPageNumberFromBody(buildSearchBodyFromLocation()), latestSearchResults, scan.totalResults, scan.pageSize);
    }

    if (retryErrorsOnly) {
      for (const id of Array.from(scan.errorIds)) {
        runtimeRecords.delete(id);
      }
      scan.errorIds.clear();
    }

    // Check stale-while-revalidate when index was hydrated from persistent cache.
    if (scan.indexDone && scan.revalidatedAt && Date.now() - scan.revalidatedAt > INDEX_REVALIDATE_AFTER_MS) {
      fetchSearchPage(bodyForPage(scan.baseBody, 0)).then((chk) => {
        if (chk && chk.ok && typeof chk.totalResults === 'number' && chk.totalResults !== scan.totalResults) {
          scan.indexDone = false;
          scan.detailsDone = false;
          scan.pagesLoaded.clear();
          scan.totalResults = chk.totalResults;
          seedQueryScanPage(queryKey, scan.baseBody, 0, chk.results, chk.totalResults, chk.pageSize);
          if (activeQueryKey === queryKey && !scan.scanning && !scan.aborted) {
            startFullScan(queryKey, { background: !isAllViewActive() });
          }
        }
      }).catch(() => {});
    }

    const token = (scan.runToken += 1);
    scan.aborted = false;
    scan.scanning = true;
    scan.scanStartedAt = Date.now();
    scan.scanStartChecked = getScanStats(scan).checkedCount;

    const isAlive = () =>
      extensionEnabled &&
      !scan.aborted &&
      scan.runToken === token &&
      activeQueryKey === queryKey &&
      isSearchPage() &&
      state.scope === 'all';

    if (isAllViewActive()) scheduleAllViewRender(true);
    else refreshNativeView();

    try {
      if (scan.totalResults === null || !scan.pagesLoaded.has(0)) {
        const p0 = await fetchSearchPage(bodyForPage(scan.baseBody, 0));
        if (!isAlive()) return;
        if (p0 && p0.ok && Array.isArray(p0.results)) {
          seedQueryScanPage(queryKey, scan.baseBody, 0, p0.results, p0.totalResults, p0.pageSize);
          scheduleAllViewRender();
        } else {
          scan.searchErrorPages.add(0);
          scan.scanning = false;
          scheduleAllViewRender(true);
          return;
        }
      }

      const totalPages = Math.max(1, Math.ceil((scan.totalResults || 0) / (scan.pageSize || 10)));
      const pagesToFetch = [];
      for (let pos = 0; pos < totalPages; pos++) {
        if (!scan.pagesLoaded.has(pos)) pagesToFetch.push(pos);
      }

      // Priority queues: fetch upcoming conferences (startDate >= today) FIRST so open deadlines appear almost instantly.
      const today = todayISO();
      const priorityQueue = [];
      const fallbackQueue = [];
      const queuedIds = new Set();
      const enqueueDetailId = (id) => {
        if (queuedIds.has(id) || isEntryResolved(id)) return;
        queuedIds.add(id);
        const item = scan.itemsById.get(id);
        const startIso = item && parseDateToISO(item.startDate);
        if (startIso && startIso >= today) {
          priorityQueue.push(id);
        } else {
          fallbackQueue.push(id);
        }
      };

      for (const id of scan.orderedIds) enqueueDetailId(id);

      let searchDone = pagesToFetch.length === 0;
      let wakeWaiters = [];
      const notifyWorkers = () => {
        const list = wakeWaiters;
        wakeWaiters = [];
        for (const fn of list) fn();
      };
      const waitForWork = () => new Promise((resolve) => wakeWaiters.push(resolve));

      const searchPromise = (async () => {
        let nextIdx = 0;
        const worker = async () => {
          while (isAlive()) {
            const idx = nextIdx++;
            if (idx >= pagesToFetch.length) return;
            const pos = pagesToFetch[idx];
            const resp = await fetchSearchPage(bodyForPage(scan.baseBody, pos));
            if (!isAlive()) return;
            if (resp && resp.ok && Array.isArray(resp.results)) {
              const added = seedQueryScanPage(queryKey, scan.baseBody, pos, resp.results, resp.totalResults, resp.pageSize);
              for (const id of added) enqueueDetailId(id);
              notifyWorkers();
              scheduleAllViewRender();
            } else {
              scan.searchErrorPages.add(pos);
              scheduleAllViewRender();
            }
          }
        };
        const workers = [];
        for (let i = 0; i < Math.min(FULL_SEARCH_CONCURRENCY, Math.max(1, pagesToFetch.length)); i++) {
          workers.push(worker());
        }
        await Promise.all(workers);
        searchDone = true;
        scan.indexDone = scan.searchErrorPages.size === 0 && scan.pagesLoaded.size >= totalPages;
        if (scan.indexDone) scheduleIndexSave(scan);
        notifyWorkers();
      })();

      const detailPromise = (async () => {
        const worker = async () => {
          while (isAlive()) {
            let id = null;
            if (priorityQueue.length > 0) id = priorityQueue.shift();
            else if (fallbackQueue.length > 0) id = fallbackQueue.shift();
            else {
              if (searchDone) return;
              await waitForWork();
              continue;
            }
            if (!id || isEntryResolved(id)) continue;
            if (!runtimeRecords.has(id)) {
              runtimeRecords.set(id, { status: 'checking', record: null, error: null });
            }
            const fallbackItem = scan.itemsById.get(id) || null;
            try {
              const resp = await fetchDetailData(id);
              if (resp && resp.ok && resp.eventDetail) {
                storeResolvedDetail(id, resp.eventDetail, fallbackItem);
                scan.errorIds.delete(id);
              } else {
                runtimeRecords.set(id, { status: 'error', record: null, error: (resp && resp.error) || 'Request failed' });
                scan.errorIds.add(id);
              }
            } catch (err) {
              runtimeRecords.set(id, { status: 'error', record: null, error: String((err && err.message) || err || 'Network error') });
              scan.errorIds.add(id);
            }
            if (isAlive()) scheduleAllViewRender();
          }
        };
        const workers = [];
        for (let i = 0; i < FULL_DETAIL_CONCURRENCY; i++) workers.push(worker());
        await Promise.all(workers);
      })();

      await Promise.all([searchPromise, detailPromise]);

      if (!isAlive()) return;
      scan.detailsDone = scan.indexDone && scan.errorIds.size === 0;
      flushCacheNow();
      if (scan.indexDone) flushIndexCacheNow(scan);
    } finally {
      if (scan.runToken === token) {
        scan.scanning = false;
        scheduleAllViewRender(true);
      }
    }
  }

  // ---- Native page concurrency queue ----
  function enqueueNativeDetailFetch(eventId, searchItem, gen, force = false) {
    const id = String(eventId);
    if (!/^\d+$/.test(id)) return;
    if (!force && isEntryResolved(id)) return;
    if (nativeInFlightIds.has(id) || nativeQueue.some((j) => j.eventId === id)) return;
    if (!runtimeRecords.has(id) || force) {
      runtimeRecords.set(id, { status: 'checking', record: null, error: null });
    }
    nativeQueue.push({ eventId: id, searchItem, gen });
    pumpNativeQueue();
  }

  function pumpNativeQueue() {
    while (extensionEnabled && nativeActiveRequests < NATIVE_DETAIL_CONCURRENCY && nativeQueue.length > 0) {
      const job = nativeQueue.shift();
      if (job.gen !== nativeScanGeneration || nativeInFlightIds.has(job.eventId)) continue;
      nativeActiveRequests += 1;
      nativeInFlightIds.add(job.eventId);

      fetchDetailData(job.eventId)
        .then((resp) => {
          if (resp && resp.ok && resp.eventDetail) {
            storeResolvedDetail(job.eventId, resp.eventDetail, job.searchItem);
          } else {
            runtimeRecords.set(job.eventId, { status: 'error', record: null, error: (resp && resp.error) || 'Request failed' });
          }
        })
        .catch((err) => {
          runtimeRecords.set(job.eventId, { status: 'error', record: null, error: String((err && err.message) || err || 'Network error') });
        })
        .finally(() => {
          nativeActiveRequests -= 1;
          nativeInFlightIds.delete(job.eventId);
          if (extensionEnabled && isSearchPage() && !isAllViewActive()) refreshNativeView();
          pumpNativeQueue();
        });
    }
  }

  // ---- DOM helpers ----
  function getResultsSection() {
    return document.querySelector('section#searchresult');
  }

  function getCardElements() {
    const sec = getResultsSection();
    if (!sec) return [];
    return Array.from(sec.children).filter((el) => el.classList && el.classList.contains('conference-item'));
  }

  function getCardTitleText(card) {
    const h4 = card.querySelector('.item-title h4');
    if (h4) return (h4.textContent || '').trim();
    const titleEl = card.querySelector('.item-title');
    return titleEl ? (titleEl.textContent || '').trim() : '';
  }

  function getCardDateText(card) {
    const el = card.querySelector('.item-date');
    return el ? (el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() : '';
  }

  function makeSvg(className, pathD) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', className);
    for (const d of Array.isArray(pathD) ? pathD : [pathD]) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function makeButton(label, className, attrs = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    if (label) btn.textContent = label;
    for (const [k, v] of Object.entries(attrs)) btn.setAttribute(k, v);
    return btn;
  }

  function setNativeVisibility(hidden) {
    const sec = getResultsSection();
    if (sec) sec.classList.toggle('ieee-df-native-hidden', hidden);
    for (const p of document.querySelectorAll('pagination-controls')) {
      p.classList.toggle('ieee-df-native-hidden', hidden);
    }
    const empty = document.getElementById('ieee-df-empty');
    if (empty && hidden) empty.remove();
  }

  // ---- State transitions ----
  function resetAllFilters() {
    state.query = '';
    state.preset = 'all';
    state.from = '';
    state.to = '';
    state.deadlineType = 'any';
    state.deadlineStatus = 'any';
    state.hideUnlisted = false;
    state.excludeStale = false;
    state.sortMode = 'default';
    state.allViewPage = 1;
    if (activeQueryKey) pauseQueryScan(activeQueryKey);
    syncControlsFromState();
    refreshNativeView();
  }

  function onFilterCriteriaChanged() {
    state.allViewPage = 1;
    syncQueryFromLocation();
    syncControlsFromState();
    if (isAllViewActive()) {
      ensureActiveQueryInitialized();
      startFullScan(activeQueryKey);
      refreshAllResultsView();
    } else {
      if (activeQueryKey && !hasActiveCriteria()) {
        pauseQueryScan(activeQueryKey);
      }
      refreshNativeView();
    }
  }

  function applyPreset(presetId) {
    state.preset = presetId;
    state.from = '';
    state.to = '';
    if (presetId === 'all') state.deadlineStatus = 'any';
    else if (presetId === '14d') state.deadlineStatus = 'soon';
    else if (presetId === 'past') state.deadlineStatus = 'past';
    else state.deadlineStatus = 'open';
    onFilterCriteriaChanged();
  }

  // ---- Unified filter panel UI ----
  function ensureToolbar() {
    const section = getResultsSection();
    if (!section || !section.parentElement) return null;
    const hostParent = section.parentElement;

    let bar = document.getElementById('ieee-df-bar');
    if (bar && bar.parentElement === hostParent && bar.nextElementSibling === section) {
      return bar;
    }
    if (bar && bar.parentElement) bar.remove();

    bar = document.createElement('div');
    bar.id = 'ieee-df-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Conference deadline search and filters');

    // Primary bar: logo + instant search + countdown chips + Filters toggle + Export CSV
    const mainRow = document.createElement('div');
    mainRow.className = 'ieee-df-main-row';

    const logoWrap = document.createElement('span');
    logoWrap.className = 'ieee-df-logo';
    logoWrap.title = 'IEEE Conference Deadline Finder';
    logoWrap.setAttribute('aria-hidden', 'true');
    const logoSvg = document.createElementNS(SVG_NS, 'svg');
    logoSvg.setAttribute('viewBox', '0 0 32 32');
    const lBg = document.createElementNS(SVG_NS, 'rect');
    lBg.setAttribute('x', '1'); lBg.setAttribute('y', '1'); lBg.setAttribute('width', '30'); lBg.setAttribute('height', '30'); lBg.setAttribute('rx', '7'); lBg.setAttribute('fill', '#00629b');
    logoSvg.appendChild(lBg);
    for (const rx of ['9.5', '19.5']) {
      const ring = document.createElementNS(SVG_NS, 'rect');
      ring.setAttribute('x', rx); ring.setAttribute('y', '5'); ring.setAttribute('width', '3'); ring.setAttribute('height', '5'); ring.setAttribute('rx', '1.5'); ring.setAttribute('fill', '#ffffff');
      logoSvg.appendChild(ring);
    }
    const lCard = document.createElementNS(SVG_NS, 'rect');
    lCard.setAttribute('x', '6'); lCard.setAttribute('y', '8'); lCard.setAttribute('width', '20'); lCard.setAttribute('height', '18'); lCard.setAttribute('rx', '3'); lCard.setAttribute('fill', '#ffffff');
    logoSvg.appendChild(lCard);
    const lBand = document.createElementNS(SVG_NS, 'path');
    lBand.setAttribute('d', 'M9 8h14a3 3 0 0 1 3 3v2H6v-2a3 3 0 0 1 3-3z'); lBand.setAttribute('fill', '#38bdf8');
    logoSvg.appendChild(lBand);
    for (const [ly, lw] of [['16', '9'], ['20', '6.5']]) {
      const ln = document.createElementNS(SVG_NS, 'rect');
      ln.setAttribute('x', '9'); ln.setAttribute('y', ly); ln.setAttribute('width', lw); ln.setAttribute('height', '2.2'); ln.setAttribute('rx', '1.1'); ln.setAttribute('fill', '#bae6fd');
      logoSvg.appendChild(ln);
    }
    const lCut = document.createElementNS(SVG_NS, 'circle');
    lCut.setAttribute('cx', '23'); lCut.setAttribute('cy', '22.5'); lCut.setAttribute('r', '5.8'); lCut.setAttribute('fill', '#ffffff');
    logoSvg.appendChild(lCut);
    const lDot = document.createElementNS(SVG_NS, 'circle');
    lDot.setAttribute('cx', '23'); lDot.setAttribute('cy', '22.5'); lDot.setAttribute('r', '4.2'); lDot.setAttribute('fill', '#22c55e');
    logoSvg.appendChild(lDot);
    logoWrap.appendChild(logoSvg);
    mainRow.appendChild(logoWrap);

    const searchWrap = document.createElement('div');
    searchWrap.className = 'ieee-df-search-wrap';
    searchWrap.appendChild(makeSvg('ieee-df-search-icon', ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.35-4.35']));

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.id = 'ieee-df-search';
    searchInput.className = 'ieee-df-search-input';
    searchInput.placeholder = 'Filter title, topic, city, sponsor...';
    searchInput.autocomplete = 'off';
    searchInput.addEventListener('input', () => {
      state.query = searchInput.value;
      const clearBtn = document.getElementById('ieee-df-search-clear');
      if (clearBtn) clearBtn.classList.toggle('ieee-df-hidden-ctrl', !state.query);
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        onFilterCriteriaChanged();
      }, SEARCH_DEBOUNCE_MS);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.query) {
          state.query = '';
          searchInput.value = '';
          onFilterCriteriaChanged();
        } else if (state.drawerOpen) {
          state.drawerOpen = false;
          syncControlsFromState();
        }
      }
    });
    searchWrap.appendChild(searchInput);

    const searchClear = makeButton('×', 'ieee-df-search-clear ieee-df-hidden-ctrl', {
      id: 'ieee-df-search-clear',
      'aria-label': 'Clear search',
    });
    searchClear.addEventListener('click', () => {
      state.query = '';
      searchInput.value = '';
      searchInput.focus();
      onFilterCriteriaChanged();
    });
    searchWrap.appendChild(searchClear);
    mainRow.appendChild(searchWrap);

    const presetsWrap = document.createElement('div');
    presetsWrap.className = 'ieee-df-presets';
    for (const p of [
      { id: 'all', label: 'All' },
      { id: 'upcoming', label: 'Open' },
      { id: '14d', label: '≤ 14d' },
      { id: '30d', label: '≤ 30d' },
      { id: '60d', label: '≤ 60d' },
      { id: '90d', label: '≤ 90d' },
    ]) {
      const btn = makeButton(p.label, 'ieee-df-chip-btn', { 'data-preset': p.id });
      btn.addEventListener('click', () => applyPreset(p.id));
      presetsWrap.appendChild(btn);
    }
    mainRow.appendChild(presetsWrap);

    const actions = document.createElement('div');
    actions.className = 'ieee-df-main-actions';

    const filtersToggle = makeButton('', 'ieee-df-btn', {
      id: 'ieee-df-filters-toggle',
      'aria-expanded': 'false',
      'aria-controls': 'ieee-df-drawer',
    });
    filtersToggle.appendChild(
      makeSvg('ieee-df-btn-icon', [
        'M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3',
        'M1 14h6', 'M9 8h6', 'M17 16h6',
      ])
    );
    const ftText = document.createElement('span');
    ftText.textContent = 'Filters';
    filtersToggle.appendChild(ftText);
    const ftBadge = document.createElement('span');
    ftBadge.id = 'ieee-df-filters-count';
    ftBadge.className = 'ieee-df-count-badge ieee-df-hidden-ctrl';
    ftBadge.textContent = '0';
    filtersToggle.appendChild(ftBadge);
    filtersToggle.appendChild(makeSvg('ieee-df-chevron', 'm6 9 6 6 6-6'));
    filtersToggle.addEventListener('click', () => {
      state.drawerOpen = !state.drawerOpen;
      syncControlsFromState();
    });

    const exportBtn = makeButton('', 'ieee-df-btn ieee-df-btn-primary', { id: 'ieee-df-export' });
    exportBtn.appendChild(makeSvg('ieee-df-btn-icon', ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3']));
    const expLabel = document.createElement('span');
    expLabel.id = 'ieee-df-export-label';
    expLabel.textContent = 'Export CSV';
    exportBtn.appendChild(expLabel);
    exportBtn.addEventListener('click', exportCsv);

    actions.appendChild(filtersToggle);
    actions.appendChild(exportBtn);
    mainRow.appendChild(actions);
    bar.appendChild(mainRow);

    // Collapsible Advanced Filter Drawer
    const drawer = document.createElement('div');
    drawer.id = 'ieee-df-drawer';
    drawer.className = 'ieee-df-hidden-ctrl';

    const grid = document.createElement('div');
    grid.className = 'ieee-df-drawer-grid';

    // Col 1: Deadline window
    const col1 = document.createElement('div');
    col1.className = 'ieee-df-drawer-col';
    const t1 = document.createElement('div');
    t1.className = 'ieee-df-col-title';
    t1.textContent = 'Deadline Window';
    col1.appendChild(t1);

    const datePair = document.createElement('div');
    datePair.className = 'ieee-df-date-pair';

    const fromField = document.createElement('label');
    fromField.className = 'ieee-df-field';
    fromField.textContent = 'From';
    const fromInput = document.createElement('input');
    fromInput.type = 'date';
    fromInput.id = 'ieee-df-from';
    fromInput.className = 'ieee-df-input';
    fromInput.addEventListener('change', () => {
      state.from = fromInput.value || '';
      state.deadlineStatus = 'any';
      state.preset = state.from || state.to ? 'custom' : 'all';
      onFilterCriteriaChanged();
    });
    fromField.appendChild(fromInput);

    const toField = document.createElement('label');
    toField.className = 'ieee-df-field';
    toField.textContent = 'To';
    const toInput = document.createElement('input');
    toInput.type = 'date';
    toInput.id = 'ieee-df-to';
    toInput.className = 'ieee-df-input';
    toInput.addEventListener('change', () => {
      state.to = toInput.value || '';
      state.deadlineStatus = 'any';
      state.preset = state.from || state.to ? 'custom' : 'all';
      onFilterCriteriaChanged();
    });
    toField.appendChild(toInput);

    datePair.appendChild(fromField);
    datePair.appendChild(toField);
    col1.appendChild(datePair);

    const typeField = document.createElement('label');
    typeField.className = 'ieee-df-field';
    typeField.textContent = 'Deadline Type';
    const typeSelect = document.createElement('select');
    typeSelect.id = 'ieee-df-type';
    typeSelect.className = 'ieee-df-select';
    for (const opt of [
      { value: 'any', text: 'Any Deadline' },
      { value: 'paper', text: 'Full / Paper Submission' },
      { value: 'abstract', text: 'Abstract Only' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      typeSelect.appendChild(o);
    }
    typeSelect.addEventListener('change', () => {
      state.deadlineType = typeSelect.value;
      onFilterCriteriaChanged();
    });
    typeField.appendChild(typeSelect);
    col1.appendChild(typeField);
    grid.appendChild(col1);

    // Col 2: Hygiene & Status
    const col2 = document.createElement('div');
    col2.className = 'ieee-df-drawer-col';
    const t2 = document.createElement('div');
    t2.className = 'ieee-df-col-title';
    t2.textContent = 'Hygiene & Status';
    col2.appendChild(t2);

    const statusField = document.createElement('label');
    statusField.className = 'ieee-df-field';
    statusField.textContent = 'Deadline Status';
    const statusSelect = document.createElement('select');
    statusSelect.id = 'ieee-df-status-filter';
    statusSelect.className = 'ieee-df-select';
    for (const opt of [
      { value: 'any', text: 'Any Status' },
      { value: 'open', text: 'Open Only (Future)' },
      { value: 'soon', text: 'Closing Soon (0–14d)' },
      { value: 'past', text: 'Past Only' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      statusSelect.appendChild(o);
    }
    statusSelect.addEventListener('change', () => {
      state.deadlineStatus = statusSelect.value;
      state.from = '';
      state.to = '';
      if (state.deadlineStatus === 'any') state.preset = 'all';
      else if (state.deadlineStatus === 'open') state.preset = 'upcoming';
      else if (state.deadlineStatus === 'soon') state.preset = '14d';
      else if (state.deadlineStatus === 'past') state.preset = 'past';
      onFilterCriteriaChanged();
    });
    statusField.appendChild(statusSelect);
    col2.appendChild(statusField);

    const hideLabel = document.createElement('label');
    hideLabel.className = 'ieee-df-check';
    const hideInput = document.createElement('input');
    hideInput.type = 'checkbox';
    hideInput.id = 'ieee-df-hide-unlisted';
    hideInput.addEventListener('change', () => {
      state.hideUnlisted = hideInput.checked;
      onFilterCriteriaChanged();
    });
    const hideText = document.createElement('span');
    hideText.textContent = 'Hide unlisted deadlines';
    hideLabel.appendChild(hideInput);
    hideLabel.appendChild(hideText);
    col2.appendChild(hideLabel);

    const staleLabel = document.createElement('label');
    staleLabel.className = 'ieee-df-check';
    const staleInput = document.createElement('input');
    staleInput.type = 'checkbox';
    staleInput.id = 'ieee-df-exclude-stale';
    staleInput.addEventListener('change', () => {
      state.excludeStale = staleInput.checked;
      onFilterCriteriaChanged();
    });
    const staleText = document.createElement('span');
    staleText.textContent = 'Exclude stale CFPs (> 1 yr old)';
    staleLabel.appendChild(staleInput);
    staleLabel.appendChild(staleText);
    col2.appendChild(staleLabel);
    grid.appendChild(col2);

    // Col 3: View & Sort
    const col3 = document.createElement('div');
    col3.className = 'ieee-df-drawer-col';
    const t3 = document.createElement('div');
    t3.className = 'ieee-df-col-title';
    t3.textContent = 'View & Sort';
    col3.appendChild(t3);

    const sortField = document.createElement('label');
    sortField.className = 'ieee-df-field';
    sortField.textContent = 'Sort By';
    const sortSelect = document.createElement('select');
    sortSelect.id = 'ieee-df-sort';
    sortSelect.className = 'ieee-df-select';
    for (const opt of [
      { value: 'default', text: 'IEEE Default' },
      { value: 'soonest', text: 'Soonest Deadline' },
      { value: 'latest', text: 'Latest Deadline' },
      { value: 'conf_date', text: 'Conference Start Date' },
      { value: 'title', text: 'Title (A–Z)' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      sortSelect.appendChild(o);
    }
    sortSelect.addEventListener('change', () => {
      state.sortMode = sortSelect.value;
      onFilterCriteriaChanged();
    });
    sortField.appendChild(sortSelect);
    col3.appendChild(sortField);

    const scopePair = document.createElement('div');
    scopePair.className = 'ieee-df-inline-pair';

    const scopeField = document.createElement('label');
    scopeField.className = 'ieee-df-field';
    scopeField.textContent = 'Scope';
    const scopeSelect = document.createElement('select');
    scopeSelect.id = 'ieee-df-scope';
    scopeSelect.className = 'ieee-df-select';
    for (const opt of [
      { value: 'all', text: 'All Results' },
      { value: 'page', text: 'Current Page' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      scopeSelect.appendChild(o);
    }
    scopeSelect.addEventListener('change', () => {
      state.scope = scopeSelect.value === 'page' ? 'page' : 'all';
      state.allViewPage = 1;
      if (state.scope === 'page' && activeQueryKey) pauseQueryScan(activeQueryKey);
      onFilterCriteriaChanged();
    });
    scopeField.appendChild(scopeSelect);

    const perPageField = document.createElement('label');
    perPageField.className = 'ieee-df-field';
    perPageField.textContent = 'Per Page';
    const perPageSelect = document.createElement('select');
    perPageSelect.id = 'ieee-df-per-page';
    perPageSelect.className = 'ieee-df-select';
    for (const n of [10, 20, 50]) {
      const o = document.createElement('option');
      o.value = String(n);
      o.textContent = String(n);
      perPageSelect.appendChild(o);
    }
    perPageSelect.addEventListener('change', () => {
      state.perPage = Number(perPageSelect.value) || 20;
      state.allViewPage = 1;
      refreshCurrentView();
    });
    perPageField.appendChild(perPageSelect);

    scopePair.appendChild(scopeField);
    scopePair.appendChild(perPageField);
    col3.appendChild(scopePair);
    grid.appendChild(col3);

    drawer.appendChild(grid);

    const drawerFooter = document.createElement('div');
    drawerFooter.className = 'ieee-df-drawer-footer';
    const hint = document.createElement('span');
    hint.className = 'ieee-df-drawer-hint';
    hint.textContent = 'Tip: Deadlines are cached for 24h so re-filtering across all results is instant.';
    const drawerActions = document.createElement('div');
    drawerActions.className = 'ieee-df-drawer-actions';

    const rescanBtn = makeButton('Clear Cache & Rescan', 'ieee-df-btn ieee-df-btn-sm ieee-df-btn-ghost', { id: 'ieee-df-rescan' });
    rescanBtn.addEventListener('click', () => {
      const keepAll = isAllViewActive();
      clearAllCache();
      lastFallbackKey = '';
      if (keepAll) {
        ensureActiveQueryInitialized();
        startFullScan(activeQueryKey);
        refreshAllResultsView();
      } else {
        scheduleSync(10);
      }
    });

    const resetBtn = makeButton('Reset All', 'ieee-df-btn ieee-df-btn-sm', { id: 'ieee-df-reset' });
    resetBtn.addEventListener('click', resetAllFilters);

    drawerActions.appendChild(rescanBtn);
    drawerActions.appendChild(resetBtn);
    drawerFooter.appendChild(hint);
    drawerFooter.appendChild(drawerActions);
    drawer.appendChild(drawerFooter);
    bar.appendChild(drawer);

    // Active Filter Chips bar (visible only when >= 1 filter/sort is active)
    const chipsBar = document.createElement('div');
    chipsBar.id = 'ieee-df-chips';
    chipsBar.className = 'ieee-df-hidden-ctrl';
    bar.appendChild(chipsBar);

    // Slim status & progress footer
    const statusRow = document.createElement('div');
    statusRow.className = 'ieee-df-status-row';

    const statusLeft = document.createElement('div');
    statusLeft.className = 'ieee-df-status-left';
    const statusDot = document.createElement('span');
    statusDot.id = 'ieee-df-status-dot';
    statusDot.className = 'ieee-df-status-dot';
    statusDot.setAttribute('aria-hidden', 'true');
    const status = document.createElement('span');
    status.id = 'ieee-df-status';
    status.className = 'ieee-df-status';
    status.setAttribute('aria-live', 'polite');
    status.textContent = 'Checking page...';
    statusLeft.appendChild(statusDot);
    statusLeft.appendChild(status);

    const progControls = document.createElement('div');
    progControls.className = 'ieee-df-progress-controls';
    const track = document.createElement('div');
    track.id = 'ieee-df-progress-track';
    track.className = 'ieee-df-progress-track ieee-df-hidden-ctrl';
    const fill = document.createElement('div');
    fill.id = 'ieee-df-progress-fill';
    fill.className = 'ieee-df-progress-fill';
    track.appendChild(fill);

    const scanToggleBtn = makeButton('Stop', 'ieee-df-btn ieee-df-btn-sm ieee-df-hidden-ctrl', { id: 'ieee-df-scan-toggle' });
    scanToggleBtn.addEventListener('click', () => {
      if (!activeQueryKey) return;
      const scan = allQueryCache.get(activeQueryKey);
      if (scan && scan.scanning) {
        pauseQueryScan(activeQueryKey);
        refreshAllResultsView();
      } else {
        startFullScan(activeQueryKey);
      }
    });

    const retryFailedBtn = makeButton('Retry failed', 'ieee-df-btn ieee-df-btn-sm ieee-df-btn-warn ieee-df-hidden-ctrl', { id: 'ieee-df-retry-failed' });
    retryFailedBtn.addEventListener('click', () => {
      if (!activeQueryKey) return;
      startFullScan(activeQueryKey, { retryErrorsOnly: true });
    });

    progControls.appendChild(track);
    progControls.appendChild(scanToggleBtn);
    progControls.appendChild(retryFailedBtn);

    statusRow.appendChild(statusLeft);
    statusRow.appendChild(progControls);
    bar.appendChild(statusRow);

    isApplyingDom = true;
    try {
      hostParent.insertBefore(bar, section);
      if (observer) observer.takeRecords();
    } finally {
      isApplyingDom = false;
    }

    syncControlsFromState();
    return bar;
  }

  function removeToolbarAndAllView() {
    const bar = document.getElementById('ieee-df-bar');
    if (bar) bar.remove();
    const empty = document.getElementById('ieee-df-empty');
    if (empty) empty.remove();
    const allWrap = document.getElementById('ieee-df-all-wrap');
    if (allWrap) allWrap.remove();
    setNativeVisibility(false);
  }

  function renderActiveChips() {
    const chipsBar = document.getElementById('ieee-df-chips');
    if (!chipsBar) return;

    const chips = [];
    if (state.query.trim()) {
      chips.push({
        label: `Search: "${state.query.trim()}"`,
        onRemove: () => {
          state.query = '';
          const inp = document.getElementById('ieee-df-search');
          if (inp) inp.value = '';
          onFilterCriteriaChanged();
        },
      });
    }

    const presetLabels = {
      upcoming: 'Open only',
      '14d': 'Closing ≤ 14d',
      '30d': 'Next 30 days',
      '60d': 'Next 60 days',
      '90d': 'Next 90 days',
      past: 'Past only',
    };
    if (presetLabels[state.preset]) {
      chips.push({
        label: presetLabels[state.preset],
        onRemove: () => applyPreset('all'),
      });
    } else if (state.deadlineStatus !== 'any') {
      const sMap = { open: 'Open only', soon: 'Closing ≤ 14d', past: 'Past only' };
      chips.push({
        label: sMap[state.deadlineStatus] || state.deadlineStatus,
        onRemove: () => {
          state.deadlineStatus = 'any';
          onFilterCriteriaChanged();
        },
      });
    }

    if (state.from) {
      chips.push({
        label: `From: ${state.from}`,
        onRemove: () => {
          state.from = '';
          state.preset = state.to ? 'custom' : 'all';
          onFilterCriteriaChanged();
        },
      });
    }
    if (state.to) {
      chips.push({
        label: `To: ${state.to}`,
        onRemove: () => {
          state.to = '';
          state.preset = state.from ? 'custom' : 'all';
          onFilterCriteriaChanged();
        },
      });
    }
    if (state.deadlineType !== 'any') {
      chips.push({
        label: state.deadlineType === 'paper' ? 'Full/Paper only' : 'Abstract only',
        onRemove: () => {
          state.deadlineType = 'any';
          onFilterCriteriaChanged();
        },
      });
    }
    if (state.hideUnlisted) {
      chips.push({
        label: 'Hide unlisted',
        onRemove: () => {
          state.hideUnlisted = false;
          onFilterCriteriaChanged();
        },
      });
    }
    if (state.excludeStale) {
      chips.push({
        label: 'No stale CFPs',
        onRemove: () => {
          state.excludeStale = false;
          onFilterCriteriaChanged();
        },
      });
    }
    if (state.sortMode !== 'default') {
      const sortNames = {
        soonest: 'Sort: Soonest deadline',
        latest: 'Sort: Latest deadline',
        conf_date: 'Sort: Conference date',
        title: 'Sort: Title (A–Z)',
      };
      chips.push({
        label: sortNames[state.sortMode] || `Sort: ${state.sortMode}`,
        onRemove: () => {
          state.sortMode = 'default';
          onFilterCriteriaChanged();
        },
      });
    }

    chipsBar.textContent = '';
    if (chips.length === 0) {
      chipsBar.classList.add('ieee-df-hidden-ctrl');
      return;
    }

    chipsBar.classList.remove('ieee-df-hidden-ctrl');
    for (const c of chips) {
      const pill = document.createElement('span');
      pill.className = 'ieee-df-active-chip';
      const txt = document.createElement('span');
      txt.textContent = c.label;
      const x = makeButton('×', '', { 'aria-label': `Remove filter ${c.label}` });
      x.addEventListener('click', c.onRemove);
      pill.appendChild(txt);
      pill.appendChild(x);
      chipsBar.appendChild(pill);
    }

    const clearAll = makeButton('Clear all', 'ieee-df-clear-all');
    clearAll.addEventListener('click', resetAllFilters);
    chipsBar.appendChild(clearAll);
  }

  function syncControlsFromState() {
    const bar = document.getElementById('ieee-df-bar');
    if (!bar) return;

    const searchInput = document.getElementById('ieee-df-search');
    const searchClear = document.getElementById('ieee-df-search-clear');
    if (searchInput && document.activeElement !== searchInput && searchInput.value !== state.query) {
      searchInput.value = state.query;
    }
    if (searchClear) searchClear.classList.toggle('ieee-df-hidden-ctrl', !state.query);

    for (const btn of bar.querySelectorAll('button[data-preset]')) {
      const isActive = btn.getAttribute('data-preset') === state.preset;
      btn.classList.toggle('ieee-df-active', isActive);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }

    const toggleBtn = document.getElementById('ieee-df-filters-toggle');
    const drawer = document.getElementById('ieee-df-drawer');
    const countBadge = document.getElementById('ieee-df-filters-count');
    if (toggleBtn && drawer) {
      toggleBtn.classList.toggle('ieee-df-open', state.drawerOpen);
      toggleBtn.setAttribute('aria-expanded', state.drawerOpen ? 'true' : 'false');
      drawer.classList.toggle('ieee-df-hidden-ctrl', !state.drawerOpen);
    }
    if (countBadge) {
      const cnt = countDrawerFilters();
      countBadge.textContent = String(cnt);
      countBadge.classList.toggle('ieee-df-hidden-ctrl', cnt === 0);
    }

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && el.value !== val) el.value = val;
    };
    setVal('ieee-df-from', state.from);
    setVal('ieee-df-to', state.to);
    setVal('ieee-df-type', state.deadlineType);
    setVal('ieee-df-status-filter', state.deadlineStatus);
    setVal('ieee-df-sort', state.sortMode);
    setVal('ieee-df-scope', state.scope);
    setVal('ieee-df-per-page', String(state.perPage));

    const hideInput = document.getElementById('ieee-df-hide-unlisted');
    const staleInput = document.getElementById('ieee-df-exclude-stale');
    if (hideInput && hideInput.checked !== state.hideUnlisted) hideInput.checked = state.hideUnlisted;
    if (staleInput && staleInput.checked !== state.excludeStale) staleInput.checked = state.excludeStale;

    renderActiveChips();
  }

  // ---- Card mapping (native page) ----
  function mapCardsToSearchResults(cards) {
    if (!cards.length) {
      currentPageSetIds = [];
      return false;
    }
    if (!latestSearchResults.length) return false;

    const used = new Array(latestSearchResults.length).fill(false);
    const normalizedResults = latestSearchResults.map((item) => normalizeTitle(item.eventTitle));
    const matches = new Array(cards.length).fill(null);
    let matchedCount = 0;

    for (let i = 0; i < cards.length; i++) {
      const cardNorm = normalizeTitle(getCardTitleText(cards[i]));
      if (!cardNorm) continue;
      let foundIdx = -1;
      for (let j = 0; j < normalizedResults.length; j++) {
        if (!used[j] && normalizedResults[j] === cardNorm) {
          foundIdx = j;
          break;
        }
      }
      if (foundIdx !== -1) {
        used[foundIdx] = true;
        matches[i] = { item: latestSearchResults[foundIdx], index: foundIdx };
        matchedCount += 1;
      }
    }

    const threshold = cards.length === 1 ? 1 : Math.ceil(cards.length * 0.6);
    if (matchedCount < threshold) return false;

    if (matchedCount < cards.length && cards.length === latestSearchResults.length) {
      for (let i = 0; i < cards.length; i++) {
        if (matches[i]) continue;
        const fallbackIdx = !used[i] ? i : used.indexOf(false);
        if (fallbackIdx !== -1) {
          used[fallbackIdx] = true;
          matches[i] = { item: latestSearchResults[fallbackIdx], index: fallbackIdx };
        }
      }
    }

    const newSetIds = matches.filter(Boolean).map((m) => String(m.item.eventId)).sort();
    const pageSetChanged =
      newSetIds.length !== currentPageSetIds.length ||
      newSetIds.some((id, idx) => id !== currentPageSetIds[idx]);
    if (pageSetChanged) {
      nativeScanGeneration += 1;
      currentPageSetIds = newSetIds;
    }

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const match = matches[i];
      if (!match) {
        cardMetaMap.delete(card);
        delete card.dataset.ieeeDfId;
        delete card.dataset.ieeeDfStatus;
        delete card.dataset.ieeeDfDeadline;
        delete card.dataset.ieeeDfDeadlineType;
        delete card.dataset.ieeeDfDays;
        delete card.dataset.ieeeDfStale;
        const staleBadge = card.querySelector('.ieee-df-badge-wrap');
        if (staleBadge) staleBadge.remove();
        const staleSite = card.querySelector('.ieee-df-conf-site');
        if (staleSite) staleSite.remove();
        continue;
      }
      const eventId = String(match.item.eventId);
      const existing = cardMetaMap.get(card);
      if (!existing || existing.eventId !== eventId || existing.originalIndex !== match.index) {
        cardMetaMap.set(card, {
          eventId,
          title: match.item.eventTitle || getCardTitleText(card),
          originalIndex: match.index,
          searchItem: match.item,
        });
      }
      card.dataset.ieeeDfId = eventId;
      if (!isAllViewActive()) {
        enqueueNativeDetailFetch(eventId, match.item, nativeScanGeneration, false);
      }
    }
    return true;
  }

  // ---- Shared badge & website link builder ----
  function formatDaysText(days) {
    if (days === null) return '';
    if (days === 0) return 'Due today';
    if (days === 1) return '1 day left';
    if (days > 1) return `${days} days left`;
    const abs = Math.abs(days);
    return abs === 1 ? '1 day ago' : `${abs} days ago`;
  }

  function getSubmissionTypeLabel(primary) {
    if (!primary) return '';
    if (primary.category === 'abstract') return 'Abstract';
    if (primary.category === 'final_paper') return 'Final Paper';
    return 'Paper';
  }

  function buildConferenceWebsiteRow(externalUrl, className) {
    const row = document.createElement('div');
    row.className = className;
    row.dataset.ieeeDfUrl = externalUrl;

    const link = document.createElement('a');
    link.href = externalUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'ieee-df-conf-site-link';
    link.addEventListener('click', (e) => e.stopPropagation());

    const label = document.createElement('i');
    const bold = document.createElement('b');
    bold.textContent = 'Conference Website';
    label.appendChild(bold);
    link.appendChild(label);

    const arrow = makeSvg('ieee-df-redirect-arrow', [
      'M7 17 17 7',
      'M9 7h8v8',
    ]);
    link.appendChild(arrow);

    row.appendChild(link);
    return row;
  }

  function populateBadgeWrap(wrap, entry, meta, onRetry) {
    const rec = entry.record;
    const primary = rec && rec.primary ? rec.primary : null;
    const days = primary ? calcDaysRemaining(primary.date) : null;
    const stale = isStaleCfp(entry);

    const sig = [
      meta.eventId,
      entry.status,
      primary ? primary.category : '',
      primary ? primary.date : '',
      days === null ? '' : String(days),
      stale ? '1' : '0',
      entry.error || '',
    ].join('|');

    if (wrap.dataset.ieeeDfSig === sig) return;

    wrap.textContent = '';
    wrap.dataset.ieeeDfSig = sig;
    wrap.removeAttribute('tabindex');

    // Card 1: {Submission: [date] [days remaining]} or {Expired: [date]}
    const subCard = document.createElement('span');
    subCard.className = 'ieee-df-sub-card';

    const labelEl = document.createElement('span');
    labelEl.className = 'ieee-df-sub-label';

    if (entry.status === 'found' && primary) {
      const isExpired = days !== null && days < 0;
      if (stale) subCard.classList.add('ieee-df-tone-stale');
      else if (isExpired) subCard.classList.add('ieee-df-tone-passed');
      else if (days !== null && days > 14) subCard.classList.add('ieee-df-tone-open');
      else subCard.classList.add('ieee-df-tone-soon');

      labelEl.textContent = isExpired ? 'Expired:' : 'Submission:';
      subCard.appendChild(labelEl);

      const dateEl = document.createElement('span');
      dateEl.className = 'ieee-df-sub-date';
      dateEl.textContent = formatCardDate(primary.date);
      subCard.appendChild(dateEl);

      if (!isExpired) {
        const sepEl = document.createElement('span');
        sepEl.className = 'ieee-df-sub-sep';
        sepEl.setAttribute('aria-hidden', 'true');
        sepEl.textContent = '•';
        subCard.appendChild(sepEl);

        const daysEl = document.createElement('span');
        daysEl.className = 'ieee-df-sub-days';
        daysEl.textContent = formatDaysText(days);
        subCard.appendChild(daysEl);
      } else if (stale) {
        const sepEl = document.createElement('span');
        sepEl.className = 'ieee-df-sub-sep';
        sepEl.setAttribute('aria-hidden', 'true');
        sepEl.textContent = '•';
        subCard.appendChild(sepEl);

        const staleEl = document.createElement('span');
        staleEl.className = 'ieee-df-sub-days';
        staleEl.textContent = 'Stale';
        subCard.appendChild(staleEl);
      }

      wrap.appendChild(subCard);

      // Card 2: [Paper] / [Abstract] / [Final Paper]
      const typeLabel = getSubmissionTypeLabel(primary);
      if (typeLabel) {
        const typeCard = document.createElement('span');
        typeCard.className = 'ieee-df-type-card';
        if (primary.category === 'abstract') typeCard.classList.add('ieee-df-type-abstract');
        else if (primary.category === 'final_paper') typeCard.classList.add('ieee-df-type-final');
        else typeCard.classList.add('ieee-df-type-paper');
        typeCard.textContent = typeLabel;
        wrap.appendChild(typeCard);
      }
    } else if (entry.status === 'not_listed') {
      labelEl.textContent = 'Submission:';
      subCard.appendChild(labelEl);
      subCard.classList.add('ieee-df-tone-unlisted');
      const valEl = document.createElement('span');
      valEl.className = 'ieee-df-sub-days';
      valEl.textContent = 'Not listed';
      subCard.appendChild(valEl);
      wrap.appendChild(subCard);
    } else if (entry.status === 'error') {
      labelEl.textContent = 'Submission:';
      subCard.appendChild(labelEl);
      subCard.classList.add('ieee-df-tone-error');
      const valEl = document.createElement('span');
      valEl.className = 'ieee-df-sub-days';
      valEl.textContent = entry.error ? `Unavailable (${entry.error})` : 'Unavailable';
      subCard.appendChild(valEl);
      wrap.appendChild(subCard);
      if (typeof onRetry === 'function') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'ieee-df-retry-btn';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onRetry();
        });
        wrap.appendChild(retryBtn);
      }
    } else {
      labelEl.textContent = 'Submission:';
      subCard.appendChild(labelEl);
      subCard.classList.add('ieee-df-tone-checking');
      const valEl = document.createElement('span');
      valEl.className = 'ieee-df-sub-days';
      valEl.textContent = 'Checking…';
      subCard.appendChild(valEl);
      wrap.appendChild(subCard);
    }
  }

  function syncNativeConferenceWebsiteRow(article, externalUrl) {
    const existing = article.querySelector('.ieee-df-conf-site');
    if (!externalUrl) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.dataset.ieeeDfUrl === externalUrl) {
      return;
    }
    if (existing) existing.remove();

    const row = buildConferenceWebsiteRow(externalUrl, 'item-details ieee-df-conf-site');
    // Place directly above Sponsors (or first .item-details row).
    const firstDetail = Array.from(article.children).find(
      (el) => el.classList && el.classList.contains('item-details') && !el.classList.contains('ieee-df-conf-site')
    );
    if (firstDetail) {
      article.insertBefore(row, firstDetail);
    } else {
      article.appendChild(row);
    }
  }

  function renderBadgeForNativeCard(card) {
    const meta = cardMetaMap.get(card);
    if (!meta) return;

    const entry = runtimeRecords.get(meta.eventId) || { status: 'checking', record: null, error: null };
    const rec = entry.record;
    const primary = rec && rec.primary ? rec.primary : null;
    const days = primary ? calcDaysRemaining(primary.date) : null;

    card.dataset.ieeeDfStatus = entry.status;
    card.dataset.ieeeDfDeadline = primary ? primary.date : '';
    card.dataset.ieeeDfDeadlineType = primary ? primary.category : '';
    card.dataset.ieeeDfDays = days === null ? '' : String(days);
    card.dataset.ieeeDfStale = isStaleCfp(entry) ? 'true' : 'false';

    const article = card.querySelector('article') || card;
    let wrap = card.querySelector('.ieee-df-badge-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'ieee-df-badge-wrap';
      wrap.addEventListener('click', (e) => e.stopPropagation());
      const dateEl = article.querySelector('.item-date');
      if (dateEl && dateEl.parentNode === article) {
        article.insertBefore(wrap, dateEl.nextSibling);
      } else {
        article.appendChild(wrap);
      }
    }

    populateBadgeWrap(wrap, entry, meta, () => {
      enqueueNativeDetailFetch(meta.eventId, meta.searchItem, nativeScanGeneration, true);
      refreshNativeView();
    });

    syncNativeConferenceWebsiteRow(article, rec && rec.externalUrl ? rec.externalUrl : '');
  }

  // ---- Native view rendering ----
  function sortNativeCards(section, cards) {
    if (cards.length <= 1) return;
    const sorted = cards.slice().sort((a, b) => {
      const mA = cardMetaMap.get(a);
      const mB = cardMetaMap.get(b);
      const eA = mA ? runtimeRecords.get(mA.eventId) : null;
      const eB = mB ? runtimeRecords.get(mB.eventId) : null;
      return compareItems(
        eA, mA ? mA.searchItem : null, getCardTitleText(a), mA ? mA.originalIndex : 9999,
        eB, mB ? mB.searchItem : null, getCardTitleText(b), mB ? mB.originalIndex : 9999
      );
    });
    if (sorted.some((el, idx) => el !== cards[idx])) {
      for (const el of sorted) section.appendChild(el);
    }
  }

  function updateStatusFooter(text, mode, progressPct, showToggle, toggleText, errorCount) {
    const statusEl = document.getElementById('ieee-df-status');
    const dotEl = document.getElementById('ieee-df-status-dot');
    const track = document.getElementById('ieee-df-progress-track');
    const fill = document.getElementById('ieee-df-progress-fill');
    const toggleBtn = document.getElementById('ieee-df-scan-toggle');
    const retryBtn = document.getElementById('ieee-df-retry-failed');

    if (statusEl) statusEl.textContent = text;
    if (dotEl) {
      dotEl.classList.toggle('ieee-df-dot-scanning', mode === 'scanning');
      dotEl.classList.toggle('ieee-df-dot-complete', mode === 'complete');
    }
    if (track && fill) {
      track.classList.toggle('ieee-df-hidden-ctrl', mode !== 'scanning' && progressPct >= 100);
      if (mode === 'idle') track.classList.add('ieee-df-hidden-ctrl');
      fill.style.width = `${Math.max(0, Math.min(100, progressPct || 0))}%`;
    }
    if (toggleBtn) {
      toggleBtn.classList.toggle('ieee-df-hidden-ctrl', !showToggle);
      if (toggleText) toggleBtn.textContent = toggleText;
    }
    if (retryBtn) {
      retryBtn.classList.toggle('ieee-df-hidden-ctrl', !errorCount || mode === 'scanning');
      if (errorCount) retryBtn.textContent = `Retry failed (${errorCount})`;
    }
  }

  function refreshNativeView() {
    if (!isSearchPage()) {
      removeToolbarAndAllView();
      return;
    }
    const bar = ensureToolbar();
    const section = getResultsSection();
    if (!bar || !section) return;

    const allWrap = document.getElementById('ieee-df-all-wrap');
    if (allWrap) allWrap.remove();

    isApplyingDom = true;
    try {
      setNativeVisibility(false);

      const cards = getCardElements();
      let foundCount = 0;
      let checkingCount = 0;
      let visibleCount = 0;

      for (const card of cards) {
        renderBadgeForNativeCard(card);
        const meta = cardMetaMap.get(card);
        const entry = meta ? runtimeRecords.get(meta.eventId) : null;
        if (entry && entry.status === 'found') foundCount += 1;
        else if (!entry || entry.status === 'checking') checkingCount += 1;

        const visible = recordMatchesFilters(entry, meta ? meta.searchItem : null, getCardTitleText(card));
        card.classList.toggle('ieee-df-hidden', !visible);
        if (visible) visibleCount += 1;
      }

      sortNativeCards(section, cards);
      section.classList.toggle('ieee-df-sorted', state.sortMode !== 'default');

      let empty = document.getElementById('ieee-df-empty');
      if (cards.length > 0 && visibleCount === 0 && checkingCount === 0) {
        if (!empty) {
          empty = document.createElement('div');
          empty.id = 'ieee-df-empty';
          empty.textContent = 'No conferences on this page match your active filters. Switch Scope to All Results or clear filters.';
          section.parentNode.insertBefore(empty, section.nextSibling);
        }
      } else if (empty) {
        empty.remove();
      }

      const parts = [`Showing ${visibleCount} / ${cards.length} on page`, `${foundCount} deadlines found`];
      if (checkingCount > 0) parts.push(`${checkingCount} checking...`);
      let statusMode = checkingCount > 0 ? 'scanning' : 'idle';
      let statusPct = 0;
      if (state.scope === 'all' && activeQueryKey) {
        const bgScan = allQueryCache.get(activeQueryKey);
        if (bgScan && bgScan.detailsDone) {
          parts.push(`All ${bgScan.totalResults || bgScan.orderedIds.length} ready`);
          statusMode = 'complete';
          statusPct = 100;
        } else if (bgScan && bgScan.scanning) {
          const s = getScanStats(bgScan);
          const tot = Math.max(1, s.totalResults || s.indexedCount || 1);
          statusPct = s.totalResults > 0 ? Math.min(100, Math.round((s.checkedCount / tot) * 100)) : 0;
          const eta = formatEtaText(bgScan, s);
          parts.push(`Indexing ${s.checkedCount}/${s.totalResults || '...'} (${statusPct}%)${eta ? ` ${eta}` : ''}`);
          statusMode = 'scanning';
        }
      }
      updateStatusFooter(parts.join(' • '), statusMode, statusPct, false, '', 0);

      const expLabel = document.getElementById('ieee-df-export-label');
      if (expLabel) expLabel.textContent = 'Export CSV';

      if (observer) observer.takeRecords();
    } finally {
      isApplyingDom = false;
    }
  }

  // ---- Full-list view rendering ----
  function buildPageList(current, total) {
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const pages = [1];
    const start = Math.max(2, current - 1);
    const end = Math.min(total - 1, current + 1);
    if (start > 2) pages.push('...');
    for (let p = start; p <= end; p++) pages.push(p);
    if (end < total - 1) pages.push('...');
    pages.push(total);
    return pages;
  }

  function getActiveSearchHighlightTerms() {
    try {
      const params = new URLSearchParams(location.search);
      const raw = `${params.get('q') || ''} ${params.get('subsequent_q') || ''}`.trim();
      if (!raw || raw === '*') return [];
      const stop = new Set(['and', 'or', 'not']);
      const seen = new Set();
      const terms = [];
      for (const token of raw.split(/\s+/)) {
        const clean = token.replace(/^["'(*]+|["')*]+$/g, '').trim();
        if (!clean || clean === '*' || clean.length < 2) continue;
        const low = clean.toLowerCase();
        if (stop.has(low) || seen.has(low)) continue;
        seen.add(low);
        terms.push(clean);
      }
      terms.sort((a, b) => b.length - a.length);
      return terms;
    } catch {
      return [];
    }
  }

  function appendHighlightedText(parent, text, terms) {
    const str = String(text || '');
    if (!terms || terms.length === 0 || !str) {
      parent.textContent = str;
      return;
    }
    const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(${escaped.join('|')})`, 'gi');
    let lastIdx = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > lastIdx) {
        parent.appendChild(document.createTextNode(str.slice(lastIdx, m.index)));
      }
      const span = document.createElement('span');
      span.className = 'ieee-df-highlight';
      span.textContent = m[0];
      parent.appendChild(span);
      lastIdx = re.lastIndex;
    }
    if (lastIdx < str.length) {
      parent.appendChild(document.createTextNode(str.slice(lastIdx)));
    }
  }

  function escapeIcsText(val) {
    return String(val || '')
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r?\n/g, '\\n');
  }

  function addOneDayISO(iso) {
    const p = parseYmdParts(iso);
    if (!p) return '';
    const dt = new Date(Date.UTC(Number(p.year), p.monthIdx, p.day + 1));
    return `${String(dt.getUTCFullYear()).padStart(4, '0')}${String(dt.getUTCMonth() + 1).padStart(2, '0')}${String(dt.getUTCDate()).padStart(2, '0')}`;
  }

  function downloadConferenceIcs(id, title, startRaw, endRaw, loc, ieeeUrl) {
    const startIso = parseDateToISO(startRaw);
    if (!startIso) return;
    const endIso = parseDateToISO(endRaw) || startIso;
    const dtStart = startIso.replace(/-/g, '');
    const dtEnd = addOneDayISO(endIso) || dtStart;
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//IEEE Conference Search//EN',
      'BEGIN:VEVENT',
      `UID:ieee-conf-${id}@conferences.ieee.org`,
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEnd}`,
      `SUMMARY:${escapeIcsText(title)}`,
    ];
    if (loc) lines.push(`LOCATION:${escapeIcsText(loc)}`);
    if (ieeeUrl) lines.push(`URL:${ieeeUrl}`);
    lines.push('END:VEVENT', 'END:VCALENDAR');
    const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ieee-conference-${id}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderAllResultCard(match, idx) {
    const { id, item, entry } = match;
    const rec = entry && entry.record ? entry.record : null;
    const primary = rec && rec.primary ? rec.primary : null;
    const days = primary ? calcDaysRemaining(primary.date) : null;
    const titleText = (rec && rec.title) || (item && item.eventTitle) || `Conference ${id}`;
    const ieeeUrl = (rec && rec.ieeeUrl) || `${DETAIL_URL_BASE}${encodeURIComponent(id)}`;
    const startRaw = (rec && rec.startDate) || (item && item.startDate) || '';
    const endRaw = (rec && rec.endDate) || (item && item.endDate) || '';
    const loc = (rec && rec.location) || (item && formatLocation(item.location)) || '';
    const highlightTerms = getActiveSearchHighlightTerms();

    const card = document.createElement('div');
    card.className = 'ieee-df-result-card' + (idx % 2 === 0 ? ' ieee-df-even' : '');
    card.dataset.ieeeDfId = id;
    card.dataset.ieeeDfStatus = entry ? entry.status : 'checking';
    card.dataset.ieeeDfDeadline = primary ? primary.date : '';
    card.dataset.ieeeDfDeadlineType = primary ? primary.category : '';
    card.dataset.ieeeDfDays = days === null ? '' : String(days);
    card.dataset.ieeeDfStale = isStaleCfp(entry) ? 'true' : 'false';

    const article = document.createElement('article');

    const iconWrap = document.createElement('div');
    iconWrap.className = 'ieee-df-item-icons non-printable';
    if (startRaw) {
      const calBtn = document.createElement('a');
      calBtn.className = 'ieee-df-icon-action';
      calBtn.title = 'Add to Calendar';
      calBtn.setAttribute('aria-label', 'Add to Calendar');
      calBtn.href = '#';
      const calIcon = document.createElement('i');
      calIcon.className = 'toggle-btn fa fa-calendar-plus-o';
      calIcon.setAttribute('aria-hidden', 'true');
      calBtn.appendChild(calIcon);
      calBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        downloadConferenceIcs(id, titleText, startRaw, endRaw, loc, ieeeUrl);
      });
      iconWrap.appendChild(calBtn);
    }
    const shareBtn = document.createElement('a');
    shareBtn.className = 'ieee-df-icon-action';
    shareBtn.title = 'Copy Conference Link';
    shareBtn.setAttribute('aria-label', 'Copy Conference Link');
    shareBtn.href = ieeeUrl;
    const shareIcon = document.createElement('i');
    shareIcon.className = 'toggle-btn fa fa-share-square';
    shareIcon.setAttribute('aria-hidden', 'true');
    shareBtn.appendChild(shareIcon);
    shareBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(ieeeUrl).then(() => {
          shareBtn.title = 'Link copied';
          setTimeout(() => { shareBtn.title = 'Copy Conference Link'; }, 1500);
        }).catch(() => {});
      }
    });
    iconWrap.appendChild(shareBtn);
    article.appendChild(iconWrap);

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ieee-df-item-title';
    const titleEl = document.createElement('h4');
    titleEl.className = 'ieee-df-card-title';
    const titleLink = document.createElement('a');
    titleLink.href = ieeeUrl;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    appendHighlightedText(titleLink, titleText, highlightTerms);
    titleEl.appendChild(titleLink);
    titleWrap.appendChild(titleEl);
    article.appendChild(titleWrap);

    const metaParts = [];
    const confDates =
      (rec && (rec.startDate || rec.endDate) ? formatConfDates(rec.startDate, rec.endDate) : '') ||
      (item && formatConfDates(item.startDate, item.endDate)) ||
      (rec && rec.confDates) ||
      '';
    if (confDates) metaParts.push(confDates);
    if (loc) metaParts.push(loc);
    const fmt = formatEventFormatLabel((rec && rec.eventFormat) || (item && item.eventFormat));
    if (fmt) metaParts.push(`Event Format: ${fmt}`);
    if (metaParts.length > 0) {
      const metaEl = document.createElement('div');
      metaEl.className = 'ieee-df-card-meta';
      metaParts.forEach((part, i) => {
        if (i > 0) {
          const sep = document.createElement('span');
          sep.className = 'ieee-df-meta-sep';
          sep.textContent = '\u00a0|\u00a0';
          metaEl.appendChild(sep);
        }
        metaEl.appendChild(document.createTextNode(part));
      });
      article.appendChild(metaEl);
    }

    const badgeWrap = document.createElement('div');
    badgeWrap.className = 'ieee-df-badge-wrap';
    badgeWrap.addEventListener('click', (e) => e.stopPropagation());
    populateBadgeWrap(
      badgeWrap,
      entry,
      { eventId: id, title: titleText, searchItem: item },
      () => {
        if (activeQueryKey) startFullScan(activeQueryKey, { retryErrorsOnly: true });
      }
    );
    article.appendChild(badgeWrap);

    if (rec && rec.externalUrl) {
      article.appendChild(buildConferenceWebsiteRow(rec.externalUrl, 'ieee-df-card-detail ieee-df-conf-site'));
    }

    const sponsors = (rec && rec.sponsors) || (item && item.sponsors) || '';
    if (sponsors) {
      const sEl = document.createElement('div');
      sEl.className = 'ieee-df-card-detail';
      const sItalic = document.createElement('i');
      const sLbl = document.createElement('b');
      sLbl.textContent = 'Sponsors:';
      sItalic.appendChild(sLbl);
      sEl.appendChild(sItalic);
      sEl.appendChild(document.createTextNode(' ' + sponsors));
      article.appendChild(sEl);
    }

    const about = (rec && rec.about) || (item && item.about) || '';
    if (about) {
      const aEl = document.createElement('div');
      aEl.className = 'ieee-df-card-detail ieee-df-card-about';
      const aItalic = document.createElement('i');
      const aLbl = document.createElement('b');
      aLbl.textContent = 'Field of Interest:';
      aItalic.appendChild(aLbl);
      aEl.appendChild(aItalic);
      aEl.appendChild(document.createTextNode(' '));
      const aboutVal = document.createElement('span');
      aboutVal.className = 'ieee-df-about-items';
      aboutVal.textContent = about;
      aEl.appendChild(aboutVal);
      article.appendChild(aEl);
    }

    card.appendChild(article);
    return card;
  }

  function refreshAllResultsView() {
    if (!isSearchPage()) {
      removeToolbarAndAllView();
      return;
    }
    const bar = ensureToolbar();
    const section = getResultsSection();
    if (!bar || !section || !section.parentElement) return;

    ensureActiveQueryInitialized();
    const scan = getOrCreateQueryScan(activeQueryKey, activeQueryBaseBody);
    const stats = getScanStats(scan);
    const matches = getFilteredAndSortedAllItems(scan);

    const totalPages = Math.max(1, Math.ceil(matches.length / state.perPage));
    if (state.allViewPage > totalPages) state.allViewPage = totalPages;
    if (state.allViewPage < 1) state.allViewPage = 1;

    const startIdx = (state.allViewPage - 1) * state.perPage;
    const pageSlice = matches.slice(startIdx, startIdx + state.perPage);

    isApplyingDom = true;
    try {
      setNativeVisibility(true);

      let wrap = document.getElementById('ieee-df-all-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'ieee-df-all-wrap';
        section.parentElement.insertBefore(wrap, section.nextSibling);
      }
      wrap.dataset.ieeeDfScanning = scan.scanning ? 'true' : 'false';
      wrap.dataset.ieeeDfTotal = String(stats.totalResults);
      wrap.dataset.ieeeDfChecked = String(stats.checkedCount);
      wrap.dataset.ieeeDfMatches = String(matches.length);
      wrap.dataset.ieeeDfPage = String(state.allViewPage);
      wrap.dataset.ieeeDfTotalPages = String(totalPages);
      wrap.textContent = '';

      const header = document.createElement('div');
      header.className = 'ieee-df-all-header';
      const hLeft = document.createElement('span');
      if (matches.length > 0) {
        const sr = document.createElement('strong');
        sr.textContent = `${startIdx + 1} - ${startIdx + pageSlice.length}`;
        const sm = document.createElement('strong');
        sm.textContent = String(matches.length);
        const st = document.createElement('strong');
        st.textContent = String(stats.totalResults || stats.indexedCount);
        hLeft.appendChild(document.createTextNode('Showing '));
        hLeft.appendChild(sr);
        hLeft.appendChild(document.createTextNode(' of '));
        hLeft.appendChild(sm);
        hLeft.appendChild(document.createTextNode(' matching conferences across '));
        hLeft.appendChild(st);
        hLeft.appendChild(document.createTextNode(' IEEE results'));
      } else if (scan.scanning) {
        hLeft.textContent = `Scanning all ${stats.totalResults || '...'} IEEE results for matching conferences...`;
      } else {
        hLeft.textContent = `No matching conferences across ${stats.checkedCount} checked of ${stats.totalResults || stats.indexedCount} results.`;
      }
      header.appendChild(hLeft);

      const sortNames = {
        default: 'IEEE Default',
        soonest: 'Soonest Deadline',
        latest: 'Latest Deadline',
        conf_date: 'Conference Date',
        title: 'Title (A–Z)',
      };
      const hRight = document.createElement('span');
      hRight.textContent = `Sort: ${sortNames[state.sortMode] || 'IEEE Default'}`;
      header.appendChild(hRight);
      wrap.appendChild(header);

      if (pageSlice.length > 0) {
        const list = document.createElement('div');
        list.id = 'ieee-df-all-list';
        list.className = 'ieee-df-all-list';
        for (let i = 0; i < pageSlice.length; i++) {
          list.appendChild(renderAllResultCard(pageSlice[i], i));
        }
        wrap.appendChild(list);
      } else if (scan.scanning) {
        const skel = document.createElement('div');
        skel.className = 'ieee-df-skeleton-list';
        for (let i = 0; i < 4; i++) {
          const c = document.createElement('div');
          c.className = 'ieee-df-skeleton-card';
          skel.appendChild(c);
        }
        wrap.appendChild(skel);
      } else {
        const empty = document.createElement('div');
        empty.className = 'ieee-df-all-empty';
        empty.textContent =
          stats.checkedCount < stats.totalResults
            ? 'Scan paused before any matches were found. Click Resume to keep checking remaining conferences.'
            : 'No conferences match the active filters. Try clearing a filter chip or broadening your search.';
        wrap.appendChild(empty);
      }

      if (totalPages > 1) {
        const pager = document.createElement('div');
        pager.id = 'ieee-df-all-pagination';
        pager.className = 'ieee-df-pagination';
        pager.setAttribute('role', 'navigation');
        pager.setAttribute('aria-label', 'Filtered results pagination');

        const goPage = (p) => {
          state.allViewPage = p;
          refreshAllResultsView();
          const barEl = document.getElementById('ieee-df-bar');
          if (barEl && typeof barEl.scrollIntoView === 'function') {
            barEl.scrollIntoView({ block: 'start', behavior: 'auto' });
          }
        };

        const prevBtn = makeButton('« Previous', 'ieee-df-page-btn');
        prevBtn.disabled = state.allViewPage <= 1;
        prevBtn.addEventListener('click', () => goPage(state.allViewPage - 1));
        pager.appendChild(prevBtn);

        for (const p of buildPageList(state.allViewPage, totalPages)) {
          if (p === '...') {
            const ell = document.createElement('span');
            ell.textContent = '…';
            ell.style.padding = '0 4px';
            ell.style.color = '#64748b';
            pager.appendChild(ell);
          } else {
            const pBtn = makeButton(
              String(p),
              'ieee-df-page-btn' + (p === state.allViewPage ? ' ieee-df-active' : ''),
              { 'data-page': String(p) }
            );
            pBtn.addEventListener('click', () => goPage(p));
            pager.appendChild(pBtn);
          }
        }

        const nextBtn = makeButton('Next »', 'ieee-df-page-btn');
        nextBtn.disabled = state.allViewPage >= totalPages;
        nextBtn.addEventListener('click', () => goPage(state.allViewPage + 1));
        pager.appendChild(nextBtn);

        const info = document.createElement('span');
        info.className = 'ieee-df-page-info';
        info.textContent = `Page ${state.allViewPage} of ${totalPages}`;
        pager.appendChild(info);
        wrap.appendChild(pager);
      }

      const total = Math.max(1, stats.totalResults || stats.indexedCount || 1);
      const pct = stats.totalResults > 0 ? Math.min(100, Math.round((stats.checkedCount / total) * 100)) : 0;
      const totalErrs = stats.errorCount + stats.searchErrorCount;

      if (scan.scanning) {
        const eta = formatEtaText(scan, stats);
        updateStatusFooter(
          `Scanning ${stats.checkedCount} / ${stats.totalResults || '...'} (${pct}%) • ${matches.length} matching • ${stats.foundCount} deadlines` +
            (eta ? ` • ${eta}` : ''),
          'scanning', pct, true, 'Stop', 0
        );
      } else if (scan.detailsDone) {
        updateStatusFooter(
          `All ${stats.totalResults} scanned • ${matches.length} matching • ${stats.foundCount} deadlines found`,
          'complete', 100, false, '', 0
        );
      } else {
        const label = scan.aborted ? 'Paused' : 'Incomplete';
        updateStatusFooter(
          `${label}: ${stats.checkedCount} / ${stats.totalResults || stats.indexedCount} (${pct}%) • ${matches.length} matching` +
            (totalErrs ? ` • ${totalErrs} errors` : ''),
          'idle', pct, stats.totalResults > 0, 'Resume', totalErrs
        );
      }

      const expLabel = document.getElementById('ieee-df-export-label');
      if (expLabel) expLabel.textContent = `Export CSV (${matches.length})`;

      if (observer) observer.takeRecords();
    } finally {
      isApplyingDom = false;
    }
  }

  function refreshCurrentView() {
    if (isAllViewActive()) refreshAllResultsView();
    else refreshNativeView();
  }

  // ---- RFC-4180 CSV export ----
  function escapeCsvField(val) {
    const str = val === null || val === undefined ? '' : String(val);
    return /[",\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
  }

  function buildCsvRow(id, entry, fallbackItem, fallbackTitle, fallbackDateText) {
    const rec = entry && entry.record ? entry.record : null;
    const primary = rec && rec.primary ? rec.primary : null;
    const days = primary ? calcDaysRemaining(primary.date) : '';
    const title = (rec && rec.title) || (fallbackItem && fallbackItem.eventTitle) || fallbackTitle || '';
    const confDates = (rec && rec.confDates) || (fallbackItem && formatConfDates(fallbackItem.startDate, fallbackItem.endDate)) || fallbackDateText || '';
    const location = (rec && rec.location) || (fallbackItem && formatLocation(fallbackItem.location)) || '';
    const primaryType = primary
      ? primary.label
      : entry && entry.status === 'not_listed'
        ? 'Not listed'
        : entry && entry.status === 'error'
          ? 'Fetch error'
          : 'Pending';
    const primaryDate = primary ? primary.date : '';
    const allDatesStr =
      rec && rec.allDates && rec.allDates.length > 0
        ? rec.allDates.map((d) => `${d.label}: ${d.date}`).join('; ')
        : '';
    const ieeeUrl = (rec && rec.ieeeUrl) || (id ? `${DETAIL_URL_BASE}${encodeURIComponent(id)}` : '');
    const extUrl = rec && rec.externalUrl ? rec.externalUrl : '';

    return [id, title, confDates, location, primaryType, primaryDate, days, allDatesStr, ieeeUrl, extUrl]
      .map(escapeCsvField)
      .join(',');
  }

  function exportCsv() {
    const headers = [
      'Conference ID',
      'Title',
      'Conference Dates',
      'Location',
      'Primary Deadline Type',
      'Submission Deadline',
      'Days Remaining',
      'All Dates Found',
      'IEEE Detail URL',
      'External Website',
    ];
    const rows = [headers.map(escapeCsvField).join(',')];

    if (isAllViewActive()) {
      const scan = allQueryCache.get(activeQueryKey);
      for (const m of getFilteredAndSortedAllItems(scan)) {
        rows.push(buildCsvRow(m.id, m.entry, m.item, '', ''));
      }
    } else {
      for (const card of getCardElements().filter((c) => !c.classList.contains('ieee-df-hidden'))) {
        const meta = cardMetaMap.get(card);
        const id = meta ? meta.eventId : '';
        rows.push(buildCsvRow(id, id ? runtimeRecords.get(id) : null, meta && meta.searchItem, getCardTitleText(card), getCardDateText(card)));
      }
    }

    const blob = new Blob([rows.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ieee-conference-deadlines-${todayISO()}.csv`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function loadEnabledState() {
    if (enabledLoaded) return Promise.resolve(extensionEnabled);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([ENABLED_KEY], (items) => {
          extensionEnabled = !chrome.runtime.lastError && items ? items[ENABLED_KEY] !== false : true;
          enabledLoaded = true;
          resolve(extensionEnabled);
        });
      } catch {
        extensionEnabled = true;
        enabledLoaded = true;
        resolve(true);
      }
    });
  }

  function restoreNativeDomState() {
    isApplyingDom = true;
    try {
      removeToolbarAndAllView();
      for (const badge of document.querySelectorAll('.ieee-df-badge-wrap')) {
        badge.remove();
      }
      for (const siteRow of document.querySelectorAll('.ieee-df-conf-site')) {
        siteRow.remove();
      }
      const sec = getResultsSection();
      if (sec) {
        sec.classList.remove('ieee-df-sorted', 'ieee-df-native-hidden');
        const cards = getCardElements();
        const ordered = cards.slice().sort((a, b) => {
          const mA = cardMetaMap.get(a);
          const mB = cardMetaMap.get(b);
          return (mA ? mA.originalIndex : 9999) - (mB ? mB.originalIndex : 9999);
        });
        if (ordered.some((el, idx) => el !== cards[idx])) {
          for (const el of ordered) sec.appendChild(el);
        }
        for (const card of cards) {
          card.classList.remove('ieee-df-hidden');
          delete card.dataset.ieeeDfId;
          delete card.dataset.ieeeDfStatus;
          delete card.dataset.ieeeDfDeadline;
          delete card.dataset.ieeeDfDeadlineType;
          delete card.dataset.ieeeDfDays;
          delete card.dataset.ieeeDfStale;
        }
      }
      if (observer) observer.takeRecords();
    } finally {
      isApplyingDom = false;
    }
  }

  function disableExtension() {
    extensionEnabled = false;
    for (const t of [syncTimer, fallbackSearchTimer, prefetchTimer, allRenderTimer, searchDebounceTimer]) {
      if (t) clearTimeout(t);
    }
    syncTimer = null;
    fallbackSearchTimer = null;
    prefetchTimer = null;
    allRenderTimer = null;
    searchDebounceTimer = null;

    if (activeQueryKey) pauseQueryScan(activeQueryKey);
    nativeQueue.length = 0;
    nativeScanGeneration += 1;
    currentPageSetIds = [];

    restoreNativeDomState();
  }

  function setExtensionEnabled(next) {
    const enabled = Boolean(next);
    if (enabled === extensionEnabled && enabledLoaded) {
      if (!enabled) restoreNativeDomState();
      return;
    }
    enabledLoaded = true;
    if (!enabled) {
      disableExtension();
    } else {
      extensionEnabled = true;
      if (activeQueryKey) {
        const scan = allQueryCache.get(activeQueryKey);
        if (scan) scan.aborted = false;
      }
      scheduleSync(20);
    }
  }

  // ---- Main sync loop ----
  async function syncPage() {
    await loadEnabledState();
    if (!extensionEnabled) {
      restoreNativeDomState();
      return;
    }
    await loadCache();
    if (!extensionEnabled) return;
    if (!isSearchPage()) {
      if (activeQueryKey) pauseQueryScan(activeQueryKey);
      removeToolbarAndAllView();
      return;
    }

    ensureToolbar();
    syncQueryFromLocation();
    ensureActiveQueryInitialized();

    const cards = getCardElements();
    if (cards.length > 0) {
      const mapped = mapCardsToSearchResults(cards);
      if (!mapped) {
        if (!fallbackSearchTimer) {
          fallbackSearchTimer = setTimeout(() => {
            fallbackSearchTimer = null;
            if (isSearchPage()) {
              const cur = getCardElements();
              if (cur.length && !mapCardsToSearchResults(cur)) fetchFallbackSearchResults();
              else refreshCurrentView();
            }
          }, FALLBACK_SEARCH_DELAY_MS);
        }
      } else if (fallbackSearchTimer) {
        clearTimeout(fallbackSearchTimer);
        fallbackSearchTimer = null;
      }
    }

    if (isAllViewActive()) {
      const scan = getOrCreateQueryScan(activeQueryKey, activeQueryBaseBody);
      if (!scan.scanning && !scan.detailsDone && !scan.aborted) startFullScan(activeQueryKey);
      refreshAllResultsView();
    } else {
      refreshNativeView();
      if (state.scope === 'all') schedulePrefetch();
    }
  }

  function scheduleSync(delayMs = 80) {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncPage();
    }, delayMs);
  }

  // ---- Listeners ----
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== INTERCEPTOR_SOURCE) return;

    if (msg.type === 'SEARCH_RESULTS' && Array.isArray(msg.results)) {
      const rawBody = msg.requestBody || buildSearchBodyFromLocation();
      const locBody = buildSearchBodyFromLocation();
      const msgKey = canonicalizeQuery(rawBody).queryKey;
      const locKey = canonicalizeQuery(locBody).queryKey;

      // Ignore stale XHR responses from a previous query after the URL has already moved on.
      if (msgKey !== locKey) {
        return;
      }

      latestSearchResults = msg.results;
      latestSearchUrl = window.location.href;
      lastFallbackKey = window.location.href;
      if (fallbackSearchTimer) {
        clearTimeout(fallbackSearchTimer);
        fallbackSearchTimer = null;
      }
      const prevKey = activeQueryKey;
      const { queryKey, baseBody } = switchActiveQuery(rawBody);
      seedQueryScanPage(queryKey, baseBody, extractPageNumberFromBody(rawBody), msg.results, msg.totalResults, msg.pageSize);
      if (prevKey !== queryKey && isAllViewActive()) startFullScan(queryKey);
      scheduleSync(60);
      return;
    }

    if (msg.type === 'EVENT_DETAIL' && msg.eventDetail && msg.eventId) {
      loadCache().then(() => {
        storeResolvedDetail(msg.eventId, msg.eventDetail, null);
        if (extensionEnabled && isSearchPage()) refreshCurrentView();
      });
      return;
    }

    if (msg.type === 'ROUTE_CHANGE' && window.location.href !== lastKnownHref) {
      lastKnownHref = window.location.href;
      lastFallbackKey = '';
      if (extensionEnabled) {
        syncQueryFromLocation();
        scheduleSync(120);
      }
    }
  });

  window.addEventListener('popstate', () => {
    if (window.location.href !== lastKnownHref) {
      lastKnownHref = window.location.href;
      lastFallbackKey = '';
      if (extensionEnabled) syncQueryFromLocation();
    }
    if (extensionEnabled) scheduleSync(120);
  });

  // Open native IEEE conference titles in a new tab so filters remain intact.
  document.addEventListener(
    'click',
    (event) => {
      if (!extensionEnabled || !isSearchPage()) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('#ieee-df-bar, #ieee-df-all-wrap, .ieee-df-badge-wrap, .item-icons, button, input, select, label, a')) {
        return;
      }
      const card = target.closest('#searchresult > .conference-item');
      if (!card || !target.closest('.item-title')) return;
      const id = card.dataset.ieeeDfId || '';
      if (!/^\d+$/.test(id)) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      window.open(`${DETAIL_URL_BASE}${encodeURIComponent(id)}`, '_blank', 'noopener,noreferrer');
    },
    true
  );

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(() => {
      if (isApplyingDom || !extensionEnabled) return;
      if (window.location.href !== lastKnownHref) {
        lastKnownHref = window.location.href;
        lastFallbackKey = '';
      }
      scheduleSync(100);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.type === 'SET_ENABLED') {
        setExtensionEnabled(message.enabled);
      }
    });
  } catch {
    // Ignore invalidated context.
  }

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes && changes[ENABLED_KEY]) {
        setExtensionEnabled(changes[ENABLED_KEY].newValue !== false);
      }
    });
  } catch {
    // Ignore invalidated context.
  }

  loadEnabledState().then((enabled) => {
    startObserver();
    if (enabled) scheduleSync(50);
  });
})();
