// The pages after setup.
import { call, on } from './bridge.js';
import { backgroundChoices, performanceChoices } from './choices.js';
import { askFirst } from './dialogs.js';
import { createHttpsSettings } from './https.js';
import { createUnlockForm, createVaultSettings } from './vault.js';
import { actionButton, checkbox, createDriveMap, createLimitControl, count, createReport, describeFiles, h, icon, size } from './parts.js';

const UPDATE_EVERY_MS = 3000;
const STOP_UPDATING_AFTER_MS = 60_000;

const describeFolder = ({ files, bytes, isReading }) => {
  if (files > 0) {
    return `${describeFiles({ files, bytes })}${isReading ? '. Reading the folder' : ''}`;
  }
  return isReading ? 'Reading the folder' : 'No files found';
};

const PHASES = {
  ready: { title: 'Nextcloud is running', text: 'Open it in your browser, or connect a phone or computer.' },
  starting: { title: 'Nextcloud is starting' },
  needsAccount: { title: 'Nextcloud needs an admin account' },
  stopping: { title: 'Nextcloud is stopping' },
  stopped: { title: 'Nextcloud is stopped', text: "Phones and browsers can't connect until you start it." },
  failed: { title: 'Nextcloud has a problem' },
  vaultLocked: { title: 'The vault is locked', text: 'Open it to start Nextcloud. Phones and browsers can connect after that.' },
};

const createPhoneHelp = async (report) => {
  const [addresses, access] = await Promise.all([call('getAddresses'), call('getPhoneAccess')]);
  const help = h('section', {}, h('h2', {}, 'Connect a phone or computer'));
  if (addresses.length === 0) {
    help.append(h('p', {}, 'Connect this PC to your Wi-Fi or router first.'));
    return help;
  }
  const refresh = async () => help.replaceWith(await createPhoneHelp(report));
  if (access.isPublicNetwork) {
    help.append(
      h(
        'div',
        { class: 'notice' },
        h('p', {}, 'Windows treats this network as public, so phones are blocked. If this is your home network, set it to private in Windows Settings.'),
        h('div', { class: 'actions' }, actionButton({ label: 'Open network settings', report }, () => call('openNetworkSettings')), actionButton({ label: 'Check again', report }, refresh)),
      ),
    );
  } else if (!access.isAllowed) {
    help.append(
      h(
        'div',
        { class: 'notice' },
        h('p', {}, 'Windows Firewall may be blocking phones. Allow them on your home network, and Windows will ask you to confirm.'),
        h(
          'div',
          { class: 'actions' },
          actionButton({ label: 'Allow phones', busy: 'Waiting for Windows', report }, async () => {
            await call('allowPhones');
            await refresh();
          }),
        ),
      ),
    );
  }
  help.append(
    h(
      'ol',
      { class: 'instructions' },
      h('li', {}, 'Install the Nextcloud app from the App Store or Google Play. On a computer, install Nextcloud Desktop.'),
      h('li', {}, 'Connect it to the same Wi-Fi as this PC.'),
      h(
        'li',
        {},
        addresses.length === 1 ? 'Type this address in the app:' : 'Type one of these addresses in the app:',
        addresses.map(({ url }) => {
          const copy = actionButton({ label: 'Copy', busy: 'Copied', report }, async () => {
            await navigator.clipboard.writeText(url);
            await new Promise((resolve) => setTimeout(resolve, 1200));
          });
          return h('div', { class: 'address' }, h('strong', {}, url), copy);
        }),
      ),
    ),
  );
  return help;
};

const bar = (label) => {
  const value = h('span', { class: 'amount' });
  const filled = h('span', { class: 'usage-filled' });
  const limit = h('span', { class: 'usage-limit' });
  const element = h('li', {}, h('div', { class: 'usage-head' }, h('span', {}, label), value), h('div', { class: 'usage-bar', 'aria-hidden': 'true' }, filled, limit));
  const show = (percent, limitPercent, text) => {
    value.textContent = text;
    filled.style.width = `${percent}%`;
    limit.style.left = `${limitPercent}%`;
    limit.hidden = limitPercent >= 100;
  };
  return { element, show };
};

const WORK = {
  folders: 'Reading connected folders',
  previews: 'Making previews',
};

/** The work going on now: how many files are done, and how many are left. */
const createProgress = ({ name, total, completed, remaining }) => {
  const filled = h('span', { class: 'usage-filled' });
  filled.style.width = `${(completed / total) * 100}%`;
  return h(
    'li',
    {},
    h('div', { class: 'usage-head' }, h('span', {}, WORK[name]), h('span', { class: 'amount' }, `${Math.floor((completed / total) * 100)}%`)),
    h('div', { class: 'usage-bar', 'aria-hidden': 'true' }, filled),
    h('span', { class: 'note' }, `${count(completed, 'file', 'files')} done, ${remaining.toLocaleString('en')} left`),
  );
};

/** What Nextcloud uses of this PC, updated every two seconds. The line in each bar is the limit. */
const createUsage = (signal) => {
  const cpu = bar('Processor');
  const memory = bar('Memory');
  const element = h(
    'aside',
    { class: 'usage', 'aria-label': 'Resource usage' },
    h('h2', {}, 'Resource usage'),
    h('ul', {}, cpu.element, memory.element),
    h('p', { class: 'note' }, 'What Nextcloud uses of this PC. The line marks your limit.'),
  );
  element.hidden = true;
  const work = h('div', { class: 'usage-work' });
  element.append(work);
  on('usage', (usage) => {
    if (!usage) {
      return;
    }
    element.hidden = false;
    const active = (usage.progress ?? []).filter(({ name }) => WORK[name]);
    work.replaceChildren(...(active.length > 0 ? [h('h2', {}, 'Progress'), h('ul', {}, active.map((item) => createProgress(item)))] : []));
    cpu.show(usage.cpuPercent, usage.cpuLimitPercent, `${Math.round(usage.cpuPercent)}%`);
    memory.show(usage.memoryPercent, usage.memoryLimitPercent, `${Math.round(usage.memoryPercent)}%, ${size(usage.memoryBytes)}`);
  }, signal);
  return element;
};

const homePage = ({ store, signal }) => {
  const title = h('h1');
  const text = h('p', { class: 'intro', role: 'status' });
  const actions = h('div', { class: 'actions' });
  const details = h('div', { class: 'sections' });
  const { element, report } = createReport();
  let shown;

  const showDetails = async () => {
    const { isLocked } = store.status;
    const [phone, storage] = await Promise.all([createPhoneHelp(report), !isLocked && call('getStorage')]);
    if (!signal.aborted && shown === 'ready') {
      details.replaceChildren(phone, !storage ? '' : h('section', {}, h('h2', {}, 'Storage'), createDriveMap(storage).element));
    }
  };
  const findFolder = () =>
    actionButton({ label: "Choose Nextcloud's folder", report }, async () => {
      const path = await call('pickFolder', { title: "Choose Nextcloud's folder", start: '' });
      if (path) {
        await call('openLibrary', { path });
        store.status = await call('load');
        await call('start');
      }
    });
  const start = () => actionButton({ label: shown === 'failed' ? 'Try again' : 'Start Nextcloud', busy: 'Starting', kind: 'primary', report }, () => call('start'));
  const show = ({ phase, detail }) => {
    shown = phase;
    title.textContent = PHASES[phase].title;
    text.textContent = detail || PHASES[phase].text || '';
    const buttons = {
      ready: () => [
        actionButton({ label: 'Open Nextcloud', kind: 'primary', report }, () => call('openNextcloud')),
        actionButton({ label: 'Restart', busy: 'Restarting', report }, () => call('restart')),
        actionButton({ label: 'Stop', busy: 'Stopping', report }, () => call('stop')),
      ],
      stopped: () => [start()],
      failed: () => [start(), ...(store.status.isFolderMissing ? [findFolder()] : [])],
    };
    actions.replaceChildren(...(buttons[phase]?.() ?? []));
    details.replaceChildren(phase === 'vaultLocked' ? createUnlockForm() : '');
    if (phase === 'ready') {
      showDetails().catch((error) => report(error.message));
    }
  };
  on('state', show, signal);
  show(store.status.state);
  return [h('div', { class: 'home' }, h('div', { class: 'home-main' }, title, text, actions, element, details), createUsage(signal))];
};

const createSignIn = (onSignedIn) => {
  const { element, report } = createReport();
  const submit = h('button', { class: 'button primary', type: 'submit' }, 'Sign in');
  const form = h(
    'form',
    { class: 'stack form' },
    h('label', { class: 'field' }, h('span', {}, 'Name'), h('input', { name: 'name', required: true, autocomplete: 'off' })),
    h('label', { class: 'field' }, h('span', {}, 'Password'), h('input', { name: 'password', type: 'password', required: true, autocomplete: 'off' })),
    element,
    h('div', { class: 'actions' }, submit),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    report('');
    try {
      await call('signIn', Object.fromEntries(new FormData(form)));
      onSignedIn();
    } catch (error) {
      report(error.message);
    } finally {
      submit.disabled = false;
    }
  });
  return form;
};

/** Stands in for every page with settings while they are locked. */
export const lockedPage = ({ name }) => [
  h('h1', {}, name),
  h('p', { class: 'intro' }, 'Settings are locked. Sign in as the admin to see and change them.'),
  createSignIn(() => {}), // the engine says when the lock opens
];

const securityPage = ({ store }) => {
  const content = h('div', { class: 'stack' });
  const { element, report } = createReport();
  const show = () =>
    content.replaceChildren(
      checkbox(
        {
          label: 'Lock settings',
          note: 'Seeing or changing the settings and folders in this window then needs the admin sign-in. They lock again when the window closes, or after 30 minutes without use.',
          checked: store.status.isLockWanted,
        },
        async (isLocked, input) => {
          report('');
          try {
            await call('setLock', { isLocked });
            store.status.isLockWanted = isLocked;
          } catch (error) {
            input.checked = !isLocked;
            if (error.code === 'SIGN_IN_REQUIRED') {
              content.replaceChildren(h('p', {}, 'Sign in as the admin to change this.'), createSignIn(show));
            } else {
              report(error.message);
            }
          }
        },
      ),
      h('p', { class: 'notice' }, 'The lock covers this window. Someone using your Windows account can still open the files in File Explorer, unless your library is encrypted.'),
    );
  show();
  return [
    h('h1', {}, 'Security'),
    h('p', { class: 'intro' }, 'Choose who can open the settings, and whether your library is encrypted.'),
    content,
    element,
    createHttpsSettings(),
    createVaultSettings({ store }),
  ];
};

const foldersPage = ({ signal }) => {
  const intro = h('p', { class: 'intro' }, 'Nextcloud shows the files in these folders from where they are, without copying them. Share them from the Files page in your browser.');
  const content = h('div', { class: 'stack' });
  const { element, report } = createReport();
  const summaries = new Map();
  let timer;
  signal.addEventListener('abort', () => clearTimeout(timer));

  const handle = (error) => {
    if (error.code === 'SIGN_IN_REQUIRED') {
      intro.textContent = 'Sign in as the admin to connect or change folders.';
      content.replaceChildren(createSignIn(refresh));
    } else {
      report(error.message);
    }
  };
  const refresh = () => load().catch(handle);
  const act = (action) => async () => {
    await action();
    await refresh();
  };

  /** Follows an import until nothing has changed for a minute. */
  const follow = (changedAt = Date.now()) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const folders = await call('getFolders').catch(handle);
      if (!folders || signal.aborted) {
        return;
      }
      let lastChange = changedAt;
      for (const folder of folders) {
        const summary = summaries.get(folder.id);
        const text = describeFolder(folder);
        if (summary && summary.textContent !== text) {
          summary.textContent = text;
          lastChange = Date.now();
        }
      }
      if (Date.now() - lastChange < STOP_UPDATING_AFTER_MS) {
        follow(lastChange);
      }
    }, UPDATE_EVERY_MS);
  };

  const createFolder = (folder) => {
    const { id, path, readOnly } = folder;
    const summary = h('p', { class: 'note', role: 'status' }, describeFolder(folder));
    summaries.set(id, summary);
    return h(
      'li',
      { class: 'folder' },
      h('div', { class: 'folder-head' }, h('strong', { class: 'path' }, path), h('button', { class: 'button quiet', type: 'button', onclick: () => call('openFolder', { path }) }, 'Show')),
      summary,
      checkbox({ label: 'Read-only', note: "Nextcloud can show these files but can't change or delete them.", checked: readOnly }, async (value, input) => {
        report('');
        if (!value) {
          const isSure = await askFirst({
            title: 'Let Nextcloud change these files?',
            text: `Changing or deleting a file in Nextcloud will then also change or delete it in ${path}.`,
            confirm: 'Allow changes',
          });
          if (!isSure) {
            input.checked = true;
            return;
          }
        }
        await call('setFolderAccess', { id, readOnly: value }).catch((error) => {
          input.checked = !value;
          handle(error);
        });
      }),
      checkbox({ label: 'Show to everyone', note: 'Everyone with an account sees this folder. Otherwise only you see it, and you choose who to share it with.', checked: folder.isForEveryone }, async (value, input) => {
        report('');
        await call('setFolderAccess', { id, isForEveryone: value }).catch((error) => {
          input.checked = !value;
          handle(error);
        });
      }),
      h(
        'div',
        { class: 'actions' },
        actionButton({ label: 'Look for new files', busy: 'Starting', report }, act(() => call('scanFolder', { id }))),
        actionButton({ label: 'Remove from Nextcloud', report }, async () => {
          const isSure = await askFirst({
            title: 'Remove this folder from Nextcloud?',
            text: `The files stay in ${path}. Nextcloud forgets who they were shared with, and their comments and tags.`,
            confirm: 'Remove',
          });
          if (isSure) {
            await call('removeFolder', { id });
            await refresh();
          }
        }),
      ),
    );
  };

  const load = async () => {
    clearTimeout(timer);
    const folders = await call('getFolders');
    if (signal.aborted) {
      return;
    }
    intro.textContent = 'Nextcloud shows the files in these folders from where they are, without copying them. Share them from the Files page in your browser.';
    const add = actionButton({ label: 'Add a folder', busy: 'Adding', kind: folders.length > 0 ? 'plain' : 'primary', report }, async () => {
      const chosen = await call('pickFolder', { title: 'Choose a folder to connect', start: '' });
      if (chosen) {
        await call('addFolder', { path: chosen, readOnly: true });
        await refresh();
      }
    });
    content.replaceChildren(
      folders.length > 0 ? h('ul', { class: 'folders' }, folders.map((folder) => createFolder(folder))) : h('p', {}, 'No folders yet. Add one that already has files in it.'),
      h('div', { class: 'actions' }, add),
    );
    if (folders.length > 0) {
      follow();
    }
  };
  refresh();
  return [h('h1', {}, 'Connected folders'), intro, content, element];
};

const storagePage = ({ signal }) => {
  const content = h('div', { class: 'stack' });
  const { element, report } = createReport();
  const load = async () => {
    const storage = await call('getStorage');
    if (signal.aborted) {
      return;
    }
    let bytes = storage.limitBytes;
    const save = actionButton({ label: 'Save limit', busy: 'Saving', kind: 'primary', disabled: true, report }, async () => {
      await call('setStorageLimit', { bytes });
      await load();
    });
    const control = createLimitControl(storage, bytes, (value) => {
      bytes = value;
      save.disabled = false;
    });
    content.replaceChildren(
      h('div', { class: 'location' }, h('strong', { class: 'path' }, storage.path), actionButton({ label: 'Show', report }, () => call('openFolder', { path: storage.path }))),
      control,
      h('div', { class: 'actions' }, save),
      h(
        'section',
        { class: 'stack' },
        h('h2', {}, 'Database backup'),
        h('p', {}, 'Nextcloud saves a copy of its database every day and keeps the last seven, in the backups folder. Your files are not in it.'),
        h(
          'div',
          { class: 'actions' },
          actionButton({ label: 'Back up the database now', busy: 'Backing up', report }, async () => {
            await call('backUp');
            await load();
          }),
        ),
      ),
    );
  };
  load().catch((error) => report(error.message));
  return [
    h('h1', {}, 'Storage'),
    h('p', { class: 'intro' }, 'Everything Nextcloud stores is in this folder: files, previews, apps, the database and its backups. All of it counts. At the limit, uploads and new previews stop, and nothing is deleted.'),
    content,
    element,
  ];
};

const performancePage = ({ store }) => {
  const { element, report } = createReport();
  if (!store.assessment) {
    return [h('h1', {}, 'Performance'), h('p', { class: 'intro' }, 'Nextcloud is still checking this PC. Come back in a moment.')];
  }
  const resources = { ...store.status.resources };
  const save = actionButton({ label: 'Save and restart Nextcloud', busy: 'Restarting', kind: 'primary', disabled: true, report }, async () => {
    await call('setResources', resources);
    store.status.resources = { ...resources };
    await call('restart');
  });
  return [
    h('h1', {}, 'Performance'),
    h('p', { class: 'intro' }, 'More makes Nextcloud faster. Less leaves more for your other programs.'),
    performanceChoices(store.assessment, resources, () => {
      save.disabled = false;
    }),
    h('div', { class: 'actions' }, save),
    element,
  ];
};

const backgroundPage = () => {
  const content = h('div');
  const { element, report } = createReport();
  call('getBackground').then(
    (background) =>
      content.replaceChildren(
        backgroundChoices(background, (changed) => {
          report('');
          call('setBackground', changed).catch((error) => report(error.message));
        }),
      ),
    (error) => report(error.message),
  );
  return [
    h('h1', {}, 'Background'),
    h('p', { class: 'intro' }, 'Phones and other computers can only connect while Nextcloud is running. Without the first option, closing the window stops it.'),
    content,
    element,
  ];
};

const createCheck = ({ name, status, value, note }) =>
  h('tr', {}, h('th', { scope: 'row' }, icon(status), name), h('td', {}, value, note && status !== 'good' && h('span', { class: `note ${status}` }, note)));

const createError = ({ message, place, times, lastAt }) =>
  h(
    'li',
    { class: 'folder' },
    h('span', { class: 'path error' }, message),
    h('span', { class: 'note' }, `${count(times, 'time', 'times')}, last ${new Date(lastAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}${place ? `, in ${place}` : ''}`),
  );

const problemsPage = ({ signal }) => {
  const content = h('div', { class: 'stack' }, h('p', { role: 'status' }, 'Checking Nextcloud'));
  const { element, report } = createReport();
  const load = async () => {
    const { checks, errors } = await call('diagnose');
    if (signal.aborted) {
      return;
    }
    content.replaceChildren(
      h('table', { class: 'requirements' }, h('tbody', {}, checks.map((check) => createCheck(check)))),
      h('div', { class: 'actions' }, again),
      h(
        'section',
        { class: 'stack' },
        h('h2', {}, 'Repair'),
        h('p', {}, 'Turns off maintenance mode, keeps only the tested apps on, checks the database and restarts Nextcloud. It saves a copy of the database first. Your files, accounts and shares stay.'),
        h('div', { class: 'actions' }, repair, restart),
      ),
      h(
        'section',
        { class: 'stack' },
        h('h2', {}, 'Errors in the last 24 hours'),
        errors.length === 0 ? h('p', {}, 'None') : h('ul', { class: 'folders' }, errors.map((error) => createError(error))),
        h('p', { class: 'note' }, 'The report has the checks and errors above. Names of files and folders are left out, so you can send it to someone who helps you.'),
        h('div', { class: 'actions' }, save),
      ),
    );
  };
  const again = actionButton({ label: 'Check again', busy: 'Checking', report }, load);
  const restart = actionButton({ label: 'Restart Nextcloud', busy: 'Restarting', report }, async () => {
    await call('restart');
    await load();
  });
  const repair = actionButton({ label: 'Repair', busy: 'Repairing', kind: 'primary', report }, async () => {
    const isSure = await askFirst({
      title: 'Repair Nextcloud now?',
      text: "Phones and browsers can't connect until it is done, which can take several minutes. Nothing of yours is deleted.",
      confirm: 'Repair',
    });
    if (isSure) {
      await call('repair');
      await load();
    }
  });
  const save = actionButton({ label: 'Save a report', busy: 'Saving', report }, async () => {
    const { text } = await call('getReport');
    await call('saveText', { name: 'Nextcloud report.txt', text });
  });
  load().catch((error) => report(error.message));
  return [h('h1', {}, 'Fix problems'), h('p', { class: 'intro' }, 'See whether everything works, and repair it if something does not.'), content, element];
};

export const PAGES = [
  { name: 'Home', icon: 'home', render: homePage },
  { name: 'Connected folders', icon: 'folder', isPrivate: true, render: foldersPage },
  { name: 'Storage', icon: 'drive', isPrivate: true, render: storagePage },
  { name: 'Performance', icon: 'speed', isPrivate: true, render: performancePage },
  { name: 'Background', icon: 'background', isPrivate: true, render: backgroundPage },
  { name: 'Security', icon: 'lock', isPrivate: true, render: securityPage },
  { name: 'Fix problems', icon: 'repair', isPrivate: true, render: problemsPage },
];
