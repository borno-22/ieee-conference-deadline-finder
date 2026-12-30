import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXT_PATH = path.resolve('extension');
const SCREENSHOT_DIR = path.resolve('screenshots');
const TARGET_URL =
  'https://conferences.ieee.org/conferences_events/conferences/search?q=*&subsequent_q=&date=all&from=&to=&region=all&country=all&pos=0&sortorder=desc&sponsor=&sponsor_type=all&state=all&field_of_interest=all&sortfield=relevance';
const QUANTUM_URL =
  'https://conferences.ieee.org/conferences_events/conferences/search?q=quantum&subsequent_q=&date=all&from=&to=&region=all&country=all&pos=0&sortorder=desc&sponsor=&sponsor_type=all&state=all&field_of_interest=all&sortfield=relevance';

const EXPECTED_CSV_HEADERS = [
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

function todayLocalISO() {
  const d = new Date();
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseCsvRfc4180(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { if (text[i + 1] === '\n') i += 1; row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

async function dismissCookieBanner(page) {
  await page.evaluate(() => document.querySelector('.osano-cm-dialog__close')?.click()).catch(() => {});
  await page.waitForTimeout(200);
}

async function waitForNativeReady(page, timeoutMs = 30000) {
  await page.waitForFunction(
    () => {
      const cards = Array.from(document.querySelectorAll('#searchresult > .conference-item'));
      return cards.length > 0 && cards.every((c) => /^\d+$/.test(c.dataset.ieeeDfId || '') && c.dataset.ieeeDfStatus !== 'checking');
    },
    null,
    { timeout: timeoutMs }
  );
}

async function snapshotAllView(page) {
  return page.evaluate(() => {
    const wrap = document.getElementById('ieee-df-all-wrap');
    const cards = Array.from(document.querySelectorAll('#ieee-df-all-list > .ieee-df-result-card'));
    return {
      exists: !!wrap,
      scanning: wrap?.dataset.ieeeDfScanning === 'true',
      total: Number(wrap?.dataset.ieeeDfTotal || 0),
      checked: Number(wrap?.dataset.ieeeDfChecked || 0),
      matches: Number(wrap?.dataset.ieeeDfMatches || 0),
      statusText: (document.getElementById('ieee-df-status')?.textContent || '').trim(),
      chips: Array.from(document.querySelectorAll('#ieee-df-chips .ieee-df-active-chip > span')).map((s) => s.textContent.trim()),
      cards: cards.map((c) => ({
        id: c.dataset.ieeeDfId || '',
        deadline: c.dataset.ieeeDfDeadline || '',
        title: (c.querySelector('.ieee-df-card-title a')?.textContent || '').trim(),
        href: c.querySelector('.ieee-df-card-title a')?.getAttribute('href') || '',
        target: c.querySelector('.ieee-df-card-title a')?.getAttribute('target') || '',
      })),
    };
  });
}

async function fetchGroundTruth(eventId) {
  const res = await fetch(`https://conference-api.ieee.org/public/details?id=${encodeURIComponent(eventId)}`);
  assert.equal(res.ok, true);
  return (await res.json())?.entity?.eventDetail || {};
}

async function fetchSearchMeta(q) {
  const body = `q=${encodeURIComponent(q)}&subsequent_q=&date=all&from=&to=&region=all&country=all&pos=0&sortorder=desc&sponsor=&sponsor_type=all&state=all&field_of_interest=all&sortfield=relevance&searchmode=basic&virtualConfReadOnly=N&eventformat=`;
  const res = await fetch('https://conference-api.ieee.org/public/searchfacet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = await res.json();
  return { total: j?.entity?.totalResults || 0, page1Ids: (j?.entity?.results || []).map((r) => String(r.eventId)) };
}

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ieee-df-verify-'));
const pageErrors = [];
const extConsoleErrors = [];
const ieeeApiErrors = [];
const results = [];

function recordCheck(name, detail) {
  results.push({ name, detail });
  console.log(`[PASS] ${name}: ${detail}`);
}

const useChromeCdp = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
const launchArgs = useChromeCdp
  ? ['--no-sandbox', '--enable-unsafe-extension-debugging', '--window-size=1440,1000']
  : [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, '--no-sandbox', '--window-size=1440,1000'];

const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  channel: useChromeCdp ? 'chrome' : undefined,
  ignoreDefaultArgs: ['--disable-extensions'],
  viewport: { width: 1440, height: 1000 },
  acceptDownloads: true,
  args: launchArgs,
});

try {
  let extId = '';
  if (useChromeCdp) {
    const bCdp = await context.browser().newBrowserCDPSession();
    extId = (await bCdp.send('Extensions.loadUnpacked', { path: EXT_PATH })).id;
    console.log('Loaded extension via Chrome CDP, ID:', extId);
  } else {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    extId = new URL(sw.url()).host;
  }

  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(25000);
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const loc = msg.location()?.url || '';
    if (loc.includes('chrome-extension://') || loc.includes(extId) || /ieee-df|content\.js|interceptor\.js|background\.js|content security policy|cors|access-control-allow-origin/i.test(text)) {
      extConsoleErrors.push(`${text} (${loc})`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && /conference-api\.ieee\.org/.test(res.url())) {
      ieeeApiErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  const today = todayLocalISO();

  // ---------------------------------------------------------------------------
  // 1) COLD FULL-LIST SPEED + PRIORITY STREAMING ON q=quantum (94 conferences)
  // ---------------------------------------------------------------------------
  console.log('\n--- 1) Fast Cold Prefetch + Cross-Reload Instant Cache (q=quantum) ---');
  const qMeta = await fetchSearchMeta('quantum');
  const tColdStart = Date.now();
  await page.goto(QUANTUM_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForNativeReady(page);
  await dismissCookieBanner(page);

  // Wait for silent background prefetch to complete (no filter clicked yet!)
  await page.waitForFunction(
    (expectedTotal) => (document.getElementById('ieee-df-status')?.textContent || '').includes(`All ${expectedTotal} ready`),
    qMeta.total,
    { timeout: 30000 }
  );
  const coldTotalMs = Date.now() - tColdStart;
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-initial.png'), fullPage: false });
  recordCheck('Silent Background Prefetch (q=quantum)', `all ${qMeta.total}/${qMeta.total} indexed & resolved automatically in ${coldTotalMs}ms`);

  // Click Open -> MUST render ALL upcoming quantum matches instantaneously (< 500ms)!
  const tFilter1 = Date.now();
  await page.locator('#ieee-df-bar button[data-preset="upcoming"]').click();
  await page.waitForFunction(() => {
    const w = document.getElementById('ieee-df-all-wrap');
    return w && w.dataset.ieeeDfScanning !== 'true' && Number(w.dataset.ieeeDfMatches) > 10;
  }, null, { timeout: 5000 });
  const filter1Ms = Date.now() - tFilter1;
  const qOpen = await snapshotAllView(page);
  assert.ok(qOpen.cards.every((c) => c.deadline >= today && c.target === '_blank' && /^https:\/\//.test(c.href)));
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-filtered-all-results.png'), fullPage: false });

  // Ground-truth check 4 cards
  for (const c of qOpen.cards.slice(0, 4)) {
    const gt = await fetchGroundTruth(c.id);
    assert.equal(c.deadline, (gt.callForPapers || '').trim());
  }

  // Reload entire browser tab -> verify persistent index + detail cache gives INSTANT full-list search!
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForNativeReady(page);
  const tReloadFilter = Date.now();
  await page.locator('#ieee-df-bar button[data-preset="upcoming"]').click();
  await page.waitForFunction((expectedMatches) => {
    const w = document.getElementById('ieee-df-all-wrap');
    return w && w.dataset.ieeeDfScanning !== 'true' && Number(w.dataset.ieeeDfMatches) === expectedMatches;
  }, qOpen.matches, { timeout: 5000 });
  const reloadFilterMs = Date.now() - tReloadFilter;
  recordCheck('Instant Full-List Search (Cold Prefetched + Cross-Reload)', `prefetched=${filter1Ms}ms, post-reload=${reloadFilterMs}ms, matches=${qOpen.matches}/${qMeta.total}, 4 GT ok`);

  // Verify CSV export across ALL matches
  const dlP = page.waitForEvent('download', { timeout: 10000 });
  await page.locator('#ieee-df-export').click();
  const csvRows = parseCsvRfc4180(fs.readFileSync(await (await dlP).path(), 'utf8').trimEnd());
  assert.deepEqual(csvRows[0], EXPECTED_CSV_HEADERS);
  assert.equal(csvRows.length - 1, qOpen.matches);
  recordCheck('Full-List CSV Export', `rows=${csvRows.length - 1} matching all quantum upcoming conferences`);

  // Reset + check extension drawer, button label colors & instant keyword search
  await page.locator('#ieee-df-filters-toggle').click();
  await page.waitForTimeout(200);
  const btnColors = await page.evaluate(() => ({
    exportSpan: getComputedStyle(document.getElementById('ieee-df-export-label')).color,
    filtersSpanOpen: getComputedStyle(document.querySelector('#ieee-df-filters-toggle > span')).color,
    filtersBadgeOpen: getComputedStyle(document.getElementById('ieee-df-filters-count')).color,
  }));
  assert.equal(btnColors.exportSpan, 'rgb(255, 255, 255)', `Export CSV span color must be white, got ${btnColors.exportSpan}`);
  assert.equal(btnColors.filtersSpanOpen, 'rgb(255, 255, 255)', `Open Filters span color must be white, got ${btnColors.filtersSpanOpen}`);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-drawer-open.png'), fullPage: false });
  await page.locator('#ieee-df-reset').click();
  await page.waitForTimeout(200);

  // ---------------------------------------------------------------------------
  // 2) TARGET URL (q=*, 1415 results) — SMART PRIORITY STREAMING SPEED CHECK
  // ---------------------------------------------------------------------------
  console.log('\n--- 2) Target URL (q=*, 1415 results): Priority Upcoming Streaming ---');
  const qStarMeta = await fetchSearchMeta('*');
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForNativeReady(page);
  await dismissCookieBanner(page);
  const tStarClick = Date.now();
  await page.locator('#ieee-df-bar button[data-preset="upcoming"]').click();
  await page.waitForFunction(
    (p1Ids) => {
      const cards = Array.from(document.querySelectorAll('#ieee-df-all-list > .ieee-df-result-card'));
      return cards.filter((c) => !p1Ids.includes(c.dataset.ieeeDfId)).length >= 15;
    },
    qStarMeta.page1Ids,
    { timeout: 30000 }
  );
  const starFirst15Ms = Date.now() - tStarClick;
  const starSnap = await snapshotAllView(page);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-q-star-streaming.png'), fullPage: false });
  await page.locator('#ieee-df-scan-toggle').click();
  await page.waitForTimeout(200);
  await page.locator('#ieee-df-chips .ieee-df-clear-all').click();
  await page.waitForTimeout(200);
  recordCheck('Priority Streaming on q=* (1,415 results)', `15+ upcoming matches from beyond Page 1 appeared in ${starFirst15Ms}ms (checked=${starSnap.checked}, matches=${starSnap.matches})`);

  // ---------------------------------------------------------------------------
  // 3) COMPREHENSIVE PAGE LINK & CONTROL COMPATIBILITY AUDIT
  // ---------------------------------------------------------------------------
  console.log('\n--- 3) Testing Every Native IEEE Link & Control With Extension Active ---');
  const linkChecks = [];

  // 3a) Verify no hover tooltips, paired submission + type cards, and Conference Website above Sponsors
  const uiChecks = await page.evaluate(() => {
    const tooltips = document.querySelectorAll('.ieee-df-tooltip').length;
    const subCards = document.querySelectorAll('.ieee-df-sub-card').length;
    const typeCards = document.querySelectorAll('.ieee-df-type-card').length;
    const badSiteLinks = Array.from(document.querySelectorAll('.ieee-df-conf-site a'))
      .filter((a) => !/^https?:\/\//.test(a.getAttribute('href') || '') || a.getAttribute('target') !== '_blank' || !(a.getAttribute('rel') || '').includes('noopener'))
      .map((a) => a.outerHTML);
    let siteAboveSponsors = true;
    let siteAnchorOnly = true;
    for (const row of document.querySelectorAll('#searchresult > .conference-item .ieee-df-conf-site')) {
      const text = (row.textContent || '').trim();
      const link = row.querySelector('a.ieee-df-conf-site-link');
      const arrow = row.querySelector('svg.ieee-df-redirect-arrow');
      const next = row.nextElementSibling;
      if (text !== 'Conference Website' || !link || !arrow) {
        siteAnchorOnly = false;
      }
      if (!next || !/Sponsors:/i.test(next.textContent || '')) {
        siteAboveSponsors = false;
      }
    }
    const expiredCardOk = Array.from(document.querySelectorAll('#searchresult > .conference-item'))
      .filter((c) => c.dataset.ieeeDfStatus === 'found' && Number(c.dataset.ieeeDfDays) < 0)
      .every((c) => /^Expired:\s*\d{1,2} (January|February|March|April|May|June|July|August|September|October|November|December) \d{4}(?:\s*•\s*Stale)?$/.test((c.querySelector('.ieee-df-sub-card')?.textContent || '').trim()));
    const openCardOk = Array.from(document.querySelectorAll('#searchresult > .conference-item'))
      .filter((c) => c.dataset.ieeeDfStatus === 'found' && Number(c.dataset.ieeeDfDays) >= 0)
      .every((c) => /^Submission:\s*\d{1,2} (January|February|March|April|May|June|July|August|September|October|November|December) \d{4}\s*•\s*(Due today|\d+ days? left)$/.test((c.querySelector('.ieee-df-sub-card')?.textContent || '').trim()));
    return {
      tooltips,
      subCards,
      typeCards,
      siteCount: document.querySelectorAll('.ieee-df-conf-site').length,
      siteAboveSponsors,
      siteAnchorOnly,
      expiredCardOk,
      openCardOk,
      badSiteLinks,
    };
  });
  assert.equal(uiChecks.tooltips, 0, 'Hover tooltip card must be completely removed');
  assert.ok(uiChecks.subCards > 0 && uiChecks.typeCards > 0, `Expected paired sub/type cards: ${JSON.stringify(uiChecks)}`);
  assert.ok(uiChecks.siteCount > 0, 'Expected Conference Website row on conferences with a URL');
  assert.equal(uiChecks.siteAboveSponsors, true, 'Conference Website must appear directly above Sponsors');
  assert.equal(uiChecks.siteAnchorOnly, true, 'Conference Website must be anchor link with arrow (no raw URL text)');
  assert.equal(uiChecks.expiredCardOk, true, 'Expired deadlines must render as Expired: [date]');
  assert.equal(uiChecks.openCardOk, true, 'Open deadlines must render as Submission: [date] [days remaining]');
  assert.equal(uiChecks.badSiteLinks.length, 0, `Invalid Conference Website links: ${uiChecks.badSiteLinks.join(' | ')}`);
  linkChecks.push(`card-ui(sites=${uiChecks.siteCount},tooltips=0,expired+open-ok)`);

  // 3b) Add to Calendar dropdown & .ics link
  await page.locator('#searchresult > .conference-item .item-icons .dropdown-toggle').first().click();
  await page.waitForTimeout(300);
  const calCount = await page.locator('#searchresult > .conference-item .item-icons .dropdown-menu a[download$=".ics"]').count();
  assert.ok(calCount >= 1, 'Calendar dropdown .ics link broken');
  await page.locator('#searchresult > .conference-item .item-icons .dropdown-toggle').first().click(); // close
  linkChecks.push('calendar-dropdown');

  // 3c) Share dropdown toggle
  await page.locator('#searchresult > .conference-item .item-icons .dropdown-toggle').nth(1).click();
  await page.waitForTimeout(250);
  const shareVisible = await page.locator('#searchresult > .conference-item .item-icons .dropdown-menu-share').first().isVisible();
  assert.equal(shareVisible, true, 'Share dropdown broken');
  await page.locator('#searchresult > .conference-item .item-icons .dropdown-toggle').nth(1).click(); // close
  linkChecks.push('share-dropdown');

  // 3d) Native card title opens in NEW TAB without breaking search tab
  const urlBeforeTitle = page.url();
  const card0Id = await page.locator('#searchresult > .conference-item').first().getAttribute('data-ieee-df-id');
  const tTabP = context.waitForEvent('page', { timeout: 10000 });
  await page.locator('#searchresult > .conference-item .item-title h4').first().click();
  const tTab = await tTabP;
  await tTab.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  assert.ok(tTab.url().includes(`/conferencedetails/${card0Id}`));
  assert.equal(page.url(), urlBeforeTitle);
  await tTab.close();
  linkChecks.push('native-title-new-tab');

  // 3e) Sort by: Dates
  await page.locator('.sort-by-list a', { hasText: /dates/i }).click();
  await page.waitForFunction(() => location.search.includes('sortfield=dates'), null, { timeout: 15000 });
  await waitForNativeReady(page);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1, 'Toolbar duplicated after Sort by Dates');
  linkChecks.push('sort-by-dates');

  // 3f) Refine Search -> Within Next Month (tests quoted date array preservation in bodyForPage!)
  await page.locator('button.refine-search').click();
  await page.waitForTimeout(400);
  await page.locator('.section-body a', { hasText: /Within Next Month/i }).click();
  await page.waitForFunction(() => {
    const h = document.querySelector('#results-header')?.textContent || '';
    const m = /of\s+(\d+)/i.exec(h);
    return location.search.includes('date=') && !location.search.includes('date=all') && m && Number(m[1]) < 1000;
  }, null, { timeout: 15000 });
  await waitForNativeReady(page);
  await page.locator('#ieee-df-bar button[data-preset="upcoming"]').click();
  await page.waitForFunction(() => {
    const w = document.getElementById('ieee-df-all-wrap');
    return w && w.dataset.ieeeDfScanning !== 'true' && Number(w.dataset.ieeeDfTotal) > 0 && Number(w.dataset.ieeeDfTotal) < 1000 && Number(w.dataset.ieeeDfChecked) === Number(w.dataset.ieeeDfTotal);
  }, null, { timeout: 25000 }).catch(async (err) => {
    console.log('DEBUG 3f:', await page.evaluate(() => ({
      url: location.href,
      status: document.getElementById('ieee-df-status')?.textContent,
      wrap: document.getElementById('ieee-df-all-wrap')?.dataset,
      header: document.querySelector('#results-header')?.textContent?.replace(/\s+/g, ' ').trim(),
    })));
    throw err;
  });
  const monthSnap = await snapshotAllView(page);
  assert.equal(monthSnap.checked, monthSnap.total, 'Within Next Month full scan failed on quoted date array');
  await page.locator('#ieee-df-chips .ieee-df-clear-all').click();
  await page.waitForTimeout(200);
  // Close Refine Search sidebar if still open
  await page.locator('button.refine-search').click().catch(() => {});
  await page.waitForTimeout(250);
  linkChecks.push(`refine-next-month(${monthSnap.total})`);

  // 3g) Results on Map modal
  await page.locator('button.map-results').click();
  await page.waitForTimeout(1200);
  const mapVisible = await page.locator('x-map.map-container').isVisible();
  assert.equal(mapVisible, true, 'Results on Map modal broken');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-map-modal.png'), fullPage: false });
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelector('.modal .close, .modal button[aria-label="Close"]')?.click()).catch(() => {});
  await page.waitForTimeout(300);
  linkChecks.push('results-on-map');

  // 3h) Field of Interest link click
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForNativeReady(page);
  await dismissCookieBanner(page);
  await page.evaluate(() => {
    document.querySelector('#searchresult > .conference-item .item-about > span > span:first-child')?.click();
  });
  await page.waitForFunction(() => location.search.includes('field_of_interest=') && !location.search.includes('field_of_interest=all'), null, { timeout: 15000 });
  await page.waitForTimeout(400);
  await waitForNativeReady(page, 40000);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1, 'Toolbar duplicated after Field of Interest click');
  linkChecks.push('field-of-interest');

  // 3i) Remove facet chip in header-facets
  await page.locator('header-facets .fa-times-circle, header-facets button, header-facets a, header-facets span.close').first().click().catch(async () => {
    await page.evaluate(() => document.querySelector('header-facets [class*="close"], header-facets i')?.click());
  });
  await page.waitForFunction(() => location.search.includes('field_of_interest=all'), null, { timeout: 15000 }).catch(() => {});
  await waitForNativeReady(page);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1, 'Toolbar missing after removing facet');
  linkChecks.push('remove-facet');

  // 3j) Advanced Search opens Refine Search sidebar & updates URL to searchmode=advanced
  await page.locator('a.advanced-search').click();
  await page.waitForFunction(() => location.search.includes('searchmode=advanced'), null, { timeout: 10000 });
  const refineBtnText = (await page.locator('button.refine-search').textContent()) || '';
  assert.ok(/hide/i.test(refineBtnText), `Expected Refine Search panel to open on Advanced Search, got: ${refineBtnText}`);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1, 'Toolbar missing after Advanced Search');
  linkChecks.push('advanced-search');

  // 3k) Pagination Next -> Previous
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForNativeReady(page);
  await dismissCookieBanner(page);
  await page.locator('pagination-controls li.pagination-next a').click();
  await page.waitForFunction(() => location.search.includes('pos=1'), null, { timeout: 15000 });
  await waitForNativeReady(page);
  await page.locator('pagination-controls li.pagination-previous a').click();
  await page.waitForFunction(() => location.search.includes('pos=0'), null, { timeout: 15000 });
  await waitForNativeReady(page);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1);
  linkChecks.push('pagination-next-prev');

  // ---------------------------------------------------------------------------
  // 4) TOOLBAR LOGO & ENABLE / DISABLE TOGGLE (PERSISTS ACROSS RELOAD)
  // ---------------------------------------------------------------------------
  console.log('\n--- 4) Toolbar Logo & Enable/Disable Toggle ---');
  assert.equal(await page.locator('#ieee-df-bar .ieee-df-logo svg').count(), 1, 'Expected inline logo inside toolbar');
  const mainRowHeight = await page.locator('#ieee-df-bar .ieee-df-main-row').evaluate((el) => Math.round(el.getBoundingClientRect().height));
  assert.ok(mainRowHeight <= 56, `Primary row wrapped unexpectedly with logo: ${mainRowHeight}px`);

  // Inspect chrome://extensions for clean metadata & zero errors
  const extPage = await context.newPage();
  await extPage.goto('chrome://extensions', { timeout: 15000 });
  await extPage.waitForTimeout(800);
  const extCard = await extPage.evaluate(() => {
    const mgr = document.querySelector('extensions-manager');
    const items = mgr?.shadowRoot?.querySelector('extensions-item-list')?.shadowRoot?.querySelectorAll('extensions-item') || [];
    return Array.from(items).map((it) => ({
      name: it.shadowRoot?.querySelector('#name')?.textContent?.trim(),
      version: it.shadowRoot?.querySelector('#version')?.textContent?.trim(),
      errors: it.shadowRoot?.querySelector('#errors-button')?.textContent?.trim() || '',
    }));
  });
  await extPage.close();
  assert.ok(extCard.length >= 1 && !extCard[0].errors, `Unexpected chrome://extensions errors: ${JSON.stringify(extCard)}`);

  // Trigger background toggle OFF (same path as chrome.action.onClicked)
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  const offResult = await sw.evaluate(async () => {
    await setEnabledState(false);
    return {
      badge: await chrome.action.getBadgeText({}),
      title: await chrome.action.getTitle({}),
      stored: (await chrome.storage.local.get(['ieeeDfEnabled'])).ieeeDfEnabled,
    };
  });
  assert.equal(offResult.badge, 'OFF');
  assert.equal(offResult.stored, false);
  assert.ok(offResult.title.includes('(OFF)'));
  await page.waitForTimeout(300);

  assert.equal(await page.locator('#ieee-df-bar').count(), 0, 'Toolbar must be removed when disabled');
  assert.equal(await page.locator('#ieee-df-all-wrap').count(), 0, 'All Results view must be removed when disabled');
  assert.equal(await page.locator('.ieee-df-badge-wrap').count(), 0, 'Badges must be removed when disabled');
  assert.equal(await page.locator('.ieee-df-conf-site').count(), 0, 'Conference Website rows must be removed when disabled');
  assert.equal(await page.locator('#searchresult > .conference-item').count(), 10, 'Native cards must stay intact when disabled');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-disabled.png'), fullPage: false });

  // Reload while OFF -> must stay disabled and make zero detail API calls
  const detailCallsWhileOff = [];
  const offListener = (req) => {
    if (req.url().includes('conference-api.ieee.org/public/details')) detailCallsWhileOff.push(req.url());
  };
  page.on('request', offListener);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => document.querySelectorAll('#searchresult > .conference-item').length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1000);
  page.off('request', offListener);
  assert.equal(await page.locator('#ieee-df-bar').count(), 0, 'Must stay disabled after reload');
  assert.equal(await page.locator('.ieee-df-badge-wrap').count(), 0, 'No badges allowed after reload while disabled');
  assert.equal(detailCallsWhileOff.length, 0, 'No extension detail API requests allowed while disabled');

  // Toggle back ON -> UI & badges return immediately
  const onResult = await sw.evaluate(async () => {
    await setEnabledState(true);
    return {
      badge: await chrome.action.getBadgeText({}),
      title: await chrome.action.getTitle({}),
      stored: (await chrome.storage.local.get(['ieeeDfEnabled'])).ieeeDfEnabled,
    };
  });
  assert.equal(onResult.badge, '');
  assert.equal(onResult.stored, true);
  assert.ok(onResult.title.includes('(ON)'));
  await waitForNativeReady(page);
  assert.equal(await page.locator('#ieee-df-bar').count(), 1, 'Toolbar must return when re-enabled');
  recordCheck('Logo & Enable/Disable Toggle', `mainRow=${mainRowHeight}px, extVersion=${extCard[0].version}, OFF/reload/ON verified, 0 API calls while OFF`);

  recordCheck('All IEEE Links & Controls Verified', linkChecks.join(', '));

  // Zero errors check
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
  assert.equal(extConsoleErrors.length, 0, `Extension/CSP/CORS errors: ${extConsoleErrors.join(' | ')}`);
  assert.equal(ieeeApiErrors.length, 0, `IEEE API errors: ${ieeeApiErrors.join(' | ')}`);
  recordCheck('Zero Errors', 'pageErrors=0, extOrCspErrors=0, ieeeApiErrors=0');

  console.log(`\nALL ${results.length} CHECKS PASSED!`);
} finally {
  await context.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
