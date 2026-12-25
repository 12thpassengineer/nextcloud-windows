// The first run: seven steps from checking this PC to creating the admin account.
import { call, on } from './bridge.js';
import { backgroundChoices, getSuggestedResources, performanceChoices } from './choices.js';
import {
  actionButton,
  checkbox,
  createLimitControl,
  createReport,
  describeFiles,
  h,
  icon,
} from './parts.js';
import { getEncryption, prepareVault, showRecoveryKey, vaultStep } from './vault.js';

const VERDICTS = {
  ready: { title: 'This PC is ready for Nextcloud', intro: 'It has everything Nextcloud needs.' },
  limited: { title: 'This PC can run Nextcloud', intro: 'It meets the minimum, so some things will be slower. The notes say which.' },
  blocked: { title: "This PC can't run Nextcloud yet", intro: 'Fix the marked items, then check again.' },
};

const createRequirements = (rows) =>
  h(
    'table',
    { class: 'requirements' },
    h('thead', {}, h('tr', {}, h('td', {}), h('th', { scope: 'col' }, 'This PC'), h('th', { scope: 'col' }, 'Nextcloud needs'))),
    h(
      'tbody',
      {},
      rows.map(({ name, value, need, status, note }) =>
        h(
          'tr',
          {},
          h('th', { scope: 'row' }, icon(status), name),
          h('td', {}, value, note && h('span', { class: `note ${status}` }, note)),
          h('td', { class: 'need' }, need),
        ),
      ),
    ),
  );

const computerStep = ({ store, choices, setNext, signal }) => {
  const title = h('h1', {}, 'Checking this PC');
  const intro = h('p', { class: 'intro' }, 'This takes a few seconds.');
  const result = h('div', { class: 'stack' });
  const { element, report } = createReport();
  setNext({ disabled: true });

  const again = actionButton({ label: 'Check again', busy: 'Checking', report }, async () => {
    await call('assess', { hardware: await call('getHardware', { again: true }) });
  });
  const show = (assessment) => {
    const verdict = VERDICTS[assessment.verdict];
    title.textContent = verdict.title;
    intro.textContent = verdict.intro;
    choices.resources ??= getSuggestedResources(assessment);
    result.replaceChildren(createRequirements(assessment.rows), h('div', { class: 'actions' }, again));
    setNext({ disabled: assessment.verdict === 'blocked' });
  };
  const showFailure = () => {
    title.textContent = "Nextcloud couldn't check this PC";
    intro.textContent = 'Windows did not answer. Try again, or restart this PC first.';
    result.replaceChildren(h('div', { class: 'actions' }, again));
  };
  on('assessed', show, signal);
  on('assessmentFailed', showFailure, signal);
  if (store.assessment) {
    show(store.assessment);
  } else if (store.status.isAssessmentFailed) {
    showFailure();
  }
  return [title, intro, result, element];
};

const createFolderChoice = (folder, { signal, onRemove }) => {
  const summary = h('p', { class: 'note' });
  const describe = () => {
    summary.textContent = folder.isCounted ? describeFiles(folder) : `Counting: ${describeFiles(folder)}`;
  };
  describe();
  folder.onCounted = describe;
  on('folderProgress', (progress) => {
    if (progress.path === folder.path) {
      Object.assign(folder, progress);
      describe();
    }
  }, signal);
  return h(
    'li',
    { class: 'folder' },
    h('div', { class: 'folder-head' }, h('strong', { class: 'path' }, folder.path), h('button', { class: 'button quiet', type: 'button', onclick: onRemove }, 'Remove')),
    summary,
    checkbox(
      {
        label: 'Read-only',
        note: "Nextcloud can show these files but can't change or delete them.",
        checked: folder.readOnly,
      },
      (readOnly) => Object.assign(folder, { readOnly }),
    ),
  );
};

const foldersStep = ({ choices, signal }) => {
  const list = h('ul', { class: 'folders' });
  const note = h('p', { class: 'note' });
  const { element, report } = createReport();

  const showNote = () => {
    note.textContent = choices.folders.length === 0 ? 'If you have none, continue. You can add folders later.' : '';
  };
  const show = () => {
    list.replaceChildren(
      ...choices.folders.map((folder) =>
        createFolderChoice(folder, {
          signal,
          onRemove: () => {
            void call('cancelAnalysis', { path: folder.path });
            choices.folders = choices.folders.filter((other) => other !== folder);
            show();
          },
        }),
      ),
    );
    showNote();
  };
  const add = actionButton({ label: 'Add a folder', report }, async () => {
    const chosen = await call('pickFolder', { title: 'Choose a folder to connect', start: '' });
    if (!chosen) {
      return;
    }
    const { path } = await call('checkFolder', { path: chosen, added: choices.folders.map((folder) => folder.path) });
    const folder = { path, readOnly: true, files: 0, bytes: 0, isCounted: false };
    choices.folders.push(folder);
    show();
    call('analyseFolder', { path }).then(
      (analysis) => {
        Object.assign(folder, analysis, { isCounted: true });
        folder.onCounted?.();
        showNote();
      },
      (error) => choices.folders.includes(folder) && report(error.message),
    );
  });
  show();
  return [
    h('h1', {}, 'Do you already have files on this PC?'),
    h('p', { class: 'intro' }, "Nextcloud can show folders with photos, documents or anything else from where they are. It doesn't copy or move them, so they take no extra space."),
    list,
    h('div', { class: 'actions' }, add),
    note,
    element,
  ];
};

const isOnDrive = ({ path }, root) => path.toLowerCase().startsWith(root.toLowerCase());

const storageStep = ({ choices, setNext, onOpen }) => {
  const where = h('strong', { class: 'path' });
  const limit = h('div');
  const { element, report } = createReport();

  const show = () => {
    const { location } = choices;
    if (location.hasLibrary) {
      where.textContent = location.path;
      const open = actionButton({ label: 'Open this library', busy: 'Opening', kind: 'primary', report }, async () => {
        await call('openLibrary', { path: location.path });
        await call('setBackground', choices.background).catch(() => {}); // locked, so the admin decides later
        await onOpen();
      });
      limit.replaceChildren(
        h('div', { class: 'notice' }, h('p', {}, 'This folder already has a Nextcloud library with its files and people.'), h('div', { class: 'actions' }, open)),
      );
      setNext({ disabled: true });
      return;
    }
    const mappedBytes = choices.folders
      .filter((folder) => isOnDrive(folder, location.drive.root))
      .reduce((sum, { bytes }) => sum + bytes, 0);
    where.textContent = location.path;
    limit.replaceChildren(
      createLimitControl({ ...location, mappedBytes }, choices.limitBytes, (bytes) => {
        choices.limitBytes = bytes;
      }),
      location.isHardDisk ? h('p', { class: 'note' }, 'This is a hard disk. Nextcloud works on it, but searching and scrolling are faster on an SSD.') : '',
    );
    setNext({ disabled: false });
  };
  const choose = async (path) => {
    const location = await call('describeLocation', { path });
    if (!location.hasLibrary && location.mostBytes < location.leastBytes) {
      throw new Error(`Drive ${location.drive.root} has too little free space. Choose another drive.`);
    }
    Object.assign(choices, { location, limitBytes: location.suggestedBytes });
    show();
  };
  const change = actionButton({ label: 'Change', report }, async () => {
    const chosen = await call('pickFolder', { title: 'Choose where Nextcloud keeps everything', start: choices.location?.path ?? '' });
    if (chosen) {
      await choose(chosen);
    }
  });
  if (choices.location) {
    show();
  } else {
    setNext({ disabled: true });
    call('suggestLocation', { folders: choices.folders.map(({ path }) => path) })
      .then(({ path }) => choose(path))
      .catch((error) => report(error.message));
  }
  return [
    h('h1', {}, 'Where should Nextcloud keep everything?'),
    h('p', { class: 'intro' }, 'Files, previews, apps, the database and its backups all go in this folder. All of it counts toward the limit. At the limit, uploads and new previews stop, and nothing is deleted.'),
    h('div', { class: 'location' }, where, change),
    limit,
    element,
  ];
};

const performanceStep = ({ store, choices }) => [
  h('h1', {}, 'How much of this PC can Nextcloud use?'),
  h('p', { class: 'intro' }, 'More makes Nextcloud faster. Less leaves more for your other programs.'),
  performanceChoices(store.assessment, choices.resources),
];

const backgroundStep = ({ choices }) => [
  h('h1', {}, 'Keep Nextcloud running in the background?'),
  h('p', { class: 'intro' }, 'Phones and other computers can only connect while Nextcloud is running. Without the first option, closing the window stops it.'),
  backgroundChoices(choices.background),
];

const saveSetup = async ({ choices }) => {
  await call('setBackground', choices.background);
  const { recoveryKey } = await call('completeSetup', {
    encryption: getEncryption(choices.vault),
    mediaLocation: choices.location.path,
    storageLimitBytes: choices.limitBytes,
    resources: choices.resources,
    folders: choices.folders.map(({ path, readOnly }) => ({ path, readOnly })),
  });
  if (recoveryKey) {
    await showRecoveryKey(recoveryKey);
  }
  void call('start').catch(() => {}); // the state event says what went wrong
};

const field = (label, props) => h('label', { class: 'field' }, h('span', {}, label), h('input', { required: true, ...props }));

const accountStep = ({ store, onDone, signal }) => {
  const progress = h('p', { class: 'progress', role: 'status' });
  const { element, report } = createReport();
  const retry = actionButton({ label: 'Try again', busy: 'Starting', report }, () => call('start'));
  const submit = h('button', { class: 'button primary', type: 'submit' }, 'Create account');
  let whenReady = Promise.withResolvers();
  let isLocked = true;

  const showState = ({ phase, detail }) => {
    progress.textContent = phase === 'needsAccount' || phase === 'failed' ? '' : detail || 'Nextcloud is starting';
    retry.hidden = phase !== 'failed';
    if (phase === 'needsAccount') {
      whenReady.resolve();
    } else if (phase === 'failed') {
      report(detail);
      whenReady.reject(new Error(detail));
      whenReady = Promise.withResolvers();
    }
    whenReady.promise.catch(() => {});
  };
  on('state', showState, signal);
  showState(store.status.state);

  const form = h(
    'form',
    { class: 'stack form' },
    field('Name to sign in with', { name: 'name', autocomplete: 'off', pattern: '[a-zA-Z0-9_.@\\-]+', title: 'Letters without accents, digits, and _ . @ -' }),
    h('label', { class: 'field' }, h('span', {}, 'Email, optional'), h('input', { name: 'email', type: 'email', autocomplete: 'off' })),
    field('Password, at least 10 characters', { name: 'password', type: 'password', minlength: '10', autocomplete: 'new-password' }),
    field('Password again', { name: 'repeated', type: 'password', minlength: '10', autocomplete: 'new-password' }),
    checkbox({ label: 'Lock settings', note: 'This window then asks for this sign-in before it shows or changes settings and folders.', checked: true }, (value) => {
      isLocked = value;
    }),
    element,
    h('div', { class: 'actions' }, submit, retry),
    progress,
    h('p', { class: 'note' }, 'If Windows asks whether Caddy may use your network, choose Allow, so phones can connect. Caddy is the web server that comes with Nextcloud.'),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { repeated, ...account } = Object.fromEntries(new FormData(form));
    if (account.password !== repeated) {
      report('The two passwords are different.');
      return;
    }
    report('');
    submit.disabled = true;
    submit.textContent = 'Creating account';
    try {
      await whenReady.promise;
      await onDone(await call('createAdmin', { ...account, isLocked }));
    } catch (error) {
      report(error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = 'Create account';
    }
  });
  return [
    h('h1', {}, 'Create the admin account'),
    h('p', { class: 'intro' }, 'Sign in with it here, in your browser and on your phone. Only the admin can connect folders and add other people.'),
    form,
  ];
};

const STEPS = [
  { name: 'This PC', render: computerStep },
  { name: 'Your folders', render: foldersStep },
  { name: 'Storage', render: storageStep },
  { name: 'Encryption', render: vaultStep, next: 'Continue', onNext: prepareVault, busy: 'Checking' },
  { name: 'Performance', render: performanceStep },
  { name: 'Background', render: backgroundStep, next: 'Start Nextcloud', onNext: saveSetup },
  { name: 'Your account', render: accountStep, isLast: true },
];

export const showSetup = async ({ store, onDone, onOpen }) => {
  const choices = { folders: [], background: await call('getBackground') };
  let controller = new AbortController();

  const goTo = (index) => {
    controller.abort();
    controller = new AbortController();
    const step = STEPS[index];
    const { element, report } = createReport();
    const label = step.next ?? 'Continue';
    const next = actionButton({ label, busy: step.onNext && (step.busy ?? 'Starting'), kind: 'primary', report }, async () => {
      await step.onNext?.({ choices });
      goTo(index + 1);
    });
    let isBlocked = false;
    const setNext = ({ disabled }) => {
      isBlocked = disabled;
      next.disabled = isBlocked;
    };
    const page = step.render({ store, choices, onDone, onOpen, setNext, signal: controller.signal });
    const back = h('button', { class: 'button plain', type: 'button', onclick: () => goTo(index - 1) }, 'Back');
    document.body.replaceChildren(
      h(
        'div',
        { class: 'frame' },
        h(
          'nav',
          { class: 'rail', 'aria-label': 'Setup' },
          h('div', { class: 'brand' }, h('img', { src: 'logo.svg', alt: '' }), 'Nextcloud'),
          h(
            'ol',
            { class: 'steps' },
            STEPS.map(({ name }, position) =>
              h('li', { class: position < index ? 'done' : '', 'aria-current': position === index ? 'step' : undefined }, name),
            ),
          ),
        ),
        h('main', {}, h('div', { class: 'page' }, page)),
        !step.isLast && h('footer', {}, element, h('div', { class: 'actions' }, index > 0 && back, next)),
      ),
    );
  };
  goTo(store.status.setupComplete ? STEPS.length - 1 : 0);
};
