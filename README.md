# NewHome for YouTube

**Hide repeat recommendations on YouTube Home.**

**In development** · Version 1.0.0

NewHome is a local-first Chrome Manifest V3 extension for the **English desktop** YouTube homepage (`https://www.youtube.com/`). It remembers which cards you pass over without clicking, temporarily hides repeats on later visits, lets you restore videos at any time, and shows local feed statistics. YouTube still controls recommendation ranking.

![NewHome hides three repeat cards, shows recovery and Shield, opens Overview and Removed, restores a video and displays Settings](docs/assets/demo.gif)

_The production extension in Chrome on a sample feed with fictional videos using the Balanced preset. [Browse the full-size screenshots](docs/store-listing.md#store-media) · [Privacy policy](https://spicyfood2.github.io/newhome-for-youtube/privacy.html)_

---

## How It Works for Viewers

With the default **Gentle** preset, a pass counts once per homepage load when at least half of an eligible card stays visible for two continuous seconds in the active tab. After **three passes**, the video can be hidden on a subsequent homepage load for **two days**. The hide list is fixed when you enter Home so cards do not vanish while you read them.

- **Tune presets and thresholds** — Open [Settings](docs/assets/04-options.png) from the popup. **Gentle** (default) uses 3 passes, **Balanced** uses 2, and **Aggressive** uses 1. Use **Manual Tuning** to adjust the pass threshold (`1–5`), dwell time (`1,000–2,000 ms`), visible floor (`4–8` cards), and hide duration (`1 hour` to `90 days`).
- **Automatic exclusions and safety floor** — Ads, Shorts, mixes, and live cards are skipped. Restored videos, videos you open, and cards with watched progress are exempt from future hiding. If hiding leaves fewer cards than the visible floor and YouTube does not deliver more, NewHome restores the grid and pauses hiding for that load while keeping Shield available if enabled.
- **Recover hidden videos** — Select **Show** on the page banner to open [This is what we removed](docs/assets/02-recovery.png) and unhide one video or all cards hidden on that page.
- **Open in Incognito (Shield)** — Hover or Tab to [Shield](docs/assets/01-home-shield.png) on an eligible card to ask Chrome to open only `https://www.youtube.com/watch?v=<id>` in a new Incognito window. If Chrome blocks Incognito creation, NewHome shows dismissible guidance and leaves your regular tab alone.
- **Inspect local stats and Removed list** — Open the [popup](docs/assets/03-popup.png) to check tab health, 7-day hide counts, feed freshness (share of the initial batch absent from retained impression and exemption records), and the top five channels by impressions without clicks. Open [Removed](docs/assets/05-removed.png) to review thumbnails and restore entries with **Unhide**. The labels describe the current status.
  - **Hidden here** — hidden on the current Home page.
  - **Next refresh** — visible now and queued for a later load.
  - **Removed** — neutral badge when the current page cannot confirm either state.
  - Older entries display **Previously hidden video** with a short ID until NewHome reads the title again on Home. Toggle NewHome or Shield in the popup, then reload Home.

---

## Privacy, Permissions & Network Traffic

- **Permissions** — Requests only `storage` and `https://www.youtube.com/*`. Content scripts do nothing in Incognito, even if private access is enabled.
- **Network traffic** — NewHome sends no analytics, telemetry, titles, or browsing-history records. Only opening **Removed** in the popup loads read-only thumbnails directly from `https://i.ytimg.com/vi/<id>/mqdefault.jpg` (`crossOrigin="anonymous"`, `referrerPolicy="no-referrer"`). Each thumbnail request reveals the video ID, your IP address, and ordinary browser request metadata (which may include the extension origin) to YouTube, without cookies, credentials, or a referrer. YouTube also receives ordinary browser visits, including any watch page you open via Shield (Incognito does not make you anonymous).
- **Local storage & retention** — Video IDs, interaction counts, channel details, settings, and bookkeeping stay in `chrome.storage.local` (nothing is synced). NewHome saves a shortened title (up to 118 Unicode code points within 120 serialized UTF-8 bytes) only while a video is actively hidden. Unhiding, any exemption, **Reset hidden videos**, **Delete all data**, and expiry cleanup remove it. Thumbnail URLs and images are never saved in extension storage.
- **Data controls** — **Reset hidden videos** clears active hides and restarts pass counts while keeping exemptions, stats, and preferences. **Delete all data** clears local history, exemptions, stats, duplicate-protection receipts, and diagnostics (and stops diagnostic recording) while keeping preferences and maintenance metadata. [Read the full privacy policy](https://spicyfood2.github.io/newhome-for-youtube/privacy.html) ([HTML source](docs/privacy.html)).
- **Optional diagnostics** — Off by default. When enabled in Settings, logs up to 500 events or 128 KiB locally with copy/download JSON and **Clear logs** controls. Review exports before sharing. See [Troubleshooting](docs/troubleshooting.md).

---

## Architecture

NewHome isolates YouTube page parsing in an adapter. A single writer serializes changes to local storage, while the core computes state transitions.

```mermaid
flowchart LR
    DOM["YouTube Home DOM"] --> AD["Adapter (src/adapter/)"]
    AD --> CT["Content (src/content/)"]
    CT --> BG["Service Worker (src/entrypoints/background.ts)"]
    UI["Popup & Options UI"] --> BG
    BG --> PL["Platform Auth & Writer (src/platform/)"]
    PL --> CO["Pure Core (src/core/)"]
    PL <--> ST[("chrome.storage.local")]
```

| Layer                 | Path                                                                                               | Responsibility                                                                                                                                                |
| :-------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Adapter**           | [`src/adapter/`](src/adapter/)                                                                     | Isolates YouTube selectors, checks English desktop layout health, and filters supported cards from Ads, Shorts, mixes, and livestreams.                       |
| **Content**           | [`src/content/`](src/content/)                                                                     | Tracks dwell passes on recycled cards, handles SPA route changes, enforces the visible-card safety floor, and mounts keyboard-accessible Shadow DOM controls. |
| **Core**              | [`src/core/`](src/core/)                                                                           | Pure TypeScript state transitions, TTL expiry, exemptions, pruning, and calendar-day stats with an injectable clock (ESLint blocks DOM and browser globals).  |
| **Platform & Worker** | [`src/platform/`](src/platform/), [`src/entrypoints/background.ts`](src/entrypoints/background.ts) | Authorizes message senders, validates payloads, serializes `chrome.storage.local` writes, and tracks deletion epochs.                                         |

### Key Engineering Decisions

1. **Fail-open SPA route and feed-starvation guards ([`src/content/route-guard.ts`](src/content/route-guard.ts), [`src/content/feed-guard.ts`](src/content/feed-guard.ts))**
   Because YouTube switches between `/watch` and `/` without full page reloads, `createRouteGuard` no-ops immediately in Incognito, listens to `yt-navigate-*` and `popstate` events, ignores repeated finish events, and tears down observers via an `AbortController` on route exit. On Home, `createFeedGuard` watches for grid starvation below the visible floor and fails open (restoring hidden cards) on `stall`, `batch-cap`, or `missing-boundary` when the grid cannot replenish safely.
2. **Scoped sender authorization and epoch-guarded storage writes ([`src/platform/auth.ts`](src/platform/auth.ts), [`src/platform/writer.ts`](src/platform/writer.ts), [`src/entrypoints/background.ts`](src/entrypoints/background.ts))**
   Before validating payloads, `authorizeSender` verifies the extension runtime ID, rejects Incognito senders, restricts content messages to top-frame `https://www.youtube.com` (`frameId === 0`), and scopes UI commands to exact `/popup.html` or `/options.html` paths. Feed-history mutations pass through `createStorageWriter`'s serialized queue (`enqueue`). Clicking **Delete all data** increments a monotonic `epoch` while nullifying video keys in the same write so older open tabs receive `staleEpoch: true` and cannot write back cleared history.
3. **Lint and package privacy checks ([`eslint.config.js`](eslint.config.js), [`wxt.config.ts`](wxt.config.ts), [`scripts/check-privacy.mjs`](scripts/check-privacy.mjs))**
   ESLint forbids network APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) and raw HTML injection sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`) in `src/**/*.ts`, and bans DOM/browser globals inside `src/core/**/*.ts`. Both `npm run build` and `npm run zip` invoke `scripts/check-privacy.mjs` to assert exact manifest parity, an explicit ZIP file allowlist, a `60 KiB` content-bundle cap, zero test/dev markers, and limits on thumbnail URL construction in the popup bundle.

---

## Run Locally

**Requirements** — Desktop Chrome, Node.js, and npm. Development and verification used **Node 24** and **npm 11**.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `.output/chrome-mv3/`.
2. Pin NewHome and open or reload [YouTube Home](https://www.youtube.com/) with YouTube's site language set to English. Open the popup to confirm **Active**.
3. Open **Settings** from the popup to adjust defaults. Use a separate disposable browser profile when running the [manual smoke checklist](docs/smoke-checklist.md), which includes deleting local history.

Use `npm run dev` for live development and `npm run zip` to produce `.output/newhome-1.0.0-chrome.zip`. Both `build` and `zip` run [`scripts/check-privacy.mjs`](scripts/check-privacy.mjs). Only the 16, 32, 48, and 128 px extension icons ship in the ZIP. Store media and the demo GIF stay outside the package. An in-place upgrade under the same extension ID preserves local history and settings.

---

## Verification

Install Playwright's Chromium binary once with `npx playwright install chromium`. The Playwright suite runs headed (`headless: false`) against disposable profiles and locally routed fixtures. Build a fresh ZIP before running `test:e2e` because the packaged spec verifies the archive.

`npm run check` combines type checking, linting, unit tests, the production build and ZIP packaging. Browser tests run separately with `npm run test:e2e`. The [Vitest configuration](vitest.config.ts) sets a 90% line coverage threshold for the core when coverage is enabled. Use `npm test -- --coverage` to measure it.

You can also run each step individually.

```sh
npm run typecheck   # wxt prepare && tsc --noEmit
npm run lint        # eslint . && prettier --check .
npm test            # Vitest unit suite without coverage collection
npm run build       # WXT MV3 build + check-privacy.mjs --dir
npm run zip         # Production ZIP + check-privacy.mjs --zip-dir
npm run test:e2e    # Playwright headed browser suite (tests/e2e/*.spec.ts)
```

- **Unit suite ([`tests/unit/`](tests/unit/))** — 24 `*.test.ts` files covering state transitions, storage budgets, sender auth, migrations, diagnostics, privacy rules, and manifest/packaging constraints.
- **Browser E2E suite ([`tests/e2e/`](tests/e2e/))** — 10 `*.spec.ts` files covering light/dark themes, keyboard & `@axe-core/playwright` accessibility, Incognito isolation, storage stress, homepage performance, and cold-cache network monitoring on the packaged ZIP.

---

## Support & Documentation

- [Troubleshooting & Diagnostics](docs/troubleshooting.md)
- [Manual Smoke Checklist](docs/smoke-checklist.md)
- [Chrome Web Store Submission Packet](docs/store-listing.md)
- [GitHub Issues](https://github.com/spicyfood2/newhome-for-youtube/issues)

NewHome is an independent project by Bhavye (`@spicyfood2`) with no affiliation to YouTube or Google.
