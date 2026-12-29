# NewHome for YouTube (`v1.0.0`) — Chrome Web Store Submission Sheet

Ready-to-paste submission sheet in exact **Chrome Web Store Developer Dashboard** (`https://chrome.google.com/webstore/devconsole`) left-menu order.

---

## Pre-Submission Verification Summary

| Item                  | Status / Verified Value                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| GitHub repository     | `https://github.com/spicyfood2/newhome-for-youtube` (public, `main`)                                    |
| Live Privacy Policy   | `https://spicyfood2.github.io/newhome-for-youtube/privacy.html` — **Verified `HTTP 200`** (signed-out)  |
| Extension package     | `C:\Users\Player 1\Documents\Agent workspace\MyTube\.output\newhome-1.0.0-chrome.zip`                   |
| Exact ZIP byte size   | `50,334` bytes (`15` files, `manifest.json` at ZIP root, `0` violations in `scripts/check-privacy.mjs`) |
| Content bundle size   | `37,643` bytes (`37.64 kB`, limit `61,440` bytes / `60 KB`)                                             |
| Exact ZIP SHA-256     | `729e5598455c65848ab1e46d8d25bbb87ae33abe057d5747255f56ae83b4a3f8`                                      |
| Store name collision  | Clear — no exact match for `NewHome for YouTube` found on Chrome Web Store                              |
| Signed-in live sanity | Optional: run `npm run probe:live -- --interactive` in a disposable profile before clicking Submit      |

---

## 1. Account Tab (One-Time Setup)

Open **Developer Dashboard → Account** before uploading your first item:

- **Developer registration fee:** Pay the one-time **$5 USD** Chrome Web Store developer registration fee if not already paid.
- **Publisher display name:** Enter your independent developer or studio name (do **not** include "YouTube", "Google", or "Official").
- **Contact email:** Enter your support email, click **Verify email**, and complete the verification link sent to your inbox.
- **Email notifications:** Enable notifications for **item status updates, review results, and policy announcements**.
- **EU Digital Services Act (DSA) — Trader vs. Non-Trader declaration:**
  - `NewHome for YouTube` is a **free, independent open-source extension** with no paid tiers, no in-app purchases, no ads, and no commercial data sales. Select **Non-Trader** if you are publishing as an individual outside commercial/professional trade.
  - Completing this declaration is required for distribution in the European Union. Selecting **Non-Trader** avoids publishing a public business address and phone number on the EU store page (Google displays a standard EU non-trader notice instead).

---

## 2. Package Tab

Open **Items → + New Item**, then upload this exact ZIP archive:

```text
C:\Users\Player 1\Documents\Agent workspace\MyTube\.output\newhome-1.0.0-chrome.zip
```

- **Size:** `50,334` bytes (`15` files, `manifest.json` at ZIP root)
- **SHA-256:** `729e5598455c65848ab1e46d8d25bbb87ae33abe057d5747255f56ae83b4a3f8`

**Verify after upload:**

- **Manifest version:** `3`
- **Version:** `1.0.0`
- **Name:** `NewHome for YouTube`
- **Permissions detected:** `storage`
- **Host permissions detected:** `https://www.youtube.com/*`
- **Deferred Publishing:** When clicking **Submit for review**, choose **Defer publish** (disable automatic publishing after approval) if you want manual control over the exact go-live moment once approved.

---

## 3. Store Listing Tab

### Product Details

| Field          | Copy-Paste Value                                                                                             | Notes                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Title          | `NewHome for YouTube`                                                                                        | Auto-filled from `manifest.json` (`19 / 75` chars)   |
| Summary        | `Hide repeat recommendations on your homepage, bring videos back and review your feed stats on this device.` | Auto-filled from `manifest.json` (`106 / 132` chars) |
| Category       | `Tools`                                                                                                      | Single category                                      |
| Language       | `English`                                                                                                    | Select `English` (or `English (United States)`)      |
| Mature content | Unchecked (`No`)                                                                                             |                                                      |

### Detailed Description (Copy-Paste Verbatim)

```text
Give new recommendations more room on YouTube Home. NewHome temporarily hides videos you keep scrolling past. It changes what appears on your page; YouTube still chooses the recommendations.

A pass counts once per visit when at least half a card stays visible in the active tab. With the default Gentle preset, three visits of two seconds each can hide that item on a later visit for two days. Open Settings to try Balanced or Aggressive, set a custom duration or adjust how many cards stay visible. If the feed runs short and more clips don’t arrive, NewHome restores the cards.

Choose Show to see what disappeared from this page. The popup’s Removed list displays thumbnails and lets you bring back individual videos. Hidden here means the item is already concealed on this page. Next refresh means the entry is still visible and queued for a later visit. When the page can’t confirm either state, the badge says Removed. Older entries may display Previously hidden video until the card returns to Home. Unhide keeps that item visible in future.

In Overview, check your seven-day hide count, how much of the feed is fresh to you and which channels keep appearing without a click. Hover over a card or use the keyboard to find Algorithm Shield. It opens that watch link in a new Incognito window where available. YouTube receives the visit; Incognito does not make you anonymous.

NewHome reads cards and interactions on the English desktop homepage and keeps video IDs, pass counts, exemptions, channel stats, settings and shortened hidden titles on this device. Opening Removed requests thumbnails from YouTube, which receives the video ID, IP address and request metadata. No account, analytics or cloud sync. Settings lets you clear history and manage optional local diagnostic logs.

NewHome is an independent extension with no affiliation to YouTube or Google.
```

### Graphic Assets (Verified Dimensions & Formats)

Upload the 5 screenshots in exact order `1 → 5`. All screenshots and promo tiles are **24-bit RGB PNG with no alpha channel**; the store icon is **128×128 RGBA PNG**.

| Dashboard Slot               | Exact Local Path                                                                    | Verified Format & Size      |
| ---------------------------- | ----------------------------------------------------------------------------------- | --------------------------- |
| Store icon                   | `C:\Users\Player 1\Documents\Agent workspace\MyTube\public\icon\128.png`            | `128 × 128` PNG (RGBA)      |
| Screenshot 1 (Home & Shield) | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\01-home-shield.png` | `1280 × 800` 24-bit RGB PNG |
| Screenshot 2 (Recovery)      | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\02-recovery.png`    | `1280 × 800` 24-bit RGB PNG |
| Screenshot 3 (Overview)      | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\03-popup.png`       | `1280 × 800` 24-bit RGB PNG |
| Screenshot 4 (Removed)       | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\05-removed.png`     | `1280 × 800` 24-bit RGB PNG |
| Screenshot 5 (Settings)      | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\04-options.png`     | `1280 × 800` 24-bit RGB PNG |
| Small promo tile             | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\promo.png`          | `440 × 280` 24-bit RGB PNG  |
| Marquee promo tile           | `C:\Users\Player 1\Documents\Agent workspace\MyTube\docs\assets\marquee.png`        | `1400 × 560` 24-bit RGB PNG |
| Promo video                  | _(Leave blank — `docs\assets\demo.gif` is for the GitHub README only)_              | —                           |

### Additional Fields

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Homepage URL | `https://github.com/spicyfood2/newhome-for-youtube`        |
| Support URL  | `https://github.com/spicyfood2/newhome-for-youtube/issues` |

---

## 4. Privacy Tab

### Single Purpose Description

```text
Help viewers control repeated video recommendations on the desktop YouTube homepage by hiding and restoring cards they have passed over.
```

### Permission Justifications

**`storage`**

```text
Remember settings, per-video passes, hide times, exemptions, shortened hidden titles, local feed statistics and duplicate-count protection across visits in chrome.storage.local. Optional diagnostic events also stay in this profile. Nothing is synced.
```

**Host permission — `https://www.youtube.com/*`**

```text
YouTube can switch from a watch page to Home without reloading. A route listener on this host detects that change. Only on the supported English homepage does the extension inspect video cards, count passes, hide repeats and provide recovery and Shield controls. The popup checks the active Home tab for status and which cards are hidden there.
```

### Remote Code

- Select: **No, I am not using remote code**
- Rationale (if shown):

```text
All executable code is packaged with the extension. Opening Removed loads read-only images from i.ytimg.com. Shield asks Chrome to navigate to the selected watch page in Incognito. Neither action downloads code for the extension to execute.
```

### Data Use Checkboxes

Check **only** the 4 categories marked **Checked** so the dashboard, `manifest.json`, and `docs/privacy.html` stay consistent:

| Checkbox                            | Selection     | Reason                                                                                                      |
| ----------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------- |
| Personally identifiable information | **Unchecked** | Not collected or requested                                                                                  |
| Health information                  | **Unchecked** | Not collected or requested                                                                                  |
| Financial and payment information   | **Unchecked** | Not collected or requested                                                                                  |
| Authentication information          | **Unchecked** | Not collected or requested                                                                                  |
| Personal communications             | **Unchecked** | Not collected or requested                                                                                  |
| **Location**                        | **Checked**   | Conservatively covers IP address exposed to YouTube on `i.ytimg.com` thumbnail loads and Shield visits      |
| **Web history**                     | **Checked**   | Local YouTube Home visit/interaction times, video IDs, and exemptions (no `history` API access)             |
| **User activity**                   | **Checked**   | Card visibility, dwell, passes, clicks, Shield actions, restores, local counts, and opt-in diagnostic logs  |
| **Website content**                 | **Checked**   | Video IDs, card titles, channel details, watched markers, and read-only thumbnails (titles bounded locally) |

Disclosure note (if a text field appears):

```text
Only the Removed view requests thumbnails directly from i.ytimg.com, with video IDs, the network IP and normal request metadata that may include the extension origin. No cookies, credentials or referrer are sent with those image requests. Shield opens the selected watch URL at the user’s request. No history database, titles, logs or analytics are uploaded. Diagnostic recording starts off. Users control local export, clearing and deletion in Settings.
```

### Limited Use Certifications

Check **all three** boxes:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

### Privacy Policy URL

```text
https://spicyfood2.github.io/newhome-for-youtube/privacy.html
```

Verified live over HTTPS (`HTTP 200`, `text/html; charset=utf-8`, unauthenticated).

---

## 5. Distribution Tab

| Field                   | Selection                                                                 |
| ----------------------- | ------------------------------------------------------------------------- |
| Pricing / Payment       | **Free** (no in-app purchases)                                            |
| Visibility              | **Public**                                                                |
| Geographic distribution | **All regions** _(requires EU DSA Non-Trader declaration in Account tab)_ |
| Tester groups           | Leave empty                                                               |

- **Publishing control:** Select **Defer publish** if you want to trigger public rollout manually after approval.

---

## 6. Test Instructions Tab

- **Username / Password / Credentials:** Leave **blank** (no extension account, login, or payment is required).
- **Instructions for reviewers (Copy-Paste Verbatim):**

```text
1. Signed-out vs. signed-in note: In a fresh signed-out Chrome profile with no watch history, YouTube Home displays an empty-history prompt instead of video cards. NewHome intentionally fails open on empty feeds, stays clean without injecting errors or controls, and reports Active in the popup. To test hiding, recovery and Shield, open https://www.youtube.com/ in English using a disposable regular desktop Chrome profile whose Home feed is populated with video recommendations (for example, a test account or a profile with a few watched videos). Pin NewHome and wait for Active in the popup.
2. Open Settings from the popup. Verify the Gentle preset defaults (3 passes, 2,000 ms dwell, 8-card visible floor, 2-day duration), then select Aggressive (1 pass, 1,000 ms), return to Home and reload. Leave an unwatched recommendation at least half visible without clicking for one second, then wait five seconds for the local write to flush. Open the popup → Removed and verify the card appears with the Next refresh badge.
3. Reload Home. When the same card returns in a sufficiently full feed, it is hidden automatically. Open the popup: Overview shows the updated 7-day hidden count, freshness and top channels; Removed shows Hidden here with its YouTube thumbnail. (If fewer cards remain than the visible floor and YouTube stops loading more, NewHome intentionally restores hidden cards and pauses hiding for that load; test on a fuller feed and refresh.)
4. Click Show on the on-page banner to open This is what we removed, then click Unhide to restore a card. Open popup → Removed and click Unhide on another entry. Restored videos remain visible and exempt on subsequent reloads.
5. Hover over or Tab to the Algorithm Shield button on an eligible card and activate it. Expect a new Incognito window opening only https://www.youtube.com/watch?v=<id> (or dismissible guidance if Incognito creation is blocked by Chrome/policy), leaving the regular Home tab unchanged. Close the Incognito window. Navigate to any /watch page to confirm no NewHome controls appear and the popup reports YouTube homepage only.
6. In Settings, inspect Gentle, Balanced, Aggressive and Manual Tuning. Under Diagnostics, enable Record events, reload Home, inspect Copy JSON log / Download .json, then turn recording off and click Clear logs. Finally, in the disposable profile, confirm Reset hidden videos and then Delete all data to verify local history clears while preferences remain.
```

---

## If Rejected — 4-Step Recovery Checklist

1. **Read the exact violation:** Open the **Status** tab in the Chrome Web Store Developer Dashboard and review the cited policy and reviewer feedback (never resubmit while a review is still pending).
2. **Fix the flagged issue:** Update the code, listing copy, or privacy disclosures and re-run `npm run check` (`typecheck`, `lint`, `test`, `build`, `zip` + privacy audit).
3. **Bump the version to `1.0.1`:** If the package itself changed, update `version` from `"1.0.0"` to `"1.0.1"` in `package.json` (and update the pinned manifest version in `scripts/check-privacy.mjs` and `tests/unit/manifest.test.ts` + `tests/unit/privacy.test.ts`), then rebuild with `npm run check`.
4. **Resubmit with concise release notes:** Explain exactly what changed in response to the feedback, re-verify `https://spicyfood2.github.io/newhome-for-youtube/privacy.html` returns `HTTP 200`, and click **Submit for review**.
