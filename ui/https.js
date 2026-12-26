// The secure connection on the Security page.
import { call } from './bridge.js';
import { actionButton, createReport, h, radios } from './parts.js';

const describeDate = (time) => new Date(time).toLocaleDateString('en', { dateStyle: 'long' });

export const createHttpsSettings = () => {
  const section = h('section', { class: 'stack' });
  const { element, report } = createReport();

  const show = async () => {
    const current = await call('getHttps');
    let { mode } = current;
    let files = [];
    const chosen = h('p', { class: 'note' });
    const bought = h(
      'div',
      { class: 'stack' },
      h('p', { class: 'note' }, 'Choose all files the seller sent, together: the certificate, the private key, and the ones named "bundle" or "chain". The website name in it has to lead to this PC.'),
      h(
        'div',
        { class: 'actions' },
        actionButton({ label: 'Choose files', report }, async () => {
          files = (await call('pickFiles', { title: 'Choose the certificate files' })) ?? [];
          chosen.textContent = files.map((file) => file.split('\\').at(-1)).join(', ');
        }),
      ),
      chosen,
    );
    const update = () => {
      bought.hidden = mode !== 'bought';
    };
    update();
    const save = actionButton({ label: 'Save and restart Nextcloud', busy: 'Restarting', report }, async () => {
      if (mode === 'bought' && files.length === 0) {
        throw new Error('Choose the certificate files first.');
      }
      await call('setHttps', { mode, files });
      await show();
    });
    section.replaceChildren(
      h('h2', {}, 'Secure connection'),
      h('p', {}, 'With HTTPS, nobody on your network can read what phones and other computers send to Nextcloud.'),
      radios(
        {
          name: 'https',
          legend: 'HTTPS',
          value: mode,
          options: [
            { value: 'off', label: 'Off' },
            { value: 'own', label: 'Use a certificate made by this PC', note: 'Free, and made for you. Each phone and browser warns once, because no company vouches for it. Choose to trust it.' },
            { value: 'bought', label: 'Use a certificate I bought', note: 'For your own website name. Nobody sees a warning.' },
          ],
        },
        (value) => {
          mode = value;
          update();
        },
      ),
      bought,
      current.mode === 'off' ? '' : h('p', { class: 'note' }, `Address: ${current.urls.join(' or ')}. The certificate is valid until ${describeDate(current.expiresAt)}${current.mode === 'own' ? ' and renews itself' : ''}.`),
      h('p', { class: 'notice' }, 'After changing this, phones and computers that are already connected may have to sign in again with the new address.'),
      element,
      h('div', { class: 'actions' }, save),
    );
  };
  show().catch((error) => section.replaceChildren(h('h2', {}, 'Secure connection'), h('p', {}, error.message)));
  return section;
};
