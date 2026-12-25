import { h } from './parts.js';

/** Shows a question with buttons. Resolves with the chosen value, or undefined if it is dismissed. */
export const ask = ({ title, text, buttons }) =>
  new Promise((resolve) => {
    const heading = h('h2', { id: 'dialog-title' }, title);
    const dialog = h('dialog', { 'aria-labelledby': 'dialog-title' }, heading, h('p', {}, text));
    let chosen;
    dialog.append(
      h(
        'div',
        { class: 'actions' },
        buttons.map(({ label, value, kind = 'plain' }) =>
          h('button', { class: `button ${kind}`, type: 'button', onclick: () => {
            chosen = value;
            dialog.close();
          } }, label),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(chosen);
    });
    document.body.append(dialog);
    dialog.showModal();
  });

export const askFirst = async ({ title, text, confirm }) =>
  (await ask({
    title,
    text,
    buttons: [
      { label: confirm, value: true, kind: 'primary' },
      { label: 'Cancel', value: false },
    ],
  })) === true;
