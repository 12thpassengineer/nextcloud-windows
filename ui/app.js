import { call, on } from './bridge.js';
import { ask } from './dialogs.js';
import { h, icon } from './parts.js';
import { PAGES, lockedPage } from './pages.js';
import { showSetup } from './setup.js';

// What every page may need. Kept up to date from the moment this file runs, so no event is missed.
const store = { status: undefined, assessment: undefined };
let isQuitting = false;
let isInSetup = false;

on('assessed', (assessment) => {
  store.assessment = assessment;
});
on('state', (state) => {
  if (store.status) {
    store.status.state = state;
    if (state.phase === 'needsAccount' && !isInSetup) {
      void start();
    }
  }
});

let refreshPages = () => {};
on('lockChanged', async () => {
  if (store.status && !isQuitting) {
    store.status = await call('load');
    refreshPages();
  }
});

const showPages = () => {
  const main = h('main');
  let controller = new AbortController();
  let current = PAGES[0];
  const lock = h('button', { type: 'button', onclick: () => call('signOut') }, icon('lock'), 'Lock settings');
  const buttons = PAGES.map((page) => {
    const button = h('button', { type: 'button', onclick: () => open(page) }, icon(page.icon), page.name);
    return { page, button };
  });
  const open = (page) => {
    current = page;
    const { isLocked, isLockWanted, admin } = store.status;
    lock.hidden = !isLockWanted || !admin;
    controller.abort();
    controller = new AbortController();
    for (const other of buttons) {
      if (other.page === page) {
        other.button.setAttribute('aria-current', 'page');
      } else {
        other.button.removeAttribute('aria-current');
      }
    }
    main.replaceChildren(h('div', { class: 'page' }, (isLocked && page.isPrivate ? lockedPage : page.render)({ store, name: page.name, signal: controller.signal })));
    main.scrollTop = 0;
  };
  document.body.replaceChildren(
    h(
      'div',
      { class: 'frame' },
      h(
        'nav',
        { class: 'rail', 'aria-label': 'Pages' },
        h('div', { class: 'brand' }, h('img', { src: 'logo.svg', alt: '' }), 'Nextcloud'),
        h('ul', { class: 'pages' }, buttons.map(({ button }) => h('li', {}, button))),
        h('div', { class: 'pages lock' }, lock),
      ),
      main,
    ),
  );
  refreshPages = () => open(current);
  open(current);
};

const showQuitting = () => {
  isQuitting = true;
  document.body.replaceChildren(
    h('main', { class: 'alone' }, h('h1', {}, 'Closing Nextcloud'), h('p', { class: 'intro', role: 'status' }, 'Saving everything. This window closes by itself.')),
  );
};

on('quitting', showQuitting);

on('closeAsked', async () => {
  if (isQuitting || document.querySelector('dialog')) {
    return;
  }
  if (!store.status || ['stopped', 'vaultLocked'].includes(store.status.state.phase)) {
    await call('quit');
    return;
  }
  const choice = await ask({
    title: 'Close Nextcloud?',
    text: `Phones and browsers can't connect while it is closed.${store.status.isLocked ? '' : ' You can also keep it running in the background, next to the clock.'}`,
    buttons: [
      { label: 'Close Nextcloud', value: 'quit', kind: 'primary' },
      ...(store.status.isLocked ? [] : [{ label: 'Keep it running', value: 'background' }]),
      { label: 'Cancel' },
    ],
  });
  if (choice === 'quit') {
    await call('quit');
  } else if (choice === 'background') {
    await call('setBackground', { ...(await call('getBackground')), keepInTray: true });
    await call('closeWindow');
  }
});

const start = async () => {
  store.status = await call('load');
  store.assessment ??= store.status.assessment;
  const needsAccount = !store.status.hasAdmin && store.status.state.phase !== 'vaultLocked';
  if (store.status.setupComplete && !needsAccount) {
    showPages();
    return;
  }
  isInSetup = true;
  await showSetup({
    store,
    onOpen: async () => {
      void call('start').catch(() => {}); // the state event says what went wrong
      store.status = await call('load');
      isInSetup = false;
      showPages();
    },
    onDone: async ({ problems }) => {
      store.status = await call('load');
      isInSetup = false;
      showPages();
      if (problems.length > 0) {
        await ask({ title: 'Some folders were not added', text: problems.join('\n'), buttons: [{ label: 'OK', kind: 'primary' }] });
      }
    },
  });
};

start().catch((error) => {
  document.body.replaceChildren(h('main', { class: 'alone' }, h('h1', {}, 'Nextcloud could not start'), h('p', { class: 'intro' }, error.message)));
});
