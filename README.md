# NewHome for YouTube

**Hide repeat recommendations on YouTube Home.** NewHome 1.0.0 is a local-first Chrome extension for the English desktop homepage. It remembers which cards you’ve passed over, temporarily hides repeats and lets you bring them back. YouTube still controls the ranking.

![NewHome hides three repeat cards, shows recovery and Shield, opens Overview and Removed, restores a video and displays Settings](docs/assets/demo.gif)

_The production extension in Chrome on a sample feed with fictional videos. The demo uses Balanced. [Browse the full-size screenshots](docs/store-listing.md#store-media)._

## What counts as a pass?

With the default Gentle preset, a pass counts when at least half of an eligible card stays visible for two continuous seconds in the active tab. A video counts once per homepage load. After **three passes**, it can be hidden on a subsequent load for **two days**. The list is fixed when you enter Home, so a card won’t disappear as you read it.

- **Tune the feed.** Open [Settings](docs/assets/04-options.png) from the popup. Gentle (default) uses three passes, Balanced uses two and Aggressive uses one. Use Manual Tuning to adjust the threshold (1–5), dwell time (1,000–2,000 ms), visible floor (4–8 cards) and duration (one hour to 90 days). Ads, Shorts, mixes and live cards are skipped. If the feed runs short and more cards don’t arrive, NewHome restores the grid and pauses hiding for that load. Shield stays available if enabled.
- **Recover a video.** Select **Show** to open [This is what we removed](docs/assets/02-recovery.png). Unhide one video or all the cards in the panel. Restored videos, videos you open and cards with watched progress are exempt from future hiding.
- **Open a video in Incognito.** Hover or tab to [Shield](docs/assets/01-home-shield.png). It asks Chrome to open just the selected watch URL in a new Incognito window. If Chrome blocks it, NewHome shows guidance and leaves your regular tab alone.
- **Check the [popup](docs/assets/03-popup.png).** Review tab health, seven-day hide counts and the five channels with the most impressions and no clicks. Freshness measures the share of the initial batch absent from retained impression and exemption records. Open [Removed](docs/assets/05-removed.png) to review thumbnails and restore a video with **Unhide**. **Hidden here** marks a card hidden on this page. **Next refresh** marks a visible card queued for a later load. **Removed** is the neutral badge when the current page can’t confirm either state. Older entries show **Previously hidden video** and a small ID until NewHome can read the title again on Home. Toggle NewHome or Shield, then reload Home.

## Privacy and controls

The production extension requests only `storage` and `https://www.youtube.com/*`. Only opening **Removed** loads read-only thumbnails directly from `i.ytimg.com`. Each request reveals the video ID, IP address and ordinary request metadata (which may include the extension origin) to YouTube, without cookies, credentials or a referrer. NewHome sends no telemetry, analytics, titles or browsing-history records. YouTube receives normal browser visits, including the video you choose to open with Shield. NewHome’s page script does nothing in Incognito.

Video IDs, interaction counts, channel details, settings and bookkeeping stay in `chrome.storage.local`. NewHome saves a shortened title (up to 118 Unicode code points within 120 serialized UTF-8 bytes) only while a video is hidden. Unhide, any exemption, Reset hidden, Delete all and expiry cleanup remove it. NewHome never saves thumbnail URLs or images in extension storage. **Reset hidden videos** clears hides and restarts pass counts. **Delete all data** clears local history, exemptions and statistics. It also clears diagnostics and stops recording. Other preferences and maintenance metadata remain. [Read the privacy policy](https://spicyfood2.github.io/newhome-for-youtube/privacy.html) ([source](docs/privacy.html)).

[Diagnostics](docs/troubleshooting.md) are off by default. In Settings you can record up to 500 events or 128 KiB locally, copy or download JSON and clear the log. Review exports before sharing them.

## Run locally

Use desktop Chrome and Node.js with npm. Development and verification used Node 24 and npm 11. From a checkout, run

```sh
npm ci
npm run build
```

1. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `.output/chrome-mv3/`.
2. Pin NewHome and open or reload [YouTube Home](https://www.youtube.com/) with the site language set to English. Open the popup to check for **Active**.
3. Open the popup and select **Settings** to change the defaults. Use a separate test profile for the [manual smoke checklist](docs/smoke-checklist.md), which includes deleting local history.

For live development use `npm run dev`. For a production archive use `npm run zip`, which writes `.output/newhome-1.0.0-chrome.zip`. Both build and ZIP run the [privacy and size checks](scripts/check-privacy.mjs). Only the 16, 32, 48 and 128 px extension icons ship in the ZIP. The store screenshots, promos and GIF live outside the bundle.

An in-place upgrade under the same extension ID reuses the existing local history and settings. A separate installation has separate storage.

## How it works

The Manifest V3 extension uses WXT, strict TypeScript and native DOM controls. A route listener handles YouTube’s in-page navigation. Entering Home starts a new tracking session. Leaving tears down its observers and controls.

| Layer                                                                         | Responsibility                                                                                                                                               |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Adapter](src/adapter/)                                                       | Isolates YouTube selectors, checks language and layout, and distinguishes supported cards from unsupported formats.                                          |
| [Content](src/content/)                                                       | Observes visibility and recycled cards, batches passes, hides cards with CSS and mounts keyboard-accessible Shadow DOM controls.                             |
| [Core](src/core/)                                                             | Computes expiry, exemptions, pruning and calendar-day stats with an injectable clock.                                                                        |
| [Platform](src/platform/) and [service worker](src/entrypoints/background.ts) | Validate senders and messages, serialize local writes and track per-load sequence numbers. A deletion counter prevents old tabs from restoring cleared data. |

## Verify a release

Install Playwright’s Chromium once with `npx playwright install chromium`. The browser suite uses a graphical desktop, disposable profiles and locally routed fixtures. Build a fresh ZIP before running it because the packaged tests reuse an existing archive.

```sh
npm run typecheck
npm run lint
npm run build
npm run zip
npm test
npm run test:e2e
npm run check
```

[Vitest](tests/unit/) exercises the state transitions, storage limits, sender checks and packaging rules. [Playwright](tests/e2e/) covers both themes, keyboard access, Incognito isolation, storage pressure and the actual ZIP with cold-cache network monitoring. The final `check` repeats the static, unit, build and ZIP gates after the browser tests.

NewHome is independent of YouTube and Google. Report bugs or questions on [GitHub Issues](https://github.com/spicyfood2/newhome-for-youtube/issues) ([repository](https://github.com/spicyfood2/newhome-for-youtube)). See the [submission packet and publication checklist](docs/store-listing.md) before publication.
