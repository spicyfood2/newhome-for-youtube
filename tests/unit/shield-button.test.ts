// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createShieldButton } from '../../src/content/shield-button';

function setup() {
  const card = document.createElement('article');
  document.body.append(card);
  const open = vi.fn();
  const ui = createShieldButton(card, open);
  const root = ui.host.shadowRoot!;
  return { card, open, ui, root, button: root.querySelector('button')! };
}
afterEach(() => document.body.replaceChildren());

it('isolates synthetic clicks, auxiliary activation and repeated keys without trusting them', () => {
  const { card, open, ui, button } = setup();
  const bubble = vi.fn();
  const options = { bubbles: true, cancelable: true, composed: true };
  for (const event of [
    new MouseEvent('click', options),
    new MouseEvent('auxclick', { ...options, button: 1 }),
    new KeyboardEvent('keydown', { ...options, key: 'Enter', repeat: true }),
  ]) {
    card.addEventListener(event.type, bubble);
    expect(button.dispatchEvent(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
  }
  button.click();
  expect(open).not.toHaveBeenCalled();
  expect(bubble).not.toHaveBeenCalled();
  ui.destroy();
  expect(card.children).toHaveLength(0);
  expect(button.dispatchEvent(new MouseEvent('click', options))).toBe(true);
});

it.each([
  ['incognito_not_allowed', 'Allow in Incognito'],
  ['policy_blocked', 'administrator'],
  ['failed', 'existing window'],
] as const)('announces %s locally and restores focus on dismissal', (reason, copy) => {
  const { ui, root, button } = setup();
  expect(ui.host.dataset.newhomeUi).toBe('shield');
  expect(button.tabIndex).toBe(0);
  expect(button.getAttribute('aria-label')).toContain('Incognito');
  for (const escape of [true, false]) {
    ui.fail(reason);
    expect(root.querySelector('[role=alert]')?.textContent).toContain(copy);
    expect(root.querySelector('[href],[src]')).toBeNull();
    const dismiss = root.querySelector('aside button') as HTMLButtonElement;
    dismiss.focus();
    if (escape)
      dismiss.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else dismiss.click();
    expect(root.querySelector('aside')).toBeNull();
    expect(root.activeElement).toBe(button);
  }
  ui.destroy();
});
