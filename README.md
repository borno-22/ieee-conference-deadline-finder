<div align="center">
  <img src="extension/icons/icon128.png" alt="IEEE Conference Deadline Finder logo" width="72" height="72" />
  <h1>IEEE Conference Deadline Finder</h1>
  <p>Submission deadline badges, full-list filtering, sorting, external website links, and CSV export for IEEE Conference Search.</p>
  <p>
    <img src="https://img.shields.io/badge/manifest-v3-00629b?style=flat-square" alt="Manifest V3" />
    <img src="https://img.shields.io/badge/version-2.1.0-00629b?style=flat-square" alt="Version 2.1.0" />
    <img src="https://img.shields.io/badge/browser-Chrome%20%7C%20Edge%20%7C%20Brave-334155?style=flat-square" alt="Chrome, Edge, Brave" />
    <img src="https://img.shields.io/badge/license-MIT-146c3b?style=flat-square" alt="MIT License" />
  </p>
  <p>
    <a href="#installation">Install</a> ·
    <a href="#features">Features</a> ·
    <a href="#screenshots">Screenshots</a> ·
    <a href="#usage">Usage</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#building--verification">Build</a>
  </p>
</div>

IEEE Conference Search does not display paper submission deadlines on the search results page. **IEEE Conference Deadline Finder** retrieves deadlines directly from IEEE's public conference API, filters across **all** result pages rather than only the active page, and integrates directly into IEEE's native card layout.

## Installation

1. Download `ieee-conference-deadline-finder-v2.1.0.zip` from the [latest GitHub Release](https://github.com/borno-22/ieee-conference-deadline-finder/releases/latest).
2. Open your browser's extensions page and enable **Developer mode**:
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`
3. Install using either method:
   - **Quick install (drag and drop, Chrome / Brave):** Drag `ieee-conference-deadline-finder-v2.1.0.zip` directly onto the extensions page. Chromium unpacks and loads it automatically (`manifest.json` is at the archive root).
   - **Manual install (Chrome / Edge / Brave):** Extract the `.zip` to a permanent folder, click **Load unpacked**, and select the extracted folder containing `manifest.json`.
4. Open or refresh [IEEE Conference Search](https://conferences.ieee.org/conferences_events/conferences/search?q=*&subsequent_q=&date=all&from=&to=&region=all&country=all&pos=0&sortorder=desc&sponsor=&sponsor_type=all&state=all&field_of_interest=all&sortfield=relevance).

> **Browser restriction:** Chrome, Edge, and Brave do not allow off-store extensions downloaded from GitHub (including `.crx` files) to silently auto-install. True one-click installation without Developer mode requires publishing the release `.zip` to the Chrome Web Store or Microsoft Edge Add-ons.

<details>
<summary>Updating &amp; verifying the download (SHA-256)</summary>

**Updating**
- **Installed via drag and drop:** Remove the old card on `chrome://extensions` and drag the new release `.zip` onto the page.
- **Installed via Load unpacked:** Extract the new release `.zip`, replace the files in your extension folder, and click the **Reload** icon on the extension card.

**Verifying the archive**

```bash
# macOS / Linux
shasum -a 256 -c ieee-conference-deadline-finder-v2.1.0.zip.sha256

# Windows (PowerShell)
Get-FileHash .\ieee-conference-deadline-finder-v2.1.0.zip -Algorithm SHA256
```

</details>

## Features

- **Full-list filtering across all pages** — indexes and resolves deadlines for every page in the active IEEE search, not only the visible page.
- **Instant repeat searches** — caches resolved deadlines for 24 hours and search indexes for 6 hours in `chrome.storage.local`.
- **Semantic deadline pills** — green (`> 14` days left), amber (`0–14` days left), red (`Expired`), dashed orange (`Stale` CFP), slate (`Not listed`), rendered in `22px` bordered pills without hover popovers.
- **Stale CFP detection** — flags and optionally hides call-for-papers dates more than 365 days in the past on upcoming conferences.
- **Flexible sorting** — `IEEE Default`, `Soonest Deadline`, `Latest Deadline`, `Conference Start Date`, or `Title (A–Z)`.
- **External conference links** — adds an italic `Conference Website ↗` link directly above `Sponsors` whenever IEEE provides a URL.
- **New-tab navigation** — opens conference detail pages in a new tab so your search tab and filters stay intact.
- **CSV export** — generates an RFC 4180 escaped `.csv` of all currently matching conferences (`Conference ID`, `Title`, `Conference Dates`, `Location`, `Primary Deadline Type`, `Submission Deadline`, `Days Remaining`, `All Dates Found`, `IEEE Detail URL`, `External Website`).
- **Native compatibility** — works alongside IEEE pagination, sorting, Refine Search facets, Field of Interest links, calendar/share controls, and Map view.

## Screenshots

### Deadline Badges & Native IEEE Layout
Compact color-coded deadline pills (`Open`, `Closing soon`, `Expired`) and submission type chips (`PAPER` / `ABSTRACT` / `FINAL PAPER`) appear beneath each conference's date line, with a `Conference Website ↗` link above `Sponsors`. All default IEEE card details remain unchanged.

![Search results with deadline badges](docs/screenshots/search-results.png)

### Filter Drawer
Click **Filters** to set custom date windows, filter by deadline status or type, hide unlisted deadlines, exclude stale CFPs (`> 1 year old` on future conferences), and adjust sorting, scope, and page size.

![Expanded filter drawer](docs/screenshots/filter-drawer.png)

### Full-List Filtered Results
Filtering evaluates every page of the active IEEE query while preserving native IEEE card styling (orange query highlights, calendar/share icons, blue `Field of Interest`, and alternating row backgrounds).

![Full-list filtered results](docs/screenshots/filtered-results.png)

### Priority Streaming on Large Queries
For broad queries (such as `q=*` with 1,400+ conferences), upcoming conferences are checked first so matching results appear right away alongside live progress and ETA.

![Streaming search progress on broad query](docs/screenshots/streaming-search.png)

### One-Click Disable
Click the extension icon in the toolbar to toggle it **OFF** at any time. IEEE Conference Search returns cleanly to its default state.

![Disabled state showing untouched IEEE page](docs/screenshots/disabled-state.png)

## Usage

| Control | Description |
| --- | --- |
| Search box | Instant client-side filter by title, topic, city, country, or sponsor (`70 ms` debounce) |
| Quick chips | `All`, `Open`, `≤ 14d`, `≤ 30d`, `≤ 60d`, `≤ 90d` |
| **Filters** | Date window, deadline status, deadline type, hygiene toggles, sort order, scope (`All Results` / `Current Page`), and page size (`10` / `20` / `50`) |
| **Export CSV** | Exports every currently matching conference to CSV |
| **Stop / Resume** | Pauses or resumes background scanning on large result sets |
| **Clear Cache & Rescan** | Purges both local caches and re-fetches fresh data from IEEE |
| Toolbar icon | Toggles the extension **ON** / **OFF** (displays an `OFF` badge when disabled) |

## Architecture

The extension follows Manifest V3's isolated execution model with three runtime contexts and two IEEE public API endpoints.

```mermaid
flowchart LR
  subgraph Page["IEEE Conference Search Tab"]
    subgraph Main["MAIN World (document_start)"]
      INT["interceptor.js\nXHR / fetch & History hooks"]
    end
    subgraph Isolated["Isolated World (document_idle)"]
      CS["content.js\nState, queues, filters, DOM"]
      CSS["styles.css\nScoped ieee-df-* rules"]
    end
  end

  subgraph SW["Extension Service Worker"]
    BG["background.js\nAPI proxy, retries, ON/OFF icon"]
  end

  STORE[("chrome.storage.local\nieeeDfCacheV1 (24h)\nieeeDfSearchIndexV1 (6h)\nieeeDfEnabled")]
  API["conference-api.ieee.org\nPOST /public/searchfacet\nGET /public/details?id={id}"]

  INT -- "window.postMessage\n(SEARCH_RESULTS / EVENT_DETAIL / ROUTE_CHANGE)" --> CS
  CS -- "chrome.runtime.sendMessage\n(FETCH_SEARCH / FETCH_DETAIL / GET_ENABLED)" --> BG
  BG -- "SET_ENABLED broadcast" --> CS
  BG -- "HTTPS (15s timeout, 1 retry)" --> API
  CS <--> STORE
  BG <--> STORE
  CSS -.-> CS
```

### Component Breakdown

| File | Execution Context | Responsibility |
| --- | --- | --- |
| `extension/manifest.json` | Extension metadata | Declares Manifest V3 entry points, minimal permissions (`storage`, `https://conference-api.ieee.org/*`), and icon sets. |
| `extension/interceptor.js` | `MAIN` world (`document_start`) | Passively observes Angular `XMLHttpRequest` and `fetch` calls to `searchfacet` / `details`, and notifies the content script on `history.pushState` / `replaceState` route changes. Never blocks or mutates IEEE requests. |
| `extension/content.js` | Isolated world (`document_idle`) | Manages query state, DOM mapping (matching IEEE cards to search payloads since event IDs are not rendered in IEEE's DOM), bounded concurrency queues, deadline extraction, caching, filtering, sorting, CSV export, and clean teardown when disabled. |
| `extension/background.js` | MV3 service worker | Executes cross-origin requests to `conference-api.ieee.org` with a 15-second timeout and one retry on `429`/`502`/`503`/`504`, handles toolbar click toggling, updates ON/OFF icons and badge, and broadcasts state changes to open IEEE tabs. |
| `extension/styles.css` | Isolated world stylesheet | Scoped `ieee-df-*` styling aligned with IEEE's loaded `Formata-Light` / `Formata-Regular` fonts and native card layout, avoiding global side effects. |
| `extension/icons/` | Extension assets | `16`, `32`, `48`, and `128 px` PNG icons for both active (ON) and disabled (OFF) states. |

### Data Flow & Storage

1. **Search capture & pagination:** As IEEE loads results, `interceptor.js` forwards `searchfacet` payloads (skipping count-only responses where `results` is `null`) to `content.js`. On full-list scans, `content.js` preserves IEEE's raw query encoding and requests remaining pages via `background.js`.
2. **Bounded concurrency:**
   - Visible native page details: up to `4` concurrent requests
   - Full-list search paging: up to `10` concurrent requests
   - Full-list detail resolution: up to `14` concurrent requests
3. **Upcoming-first scheduling:** Conferences with `startDate >= today` are queued ahead of past conferences so open deadlines stream into the filtered view first, throttled at `140 ms` per UI update.
4. **Deadline selection priority:** Extracts submission dates in order — (1) Full Paper / Paper / Manuscript, (2) General / Call for Papers, (3) Abstract, (4) Final Paper / Camera-Ready — and distinguishes between found deadlines, unlisted entries, and retryable fetch errors.
5. **Local persistence (`chrome.storage.local`):**
   - `ieeeDfCacheV1` — resolved conference details (`24h` TTL, capped at `5,000` entries)
   - `ieeeDfSearchIndexV1` — query-to-conference-ID indexes (`6h` TTL, capped at `12` queries, stale-while-revalidate after `15m`)
   - `ieeeDfEnabled` — boolean toolbar toggle state (defaults to `true`)
6. **Non-destructive teardown:** Toggling the toolbar icon **OFF** removes all injected UI (`#ieee-df-bar`, `#ieee-df-all-wrap`, deadline pills, and `Conference Website` rows), restores native card visibility/order, and halts all extension API requests.

## Building & Verification

```bash
# Build release archive + SHA-256 checksum into dist/
npm run build

# Install devDependencies and run live Chromium verification suite
npm install
npm run verify
```

`scripts/build-release.mjs` has zero external dependencies, validates every path in `extension/manifest.json`, and outputs `dist/ieee-conference-deadline-finder-v<version>.zip` with POSIX paths and `manifest.json` at the root — ready for GitHub Releases, the Chrome Web Store, and Microsoft Edge Add-ons.

## Project Structure

```text
├── extension/               # Unpacked Manifest V3 extension
│   ├── icons/               # ON/OFF icons (16, 32, 48, 128 px)
│   ├── background.js        # Service worker (API proxy & ON/OFF toggle)
│   ├── content.js           # Core logic, UI injection, filtering, sorting, CSV export
│   ├── interceptor.js       # Page-world listener for IEEE API & SPA navigation
│   ├── manifest.json        # Extension manifest (MV3)
│   └── styles.css           # Scoped styles matched to IEEE's typography
├── docs/screenshots/        # Documentation screenshots
├── scripts/
│   └── build-release.mjs    # Zero-dependency release archive packager
├── tests/
│   └── verify-extension.mjs # Live Chromium verification suite
├── CHANGELOG.md
├── CONTRIBUTING.md
├── LICENSE
└── package.json
```

## Permissions & Privacy

- **`storage`** — caches resolved deadline metadata and stores the ON/OFF toggle locally in `chrome.storage.local`.
- **`https://conference-api.ieee.org/*`** — fetches public IEEE conference search and detail records directly from IEEE.

No data is sent to third-party servers. There is no analytics, telemetry, or account tracking.

## Disclaimer

This is an independent open-source project and is not affiliated with, endorsed by, or officially connected to IEEE. Always confirm critical submission deadlines on the conference's official website.

## License

Released under the [MIT License](LICENSE).
