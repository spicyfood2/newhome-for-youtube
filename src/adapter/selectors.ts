// Keep YouTube's DOM vocabulary here, including selectors used for exclusions.
// A nested metadata block belongs to its lockup. Only count it as a
// separate card when the outer renderer is absent.
const modernRoot =
  'yt-lockup-view-model, yt-lockup-metadata-view-model:not(yt-lockup-view-model *, ytd-rich-grid-media *)';
export const selectors = {
  home: 'ytd-browse[page-subtype="home"]:not([hidden])',
  browse: 'ytd-browse',
  grid: 'ytd-rich-grid-renderer:not([hidden])',
  contents: ':scope > #contents',
  continuation: 'ytd-continuation-item-renderer',
  nudge: 'ytd-feed-nudge-renderer',
  section: 'ytd-rich-section-renderer',
  shelf: 'ytd-rich-shelf-renderer',
  shelfItem: 'ytd-rich-item-renderer',
  shortsShelf: 'ytd-rich-shelf-renderer[is-shorts], ytd-reel-shelf-renderer',
  infrastructure:
    'script, style, template, link, [data-newhome-ui], tp-yt-paper-spinner, ytd-banner-promo-renderer',
  ignored: [
    'ytm-shorts-lockup-view-model-v2',
    'ytm-shorts-lockup-view-model',
    'ytd-reel-shelf-renderer',
    'ytd-rich-shelf-renderer[is-shorts]',
    'ytd-ad-slot-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytd-promoted-video-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'yt-collection-thumbnail-view-model',
    'ytd-playlist-renderer',
    'ytd-radio-renderer',
    'badge-shape.ytBadgeShapeThumbnailLive',
    'badge-shape.ytBadgeShapeLive',
    'badge-shape.ytBadgeShapeThumbnailUpcoming',
    'badge-shape[aria-label="LIVE" i]',
    'badge-shape[aria-label="UPCOMING" i]',
    '.badge-style-type-live-now',
    'ytd-thumbnail-overlay-time-status-renderer[overlay-style="LIVE"]',
    'ytd-thumbnail-overlay-time-status-renderer[overlay-style="UPCOMING"]',
    'ytd-upcoming-event-text-renderer',
    'ytd-post-renderer',
    'ytd-backstage-post-thread-renderer',
  ].join(','),
  videoRoot: modernRoot + ', ytd-rich-grid-media',
  metadataRoot: 'yt-lockup-metadata-view-model',
  formatLink: 'a[href*="/shorts/"], a[href*="/playlist"], a[href*="/watch?"]',
  preview: 'ytd-video-preview',
  watched:
    'yt-thumbnail-overlay-progress-bar-view-model, ytd-thumbnail-overlay-resume-playback-renderer',
  modern: {
    root: modernRoot,
    title: 'a.ytLockupMetadataViewModelTitle, yt-lockup-metadata-view-model h3 a[href*="/watch?"]',
    thumbnail: 'a.ytLockupViewModelContentImage',
    channel: 'yt-content-metadata-view-model',
  },
  legacy: {
    title: 'a#video-title-link, a#video-title',
    thumbnail: 'a#thumbnail',
    channel: 'ytd-channel-name',
  },
  channelLink: 'a[href]',
  channelText: 'span',
  activationControl:
    'button, [role="button"], [role="menuitem"], [data-newhome-ui], input, select, textarea, [contenteditable="true"]',
} as const;

export const ancestorAttributes = ['lang', 'hidden', 'page-subtype'];

export const observedAttributes = [
  'href',
  'title',
  'class',
  'aria-label',
  'overlay-style',
  'is-shorts',
  'id',
  'hidden',
  'page-subtype',
];
