import { REMOVED_PAGE_SIZE } from '../../core/settings';
import {
  MESSAGE_VERSION,
  isActionReply,
  isRemovedReply,
  isStorageFullFailure,
  type RemovedMessage,
  type RemovedRow,
} from '../../platform/messages';

function thumbnail(doc: Document, id: string) {
  const frame = doc.createElement('div');
  frame.className = 'thumbnail';
  // Keep the guard adjacent to the image sink for the production bundle check.
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return frame;
  const image = doc.createElement('img');
  image.alt = '';
  image.loading = 'lazy';
  image.crossOrigin = 'anonymous';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  frame.append(image);
  return frame;
}

export function mountRemoved(doc: Document, send: (message: RemovedMessage) => Promise<unknown>) {
  const el = (id: string) => doc.getElementById(id)!;
  const button = (id: string) => el(id) as HTMLButtonElement;
  const overview = button('overview');
  const removed = button('removed');
  const recovery = el('recovery');
  const list = el('videos');
  const feedback = el('feedback');
  const previous = button('previous');
  const next = button('next');
  const retry = button('retry-list');
  let request = 0;
  let offset = 0;
  let lastOffset = 0;
  let pending = false;

  function count(total: number) {
    removed.textContent = 'Removed (' + total + ')';
  }
  function select(open: boolean) {
    request++;
    pending = false;
    list.removeAttribute('aria-busy');
    overview.setAttribute('aria-pressed', String(!open));
    removed.setAttribute('aria-pressed', String(open));
    recovery.hidden = !open;
    el('details').hidden = open;
    list.replaceChildren();
    feedback.textContent = '';
    el('pages').hidden = retry.hidden = true;
    offset = 0;
  }

  function row(item: RemovedRow, index: number, epoch: number) {
    const li = doc.createElement('li');
    const label = doc.createElement('div');
    const title = doc.createElement('strong');
    title.dir = 'auto';
    const known = item.title && item.title !== item.videoId;
    title.textContent = known ? item.title : 'Previously hidden video';
    label.append(title);
    for (const value of [item.channel, known ? null : item.videoId]) {
      if (!value) continue;
      const detail = doc.createElement('small');
      detail.dir = 'auto';
      detail.textContent = value;
      label.append(detail);
    }
    const status = doc.createElement('small');
    status.className = 'timing';
    status.textContent =
      item.state === 'hidden' ? 'Hidden here' : item.state === 'next' ? 'Next refresh' : 'Removed';
    label.append(status);
    const unhide = doc.createElement('button');
    unhide.textContent = 'Unhide';
    unhide.setAttribute(
      'aria-label',
      'Unhide ' + (known ? item.title : 'Previously hidden video ' + item.videoId),
    );
    unhide.addEventListener(
      'click',
      () =>
        void load(offset, index, {
          v: MESSAGE_VERSION,
          type: 'unhide',
          videoId: item.videoId,
          hiddenAt: item.hiddenAt,
          epoch,
        }),
    );
    li.append(thumbnail(doc, item.videoId), label, unhide);
    return li;
  }

  async function load(
    start: number,
    focus?: number,
    action?: Extract<RemovedMessage, { type: 'unhide' }>,
  ) {
    if (pending || recovery.hidden) return;
    const token = ++request;
    pending = true;
    retry.hidden = true;
    list.setAttribute('aria-busy', 'true');
    feedback.textContent = action ? 'Restoring video…' : 'Loading…';
    let restored = false;
    let stale = false;
    try {
      if (action) {
        const reply = await send(action);
        if (token !== request) return;
        if (isStorageFullFailure(reply)) {
          feedback.textContent = 'Storage full. Open Settings to free space, then try again.';
          return;
        }
        restored = isActionReply(reply, 'unhide', action.epoch);
        stale =
          !!reply &&
          typeof reply === 'object' &&
          (('code' in reply && reply.code === 'stale_hide') ||
            ('staleEpoch' in reply && reply.staleEpoch === true));
        if (!restored && !stale) throw new Error();
      }
      const result = await send({ v: MESSAGE_VERSION, type: 'getRemoved', offset: start });
      if (token !== request) return;
      if (!isRemovedReply(result)) throw new Error();
      const { total, rows, epoch } = result;
      const scroll = list.scrollTop;
      offset = result.offset;
      count(total);
      list.replaceChildren(...rows.map((item, i) => row(item, i, epoch)));
      list.scrollTop = action && offset === start ? scroll : 0;
      const end = offset + rows.length;
      el('pages').hidden = total <= REMOVED_PAGE_SIZE;
      lastOffset = Math.floor(Math.max(0, total - 1) / REMOVED_PAGE_SIZE) * REMOVED_PAGE_SIZE;
      button('first').disabled = previous.disabled = offset === 0;
      button('last').disabled = next.disabled = end >= total;
      el('range').textContent = `${offset + 1}–${end} of ${total}`;
      feedback.textContent =
        (restored ? 'Video restored. ' : stale ? 'List updated. ' : '') +
        (total ? '' : 'No hidden videos.');
      if (focus !== undefined) {
        const buttons = list.querySelectorAll('button');
        const target = buttons[Math.min(focus, buttons.length - 1)] ?? removed;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: 'nearest' });
      }
    } catch {
      if (token !== request) return;
      list.replaceChildren();
      el('pages').hidden = true;
      feedback.textContent =
        action && !restored
          ? 'Couldn’t confirm Unhide. Refresh the list.'
          : 'Couldn’t load removed videos.';
      retry.hidden = false;
      retry.focus();
    } finally {
      if (token === request) {
        pending = false;
        list.removeAttribute('aria-busy');
      }
    }
  }

  overview.addEventListener('click', () => {
    if (!recovery.hidden) select(false);
  });
  removed.addEventListener('click', () => {
    if (!recovery.hidden) return;
    select(true);
    void load(0);
  });
  button('first').addEventListener('click', () => void load(0, 0));
  button('last').addEventListener('click', () => void load(lastOffset, REMOVED_PAGE_SIZE - 1));
  previous.addEventListener('click', () => void load(offset - REMOVED_PAGE_SIZE, 0));
  next.addEventListener('click', () => void load(offset + REMOVED_PAGE_SIZE, 0));
  retry.addEventListener('click', () => void load(offset, 0));
  return {
    clear() {
      select(false);
      el('views').hidden = el('details').hidden = true;
    },
    busy(value: boolean) {
      removed.disabled = value;
    },
    show(total: number) {
      select(false);
      el('views').hidden = false;
      count(total);
    },
  };
}
