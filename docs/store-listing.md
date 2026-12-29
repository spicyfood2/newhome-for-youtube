# NewHome for YouTube · Chrome Web Store submission packet

Version **1.0.0** · Short name **NewHome** · Package slug **newhome**

Before publication, check [similar store names](https://chromewebstore.google.com/search/NewHome), relevant trademark registers, and the [live smoke checklist](smoke-checklist.md). Use the quoted blocks below as Chrome Web Store field copy.

## Package

Upload `.output/newhome-1.0.0-chrome.zip` as a Chrome extension. Confirm Manifest V3, version 1.0.0 and the name below. To verify the exact archive without rebuilding, run from the repository root with Node.js installed.

```sh
node scripts/check-privacy.mjs --zip .output/newhome-1.0.0-chrome.zip
```

Expect zero violations, and verify the archive size and SHA-256 before upload. See [full release checks](../README.md#verify-a-release) for a fresh build. Keep the same extension ID when updating an existing installation so Chrome retains its local storage.

## Store Listing

| Field                          | Value                                                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Name                           | NewHome for YouTube                                                                                        |
| Summary (manifest description) | Hide repeat recommendations on your homepage, bring videos back and review your feed stats on this device. |
| Category                       | Tools                                                                                                      |
| Language                       | English                                                                                                    |
| Mature content                 | No                                                                                                         |
| Homepage URL                   | `https://github.com/spicyfood2/newhome-for-youtube`                                                        |
| Support URL                    | `https://github.com/spicyfood2/newhome-for-youtube/issues`                                                 |
| Promo video                    | Leave blank (`docs/assets/demo.gif` is for the GitHub README only).                                        |

### Detailed description

> Give new recommendations more room on YouTube Home. NewHome temporarily hides videos you keep scrolling past. It changes what appears on your page; YouTube still chooses the recommendations.
>
> A pass counts once per visit when at least half a card stays visible in the active tab. With the default Gentle preset, three visits of two seconds each can hide that item on a later visit for two days. Open Settings to try Balanced or Aggressive, set a custom duration or adjust how many cards stay visible. If the feed runs short and more clips don’t arrive, NewHome restores the cards.
>
> Choose Show to see what disappeared from this page. The popup’s Removed list displays thumbnails and lets you bring back individual videos. Hidden here means the item is already concealed on this page. Next refresh means the entry is still visible and queued for a later visit. When the page can’t confirm either state, the badge says Removed. Older entries may display Previously hidden video until the card returns to Home. Unhide keeps that item visible in future.
>
> In Overview, check your seven-day hide count, how much of the feed is fresh to you and which channels keep appearing without a click. Hover over a card or use the keyboard to find Algorithm Shield. It opens that watch link in a new Incognito window where available. YouTube receives the visit; Incognito does not make you anonymous.
>
> NewHome reads cards and interactions on the English desktop homepage and keeps video IDs, pass counts, exemptions, channel stats, settings and shortened hidden titles on this device. Opening Removed requests thumbnails from YouTube, which receives the video ID, IP address and request metadata. No account, analytics or cloud sync. Settings lets you clear history and manage optional local diagnostic logs.
>
> NewHome is an independent extension with no affiliation to YouTube or Google.

### Store media

Paths are relative to the repository root. Upload screenshots in the order shown.

| Field                        | File                                                          | Pixels     |
| ---------------------------- | ------------------------------------------------------------- | ---------- |
| Store icon                   | [`public/icon/128.png`](../public/icon/128.png)               | 128 × 128  |
| Small promo                  | [`docs/assets/promo.png`](assets/promo.png)                   | 440 × 280  |
| Marquee promo                | [`docs/assets/marquee.png`](assets/marquee.png)               | 1400 × 560 |
| 1 · Home and Shield          | [`docs/assets/01-home-shield.png`](assets/01-home-shield.png) | 1280 × 800 |
| 2 · This is what we removed  | [`docs/assets/02-recovery.png`](assets/02-recovery.png)       | 1280 × 800 |
| 3 · Overview                 | [`docs/assets/03-popup.png`](assets/03-popup.png)             | 1280 × 800 |
| 4 · Removed and Unhide       | [`docs/assets/05-removed.png`](assets/05-removed.png)         | 1280 × 800 |
| 5 · Settings and Diagnostics | [`docs/assets/04-options.png`](assets/04-options.png)         | 1280 × 800 |

The [README demo](assets/demo.gif) is an 896 × 620 looping GIF for the repository only. Chrome ran the production extension on a locally served [sample Home grid](../tests/fixtures/youtube/2026-12-27-home.html) with fictional cards and locally supplied, generated thumbnail art. Balanced produced three hides and one pending hide through real foreground passes. The two popup frames place the captured popup document over its active feed. The GIF condenses the interaction and adds captions. No extension state or controls were mocked. Both promo tiles feature the captured Removed view. Only the 16, 32, 48 and 128 px extension icons ship in the ZIP.

## Privacy

### Single purpose

> Help viewers control repeated video recommendations on the desktop YouTube homepage by hiding and restoring cards they have passed over.

### Permission justification · `storage`

> Remember settings, per-video passes, hide times, exemptions, shortened hidden titles, local feed statistics and duplicate-count protection across visits in chrome.storage.local. Optional diagnostic events also stay in this profile. Nothing is synced.

### Host permission justification · `https://www.youtube.com/*`

> YouTube can switch from a watch page to Home without reloading. A route listener on this host detects that change. Only on the supported English homepage does the extension inspect video cards, count passes, hide repeats and provide recovery and Shield controls. The popup checks the active Home tab for status and which cards are hidden there.

### Remote code

**No.**

> All executable code is packaged with the extension. Opening Removed loads read-only images from i.ytimg.com. Shield asks Chrome to navigate to the selected watch page in Incognito. Neither action downloads code for the extension to execute.

### Data Use

Use the same disclosures as the [privacy policy](privacy.html). Include local processing. The Location selection conservatively covers the IP address exposed to the thumbnail service.

| Select | Data types                                                                                                                                      | Scope                                                                                                                                                                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Yes    | Website content                                                                                                                                 | Video IDs, card titles, channel details, watched markers and thumbnails. NewHome can fill in missing titles from returning Home cards. Only active hides keep shortened titles. Image bytes and URLs are never saved in extension storage. |
| Yes    | User activity                                                                                                                                   | Visibility, dwell, passes, clicks, Shield actions, restores, counts and optional troubleshooting events.                                                                                                                                   |
| Yes    | Web history                                                                                                                                     | Home visit and interaction times, video IDs and exemptions can reveal interests. No access to the browser history API.                                                                                                                     |
| Yes    | Location                                                                                                                                        | YouTube receives the IP address on image requests and user-directed visits. No location lookup, GPS or saved location.                                                                                                                     |
| No     | Personally identifiable information, health information, financial and payment information, authentication information, personal communications | NewHome requests none of these from the user.                                                                                                                                                                                              |

> Only the Removed view requests thumbnails directly from i.ytimg.com, with video IDs, the network IP and normal request metadata that may include the extension origin. No cookies, credentials or referrer are sent with those image requests. Shield opens the selected watch URL at the user’s request. No history database, titles, logs or analytics are uploaded. Diagnostic recording starts off. Users control local export, clearing and deletion in Settings.

### Limited Use

Check all three certifications after confirming the release matches the policy.

- No sale or transfer of user data to third parties outside approved use cases.
- No use or transfer for purposes unrelated to the extension’s single purpose.
- No use or transfer to determine creditworthiness or for lending.

**Privacy policy URL** — `https://spicyfood2.github.io/newhome-for-youtube/privacy.html`

## Distribution

Recommended store settings: **Public**, **All regions**, **Free**, **no in-app purchases**. The English site-language requirement applies everywhere. Leave tester groups empty and disable automatic publication after review until you are ready to launch.

## Test Instructions

**Credentials** — leave username and password blank. No extension login or payment is required.

**Reviewer notes**

> 1. Signed-out vs. signed-in note: In a fresh signed-out Chrome profile with no watch history, YouTube Home displays an empty-history prompt instead of video cards. NewHome intentionally fails open on empty feeds, stays clean without injecting errors or controls, and reports Active in the popup. To test hiding, recovery and Shield, open https://www.youtube.com/ in English using a disposable regular desktop Chrome profile whose Home feed is populated with video recommendations (for example, a test account or a profile with a few watched videos). Pin NewHome and wait for Active in the popup.
> 2. Open Settings from the popup. Verify the Gentle preset defaults (3 passes, 2,000 ms dwell, 8-card visible floor, 2-day duration), then select Aggressive (1 pass, 1,000 ms), return to Home and reload. Leave an unwatched recommendation at least half visible without clicking for one second, then wait five seconds for the local write to flush. Open the popup → Removed and verify the card appears with the Next refresh badge.
> 3. Reload Home. When the same card returns in a sufficiently full feed, it is hidden automatically. Open the popup: Overview shows the updated 7-day hidden count, freshness and top channels; Removed shows Hidden here with its YouTube thumbnail. (If fewer cards remain than the visible floor and YouTube stops loading more, NewHome intentionally restores hidden cards and pauses hiding for that load; test on a fuller feed and refresh.)
> 4. Click Show on the on-page banner to open This is what we removed, then click Unhide to restore a card. Open popup → Removed and click Unhide on another entry. Restored videos remain visible and exempt on subsequent reloads.
> 5. Hover over or Tab to the Algorithm Shield button on an eligible card and activate it. Expect a new Incognito window opening only https://www.youtube.com/watch?v=<id> (or dismissible guidance if Incognito creation is blocked by Chrome/policy), leaving the regular Home tab unchanged. Close the Incognito window. Navigate to any /watch page to confirm no NewHome controls appear and the popup reports YouTube homepage only.
> 6. In Settings, inspect Gentle, Balanced, Aggressive and Manual Tuning. Under Diagnostics, enable Record events, reload Home, inspect Copy JSON log / Download .json, then turn recording off and click Clear logs. Finally, in the disposable profile, confirm Reset hidden videos and then Delete all data to verify local history clears while preferences remain.

## GitHub Pages and Dashboard checklist

1. Publish `main` → `/docs` in GitHub Pages with `docs/.nojekyll` included.
2. Open `https://spicyfood2.github.io/newhome-for-youtube/privacy.html` over HTTPS while signed out and confirm it returns `HTTP 200` with the 1.0.0 policy.
3. After completing the name and live smoke checks, upload the verified ZIP and PNGs, enter the policy URL and publisher contact, complete all tabs, and submit for review.

Field references include Chrome’s [listing guide](https://developer.chrome.com/docs/webstore/cws-dashboard-listing), [image requirements](https://developer.chrome.com/docs/webstore/images), [privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [user data FAQ](https://developer.chrome.com/docs/webstore/user_data), [distribution guide](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) and [test instructions](https://developer.chrome.com/docs/webstore/cws-dashboard-test-instructions).
