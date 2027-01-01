# NewHome for YouTube

Local-first Chrome Manifest V3 extension for the **English desktop** YouTube homepage (`https://www.youtube.com/`) that hides repeat recommendations you pass over without clicking, lets you restore videos at any time, and tracks local feed stats.

**Status:** In development · Version `1.0.0` (YouTube still controls recommendation ranking)

![NewHome hides three repeat cards, shows recovery and Shield, opens Overview and Removed, restores a video and displays Settings](docs/assets/demo.gif)

_Captured in Chrome on a fictional sample feed using the Balanced preset. [Full-size screenshots](docs/store-listing.md#store-media) · [Privacy policy](https://spicyfood2.github.io/newhome-for-youtube/privacy.html)_

---

## Behavior

With the default **Gentle** preset, a pass counts once per homepage load when at least half of an eligible card stays visible for 2 continuous seconds in the active tab. After **3 passes**, the video can be hidden on a subsequent load for **2 days**. The hide set is fixed when you enter Home so cards never vanish while you read.

- **Presets & manual tuning** — Open [Settings](docs/assets/04-options.png) from the popup for **Gentle** (3 passes), **Balanced** (2), **Aggressive** (1), or **Manual Tuning** (`1–5` passes, `1,000–2,000 ms` dwell, `4–8` visible floor, `1 hour` to `90 days` hide duration).
- **Exclusions & safety floor** — Ads, Shorts, mixes, and livestreams are skipped. Opened videos, restored videos, and cards with watched progress are exempt. If hiding drops the grid below the visible floor and YouTube stops delivering cards, NewHome restores the grid and pauses hiding for that load while keeping Shield active.
- **Recovery & Shield** — Click **Show** on the page banner to open [This is what we removed](docs/assets/02-recovery.png) and unhide one or all cards. Hover or Tab to [Shield](docs/assets/01-home-shield.png) on a card to ask Chrome to open `https://www.youtube.com/watch?v=<id>` in a new Incognito window (shows dismissible guidance if Incognito creation is blocked).
- **Popup stats & Removed list** — Open the [popup](docs/assets/03-popup.png) for tab health, 7-day hide counts, feed freshness, and top 5 passed-over channels. Open [Removed](docs/assets/05-removed.png) to restore videos (**Hidden here**, **Next refresh**, or neutral **Removed** status; older entries show **Previously hidden video** with a short ID until Home reads the title again).

---

## Privacy, Permissions & Storage

- **Permissions:** Only `storage` and `https://www.youtube.com/*`. Content scripts no-op in Incognito even if private access is enabled.
- **Network traffic:** Zero analytics, telemetry, titles, or history uploads. Only opening **Removed** in the popup fetches read-only thumbnails from `https://i.ytimg.com/vi/<id>/mqdefault.jpg` (`crossOrigin="anonymous"`, `referrerPolicy="no-referrer"`), which sends ordinary browser metadata and IP without cookies or referrer. Opening a watch page via Shield sends a normal browser visit (Incognito is not anonymity).
- **Local storage & controls:** All state stays in `chrome.storage.local` (never synced). Shortened titles (≤ 118 Unicode code points / 120 UTF-8 bytes) are stored only while a video is actively hidden and cleared on unhide, exemption, expiry, **Reset hidden videos**, or **Delete all data**. Thumbnail images/URLs are never stored. [Full privacy policy](https://spicyfood2.github.io/newhome-for-youtube/privacy.html) ([HTML source](docs/privacy.html)).
- **Optional diagnostics:** Off by default. When enabled in Settings, retains up to 500 events or 128 KiB locally with copy/download JSON and **Clear logs** controls. See [Troubleshooting](docs/troubleshooting.md).

---

## Architecture

YouTube DOM parsing is isolated in the adapter; a single serialized writer guards `chrome.storage.local`, and pure state transitions live in `src/core/`.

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

| Layer                 | Path                                                                                               | Responsibility                                                                                                                                     |
| :-------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Adapter**           | [`src/adapter/`](src/adapter/)                                                                     | Isolates YouTube selectors, checks English desktop layout health, and filters Ads, Shorts, mixes, and livestreams.                                 |
| **Content**           | [`src/content/`](src/content/)                                                                     | Tracks dwell passes on recycled cards, handles SPA navigation, enforces the visible-card safety floor, and mounts Shadow DOM controls.             |
| **Core**              | [`src/core/`](src/core/)                                                                           | Pure TypeScript transitions, TTL expiry, exemptions, pruning, and calendar-day stats with an injectable clock (ESLint blocks DOM/browser globals). |
| **Platform & Worker** | [`src/platform/`](src/platform/), [`src/entrypoints/background.ts`](src/entrypoints/background.ts) | Authorizes message senders, validates payloads, serializes storage writes, and tracks deletion epochs.                                             |

### Engineering Trade-Offs

1. **Fail-open SPA route and feed-starvation guards ([`src/content/route-guard.ts`](src/content/route-guard.ts), [`src/content/feed-guard.ts`](src/content/feed-guard.ts)):** Because YouTube navigates between `/watch` and `/` without full reloads, `createRouteGuard` no-ops in Incognito, tracks `yt-navigate-*` / `popstate`, and tears down observers via `AbortController`. `createFeedGuard` fails open (restoring hidden cards) on `stall`, `batch-cap`, or `missing-boundary` rather than stranding the user with a sparse grid.
2. **Scoped sender authorization and epoch-guarded writes ([`src/platform/auth.ts`](src/platform/auth.ts), [`src/platform/writer.ts`](src/platform/writer.ts)):** `authorizeSender` checks runtime ID, rejects Incognito senders, restricts content messages to top-frame `https://www.youtube.com` (`frameId === 0`), and scopes UI commands to `/popup.html` or `/options.html`. Mutations serialize through `createStorageWriter`; **Delete all data** bumps a monotonic `epoch` in the same write so stale tabs receive `staleEpoch: true` and cannot write back cleared history.
3. **Static privacy enforcement & shared UI tokens ([`eslint.config.js`](eslint.config.js), [`scripts/check-privacy.mjs`](scripts/check-privacy.mjs), [`src/theme.css`](src/theme.css)):** ESLint bans network APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) and raw HTML sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`) in `src/**/*.ts`, plus DOM/browser globals in `src/core/**/*.ts`. Both `build` and `zip` run `check-privacy.mjs` to enforce manifest parity, an explicit ZIP allowlist, and a `60 KiB` content-bundle cap. Popup and options share light/dark CSS custom-property tokens (`src/theme.css`) with explicit loading (`aria-busy`), empty, and degraded states.

---

## Run Locally

**Requirements:** Desktop Chrome, Node.js 24, and npm 11. Zero API keys or runtime secrets are required (see [`.env.example`](.env.example) for the optional `CI=` test toggle).

```sh
npm ci
npm run build
```

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `.output/chrome-mv3/`.
2. Pin NewHome and open [YouTube Home](https://www.youtube.com/) with YouTube set to English; open the popup to confirm **Active**.
3. Use a disposable Chrome profile when running the [manual smoke checklist](docs/smoke-checklist.md).

Use `npm run dev` for live development and `npm run zip` to create `.output/newhome-1.0.0-chrome.zip` (ships only the 16/32/48/128 px icons; store media and `demo.gif` stay outside the package).

---

## Verification

Install Playwright's Chromium binary once via `npx playwright install chromium`. Build a fresh ZIP (`npm run check`) before `npm run test:e2e`, which runs headed (`headless: false`) against disposable profiles and locally routed fixtures.

```sh
npm run check       # typecheck + lint + unit tests + build + zip
npm run typecheck   # wxt prepare && tsc --noEmit
npm run lint        # eslint . && prettier --check .
npm test            # Vitest unit suite (use `npm test -- --coverage` for 90% core line gate)
npm run build       # WXT MV3 build + check-privacy.mjs --dir
npm run zip         # Production ZIP + check-privacy.mjs --zip-dir
npm run test:e2e    # Playwright headed E2E + @axe-core/playwright accessibility suite
```

- **Unit suite ([`tests/unit/`](tests/unit/)):** 24 `*.test.ts` files (438 tests) covering state transitions, storage budgets, sender auth, migrations, diagnostics, privacy checks, and manifest/packaging constraints (90% core line threshold in [`vitest.config.ts`](vitest.config.ts)).
- **Browser E2E suite ([`tests/e2e/`](tests/e2e/)):** 10 `*.spec.ts` files covering light/dark themes, keyboard navigation and `@axe-core/playwright` accessibility, Incognito isolation, storage stress, homepage performance, and cold-cache network monitoring on the packaged ZIP.

---

## Documentation

- [Troubleshooting & Diagnostics](docs/troubleshooting.md)
- [Manual Smoke Checklist](docs/smoke-checklist.md)
- [Chrome Web Store Submission Packet](docs/store-listing.md)
- [GitHub Issues](https://github.com/spicyfood2/newhome-for-youtube/issues)

Independent project by Bhavye (`@spicyfood2`) with no affiliation to YouTube or Google.
