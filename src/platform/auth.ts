type MessageScope = 'content' | 'ui';

const CONTENT_MESSAGE_TYPES = new Set<string>([
  'diagnosticStart',
  'contentEvents',
  'getLoadSnapshot',
  'served',
  'impressions',
  'suppressed',
  'exempt',
  'openShield',
  'health',
]);

const UI_MESSAGE_TYPES = new Set<string>([
  'diagnosticControl',
  'popupEvents',
  'getRemoved',
  'unhide',
  'getSettings',
  'getStats',
  'updateSettings',
  'resetHidden',
  'deleteAll',
]);

export const YOUTUBE_ORIGIN = 'https://www.youtube.com';

export interface SenderLike {
  readonly id?: string;
  readonly url?: string;
  readonly frameId?: number;
  readonly origin?: string;
  readonly tab?: {
    readonly id?: number;
    readonly url?: string;
    readonly incognito?: boolean;
  };
}

type AuthErrorCode =
  | 'wrong_extension'
  | 'incognito_rejected'
  | 'non_top_frame'
  | 'invalid_origin'
  | 'unauthorized_scope'
  | 'unknown_type';

export type AuthResult =
  | { readonly ok: true; readonly scope: MessageScope; readonly tabId: number | null }
  | { readonly ok: false; readonly code: AuthErrorCode };

function extractOrigin(urlOrOrigin: string | undefined): string | null {
  if (!urlOrOrigin) return null;
  try {
    return new URL(urlOrOrigin).origin;
  } catch {
    return null;
  }
}

function isAllowedUiPage(url: string | undefined, runtimeId: string, type: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'chrome-extension:' && parsed.protocol !== 'moz-extension:') {
      return false;
    }
    if (parsed.host !== runtimeId) {
      return false;
    }
    if (type === 'getRemoved' || type === 'unhide') return parsed.pathname === '/popup.html';
    if (parsed.pathname === '/options.html') return type !== 'popupEvents';
    return (
      parsed.pathname === '/popup.html' &&
      (type === 'getStats' || type === 'updateSettings' || type === 'popupEvents')
    );
  } catch {
    return false;
  }
}

/**
 * Authorizes an incoming runtime message sender BEFORE payload validation.
 * Enforces extension ID, Incognito isolation, top-frame YouTube origin
 * for content messages, and popup/options extension URL for UI/admin messages.
 */
export function authorizeSender(
  sender: SenderLike,
  messageType: string,
  runtimeId: string,
): AuthResult {
  if (!sender.id || sender.id !== runtimeId) {
    return { ok: false, code: 'wrong_extension' };
  }

  if (sender.tab?.incognito === true) {
    return { ok: false, code: 'incognito_rejected' };
  }

  if (CONTENT_MESSAGE_TYPES.has(messageType)) {
    if (
      (messageType === 'diagnosticStart' || messageType === 'contentEvents') &&
      sender.tab?.incognito !== false
    )
      return { ok: false, code: 'incognito_rejected' };
    if (sender.frameId !== 0) {
      return { ok: false, code: 'non_top_frame' };
    }

    const origin = extractOrigin(sender.origin) ?? extractOrigin(sender.url);
    if (origin !== YOUTUBE_ORIGIN) {
      return { ok: false, code: 'invalid_origin' };
    }

    return {
      ok: true,
      scope: 'content',
      tabId: typeof sender.tab?.id === 'number' ? sender.tab.id : null,
    };
  }

  if (UI_MESSAGE_TYPES.has(messageType)) {
    if (!isAllowedUiPage(sender.url, runtimeId, messageType)) {
      return { ok: false, code: 'unauthorized_scope' };
    }
    return { ok: true, scope: 'ui', tabId: null };
  }

  return { ok: false, code: 'unknown_type' };
}
