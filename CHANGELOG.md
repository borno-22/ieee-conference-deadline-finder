# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.0] - 2026-12-30

### Added
- Toolbar icon click toggle to enable or disable the extension at any time (with matching ON/OFF icons and `OFF` badge, persisted across browser restarts and tabs).
- Compact inline logo inside the search filter toolbar.
- `Conference Website ↗` anchor link directly above `Sponsors` matching IEEE's italic metadata styling.
- Paired compact deadline pills (`Submission: <date> • <days left>` / `Expired: <date>` + `PAPER` / `ABSTRACT` / `FINAL PAPER`).
- Full-month card date formatting (e.g., `30 March 2027`) while preserving IEEE's native date formats everywhere else.
- Zero-dependency release packager (`npm run build`) producing a clean `.zip` archive and `.sha256` checksum.

### Changed
- Restored 1:1 visual parity with native IEEE conference cards (title font/weight, orange search-term highlight, spacing, calendar/share icons, `Sponsors`, blue `Field of Interest`, and borderless alternating rows).
- Locked submission/type card typography to `11px` / `9.5px` inside `22px` pills with uniform `1px` borders and semantic colors (removed left accent bars).
- Removed the hover tooltip card for a cleaner browsing experience.
- Fixed button text contrast on active `Filters` and `Export CSV` buttons.

## [2.0.0] - 2026-12-30

### Added
- Full-list deadline indexing and filtering across all IEEE result pages (not just the current page).
- Silent background prefetch with persistent local caching (24h detail TTL, 6h search index TTL) and upcoming-first priority streaming on large result sets.
- Overhauled single-line toolbar with instant text search, countdown chips (`All`, `Open`, `≤ 14d`, `≤ 30d`, `≤ 60d`, `≤ 90d`), collapsible 3-column filter drawer, and removable active filter chips.
- Stale CFP detection and exclusion toggle (`> 1 year old` on future conferences).
- Multi-sort options (`IEEE Default`, `Soonest Deadline`, `Latest Deadline`, `Conference Start Date`, `Title A–Z`) and configurable page size (`10`, `20`, `50`).
- Conference links open in a new tab so active search filters stay intact.

## [1.0.0] - 2026-12-30

### Added
- Initial Manifest V3 extension for IEEE Conference Search.
- Paper submission deadline badges, basic date filtering, sorting, SPA/pagination resilience, and RFC 4180 CSV export.
