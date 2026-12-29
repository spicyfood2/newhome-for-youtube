import { describe, expect, it } from 'vitest';
import { authorizeSender } from '../../src/platform/auth';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('sender authorization', () => {
  it.each(['getRemoved', 'unhide'])('restricts %s to the regular popup', (type) => {
    const sender = { id: EXT_ID, url: 'chrome-extension://' + EXT_ID + '/popup.html' };
    expect(authorizeSender(sender, type, EXT_ID).ok).toBe(true);
    for (const url of [
      'chrome-extension://' + EXT_ID + '/options.html',
      'https://www.youtube.com/',
    ])
      expect(authorizeSender({ ...sender, url }, type, EXT_ID).ok).toBe(false);
    expect(authorizeSender({ ...sender, tab: { incognito: true } }, type, EXT_ID).ok).toBe(false);
  });
  it('accepts top-frame non-incognito YouTube content scripts for content messages', () => {
    const res = authorizeSender(
      {
        id: EXT_ID,
        frameId: 0,
        origin: 'https://www.youtube.com',
        url: 'https://www.youtube.com/',
        tab: { id: 42, incognito: false },
      },
      'impressions',
      EXT_ID,
    );
    expect(res).toEqual({ ok: true, scope: 'content', tabId: 42 });
  });

  it('rejects content scripts calling UI/admin actions (deleteAll, resetHidden, updateSettings, getStats)', () => {
    const contentSender = {
      id: EXT_ID,
      frameId: 0,
      origin: 'https://www.youtube.com',
      url: 'https://www.youtube.com/',
      tab: { id: 42, incognito: false },
    };

    for (const type of ['deleteAll', 'resetHidden', 'updateSettings', 'getStats']) {
      expect(authorizeSender(contentSender, type, EXT_ID)).toEqual({
        ok: false,
        code: 'unauthorized_scope',
      });
    }
  });

  it('accepts popup.html and options.html extension pages for UI actions', () => {
    expect(
      authorizeSender(
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` },
        'getStats',
        EXT_ID,
      ),
    ).toEqual({ ok: true, scope: 'ui', tabId: null });

    expect(
      authorizeSender(
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/options.html?tab=general` },
        'deleteAll',
        EXT_ID,
      ),
    ).toEqual({ ok: true, scope: 'ui', tabId: null });
  });

  it('rejects wrong extension ID, incognito tabs, non-zero frameId, non-YouTube origin, and unknown type', () => {
    expect(
      authorizeSender(
        { id: 'other-ext', frameId: 0, origin: 'https://www.youtube.com' },
        'getLoadSnapshot',
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'wrong_extension' });

    expect(
      authorizeSender(
        {
          id: EXT_ID,
          frameId: 0,
          origin: 'https://www.youtube.com',
          tab: { id: 7, incognito: true },
        },
        'impressions',
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'incognito_rejected' });

    expect(
      authorizeSender(
        {
          id: EXT_ID,
          frameId: 2,
          origin: 'https://www.youtube.com',
          tab: { id: 7, incognito: false },
        },
        'impressions',
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'non_top_frame' });

    expect(
      authorizeSender(
        { id: EXT_ID, frameId: 0, origin: 'https://evil.youtube.com.attacker.test' },
        'impressions',
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'invalid_origin' });

    expect(
      authorizeSender(
        { id: EXT_ID, frameId: 0, origin: 'https://www.youtube.com' },
        'notARealMessageType',
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'unknown_type' });
  });
});

it.each(['openShield', 'exempt', 'getLoadSnapshot', 'health', 'impressions'])(
  'rejects private %s before dispatch',
  (type) => {
    const sender = {
      id: EXT_ID,
      frameId: 0,
      origin: 'https://www.youtube.com',
      tab: { id: 7, incognito: true },
    };
    expect(authorizeSender(sender, type, EXT_ID)).toEqual({
      ok: false,
      code: 'incognito_rejected',
    });
    expect(authorizeSender({ ...sender, tab: { id: 7, incognito: false } }, type, EXT_ID)).toEqual({
      ok: true,
      scope: 'content',
      tabId: 7,
    });
  },
);
it.each(['getStats', 'updateSettings'])(
  'denies private popup %s even with a trusted URL',
  (type) => {
    expect(
      authorizeSender(
        {
          id: EXT_ID,
          url: 'chrome-extension://' + EXT_ID + '/popup.html',
          tab: { id: 9, incognito: true },
        },
        type,
        EXT_ID,
      ),
    ).toEqual({ ok: false, code: 'incognito_rejected' });
  },
);

it.each(['getSettings', 'deleteAll', 'resetHidden'])(
  'restricts %s to the regular Options page',
  (type) => {
    const sender = { id: EXT_ID, url: 'chrome-extension://' + EXT_ID + '/options.html' };
    expect(authorizeSender(sender, type, EXT_ID).ok).toBe(true);
    expect(authorizeSender({ ...sender, tab: { incognito: true } }, type, EXT_ID).ok).toBe(false);
    for (const url of [
      sender.url + '.bad',
      sender.url.replace('options', 'popup'),
      'https://www.youtube.com/',
    ]) {
      expect(authorizeSender({ ...sender, url }, type, EXT_ID).ok).toBe(false);
    }
  },
);
