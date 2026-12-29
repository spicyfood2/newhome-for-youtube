import type { CardInfo } from '../adapter/parse-card';
import { button, createRemovedPanel } from './removed-panel';
import { shadowTheme } from './shadow-theme';

const styles =
  shadowTheme +
  `
:host { all: initial !important; position:fixed !important; inset:auto 20px 20px auto !important;
  z-index:2147483647 !important; font: 15px/1.45 system-ui,sans-serif !important; }
aside,dialog { background:var(--paper); color:var(--ink); padding:6px; border:1px solid var(--line);
  border-radius:18px; box-shadow:0 8px 32px #0003; }
aside,header,li,footer {display:flex;align-items:center;gap:10px}
aside {flex-wrap:wrap;max-width:calc(100vw - 54px);border-radius:999px;gap:4px}
aside button:first-child::before {content:'';display:inline-block;width:7px;height:7px;
  background:#ff0033;border-radius:50%;margin:0 8px 2px 0}
aside button:last-child,header button {background:var(--paper);color:var(--muted)}
aside button:last-child:hover,header button:hover {background:var(--chip)}
button:focus-visible {outline-offset:-3px;box-shadow:none}
dialog {width:min(490px,94vw);max-height:85vh;padding:clamp(12px,4vw,18px);box-sizing:border-box}
dialog[open] {display:flex;flex-direction:column}
dialog::backdrop {background:#0009}
header,footer {justify-content:space-between;gap:12px}
h2 {font-size:19px;margin:0;overflow-wrap:anywhere}
ul {margin:12px 0;padding:0;overflow:auto;overscroll-behavior:contain}
li {padding:12px 0;border-top:1px solid var(--line)}
li div {flex:1;overflow-wrap:anywhere;font-weight:550}
small {display:block;margin-top:3px;color:var(--muted)}
li span {width:32px;height:32px;flex:none;border-radius:50%;background:var(--chip);
  display:grid;place-items:center;color:var(--muted);position:relative}
li span::before {content:'';width:15px;height:10px;border:2px solid currentColor;border-radius:4px}
li span::after {content:'';position:absolute;width:8px;height:2px;background:currentColor;transform:translateY(10px)}
li small {font-weight:400}
footer {padding-top:12px;border-top:1px solid var(--line)}

p {margin:0}
`;

export function createIndicator(
  doc: Document,
  unhide: (ids: string[]) => void,
  dismiss: () => void,
) {
  const host = doc.createElement('div');
  host.dataset.newhomeUi = 'recovery';
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = styles;
  const bar = doc.createElement('aside');
  bar.setAttribute('aria-label', 'NewHome');
  const show = button(doc, '', () => panel.open());
  show.setAttribute('aria-haspopup', 'dialog');
  let previous: HTMLElement | undefined;
  host.addEventListener('focusin', (event) => {
    if (event.relatedTarget instanceof HTMLElement) previous = event.relatedTarget;
  });
  const hide = button(doc, 'Dismiss', () => {
    dismiss();
    previous?.focus();
  });
  hide.setAttribute('aria-label', 'Dismiss hidden video indicator');
  bar.append(show, hide);
  root.append(style, bar);
  const panel = createRemovedPanel(root, show, unhide);
  doc.body.append(host);
  return {
    update(cards: ReadonlyMap<string, CardInfo>) {
      show.textContent = cards.size + ' hidden · Show';
      panel.update(cards);
    },
    destroy() {
      panel.destroy();
      host.remove();
    },
  };
}
