import type { CardInfo } from '../adapter/parse-card';

export function button(doc: Document, text: string, action: () => void) {
  const node = doc.createElement('button');
  node.type = 'button';
  node.textContent = text;
  node.addEventListener('click', action);
  return node;
}

export function createRemovedPanel(
  root: ShadowRoot,
  show: HTMLButtonElement,
  unhide: (ids: string[]) => void,
) {
  const doc = root.ownerDocument;
  const dialog = doc.createElement('dialog');
  const heading = doc.createElement('h2');
  heading.id = 'removed-heading';
  heading.textContent = 'This is what we removed';
  dialog.setAttribute('aria-labelledby', heading.id);
  const list = doc.createElement('ul');
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const rows = new Map<string, HTMLLIElement>();

  function close() {
    if (!dialog.open) return;
    dialog.close();
    show.focus();
  }

  const dismiss = button(doc, 'Close', close);
  const all = button(doc, 'Unhide all', () => unhide([...rows.keys()]));
  const header = doc.createElement('header');
  header.append(heading, dismiss);
  const footer = doc.createElement('footer');
  footer.append(status, all);
  dialog.append(header, list, footer);
  root.append(dialog);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      const first = event.shiftKey ? dismiss : all;
      if (root.activeElement === first) {
        event.preventDefault();
        (event.shiftKey ? all : dismiss).focus();
      }
    }
  });

  function update(cards: ReadonlyMap<string, CardInfo>) {
    const buttons = Array.from(list.querySelectorAll('button'));
    const index = buttons.findIndex((node) => root.activeElement === node);
    for (const [id, row] of rows) {
      if (cards.has(id)) continue;
      row.remove();
      rows.delete(id);
    }
    for (const [id, card] of cards) {
      if (rows.has(id)) continue;
      const row = doc.createElement('li');
      const icon = doc.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      const label = doc.createElement('div');
      const channel = doc.createElement('small');
      channel.textContent = card.chn || 'Unknown channel';
      label.textContent = card.title;
      label.append(channel);
      const restore = button(doc, 'Unhide', () => unhide([id]));
      restore.setAttribute('aria-label', 'Unhide ' + card.title);
      row.append(icon, label, restore);
      list.append(row);
      rows.set(id, row);
    }
    status.textContent = cards.size + ' hidden';
    if (index >= 0 && !buttons[index]?.isConnected && dialog.open) {
      const remaining = list.querySelectorAll('button');
      remaining[Math.min(index, remaining.length - 1)]?.focus();
    }
  }

  return {
    update,
    open() {
      dialog.showModal();
      dismiss.focus();
    },
    destroy() {
      if (dialog.open) dialog.close();
      rows.clear();
      dialog.remove();
    },
  };
}
