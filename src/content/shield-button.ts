import { cardPreview } from '../adapter/page';
import type { ShieldFailure } from '../platform/messages';
import { shadowTheme } from './shadow-theme';

const guidance: Record<ShieldFailure, string> = {
  incognito_not_allowed:
    'In Chrome, open Extensions → Manage extensions → NewHome → Details and enable Allow in Incognito.',
  policy_blocked:
    'Incognito is blocked by browser policy. Contact your administrator about enabling it.',
  failed:
    'Could not confirm an Incognito window. Check for an existing window before trying again.',
};

// Absolute with auto insets uses the card's first child position without
// changing the card's positioning, dimensions or native links.
const styles =
  shadowTheme +
  `
:host { all:initial !important; position:absolute !important; z-index:10 !important;
  font: 14px/1.45 system-ui,sans-serif !important; pointer-events:none !important; }
:host([data-preview]), :host(:focus-within) { z-index: 1000 !important }
section { margin:8px; color:var(--ink); width:max-content }
button {background:var(--paper);border:1px solid var(--line)}
section > button::before {content:'';display:inline-block;width:12px;height:14px;
  margin-right:7px;vertical-align:-2px;background:var(--ink);
  clip-path:polygon(50% 0,100% 18%,96% 62%,79% 83%,50% 100%,21% 83%,4% 62%,0 18%)}
section > button { box-shadow:0 2px 8px #0004; opacity:0; pointer-events:none }
section.active > button, section:focus-within > button, section:has(aside) > button {
  opacity:1; pointer-events:auto }
aside { pointer-events:auto; max-width:min(240px,70vw); background:var(--paper); border-radius:12px;
  border:1px solid var(--line); overflow-wrap:anywhere;
  padding:12px; box-shadow:0 3px 18px #0004; margin-top:8px }
p { margin:0 0 10px; background:var(--paper) }
`;

export function createShieldButton(card: Element, activate: () => void) {
  const doc = card.ownerDocument;
  const host = doc.createElement('div');
  host.dataset.newhomeUi = 'shield';
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = styles;
  const section = doc.createElement('section');
  const button = doc.createElement('button');
  button.type = 'button';
  button.textContent = 'Shield';
  button.setAttribute('aria-label', 'Shield — open video in Incognito');
  section.append(button);
  root.append(style, section);
  const listeners = new AbortController();
  const opts = { signal: listeners.signal };
  // The floating player is outside the card. Follow only that pointer transfer,
  // keeping the button above the player until the pointer leaves both surfaces.
  let preview: Element | null = null;
  function reveal() {
    section.classList.toggle('active', !!preview || card.matches(':hover, :focus-within'));
  }
  function leave(event: Event) {
    preview?.removeEventListener('pointerleave', leave);
    preview = cardPreview(card, event as PointerEvent);
    preview?.addEventListener('pointerleave', leave, opts);
    if (preview || !card.matches(':hover')) host.toggleAttribute('data-preview', !!preview);
    reveal();
  }
  card.addEventListener('pointerleave', leave, opts);
  for (const event of ['pointerenter', 'focusin', 'focusout'])
    card.addEventListener(event, reveal, opts);

  const aside = doc.createElement('aside');
  const text = doc.createElement('p');
  text.setAttribute('role', 'alert');
  const dismiss = doc.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = 'Dismiss';
  aside.append(text, dismiss);
  function close() {
    aside.remove();
    button.focus({ preventScroll: true });
  }

  section.addEventListener(
    'keydown',
    (event) => {
      event.stopPropagation();
      if (event.key === 'Escape' && aside.isConnected) {
        event.preventDefault();
        close();
      }
      // Let the native button synthesize a single trusted click for Enter/Space.
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    },
    opts,
  );
  section.addEventListener('keyup', (event) => event.stopPropagation(), opts);
  section.addEventListener(
    'auxclick',
    (event) => {
      event.stopPropagation();
      event.preventDefault();
    },
    opts,
  );
  section.addEventListener(
    'click',
    (event) => {
      event.stopPropagation();
      event.preventDefault();
      if (event.target === dismiss) return close();
      if (event.target !== button || !event.isTrusted || event.button !== 0 || event.detail > 1)
        return;
      aside.remove();
      activate();
    },
    opts,
  );
  card.prepend(host);
  reveal();
  return {
    host,
    fail(reason: ShieldFailure) {
      text.textContent = guidance[reason];
      section.append(aside);
    },
    destroy() {
      listeners.abort();
      host.remove();
    },
  };
}
