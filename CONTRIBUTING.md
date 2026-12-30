# Contributing

Thanks for helping improve **IEEE Conference Deadline Finder**.

## Local Development

1. Clone the repository and install development dependencies:
   ```bash
   npm install
   ```
2. Load the unpacked extension from `extension/` in Chrome, Edge, or Brave:
   - Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
   - Enable **Developer mode**.
   - Click **Load unpacked** and choose the `extension/` folder.
3. After making changes, click the **Reload** icon on the extension card and refresh the IEEE Conference Search tab.

## Verification

Run the live Chromium verification suite before opening a pull request:

```bash
npm run verify
```

This launches real Chromium with `extension/` loaded and verifies prefetching, filtering, CSV export, priority streaming, native IEEE controls/links, ON/OFF toggling, and zero console/network errors.

## Building a Release Package

```bash
npm run build
```

Creates `dist/ieee-conference-deadline-finder-v<version>.zip` and its `.sha256` checksum from `extension/`.

## Guidelines

- Keep `extension/` free of build artifacts, test files, and unused dependencies.
- Prefix all injected DOM IDs, classes, and storage keys with `ieee-df-` / `ieeeDf`.
- Avoid modifying native IEEE card markup or styles outside the deadline pills and `Conference Website` link.
- Keep `manifest.json` permissions minimal.
