// Everything the user sees of the vault: turning it on, saving the recovery key, opening it, and changing it later.
import { call } from './bridge.js';
import { askFirst } from './dialogs.js';
import { actionButton, checkbox, createReport, h, radios } from './parts.js';

const LEAST_PASSWORD_LENGTH = 8;

const field = (label, props) => {
  const input = h('input', { autocomplete: 'off', ...props });
  return { input, element: h('label', { class: 'field' }, h('span', {}, label), input) };
};

/** Shows the recovery key once. It can only be left after the user says that it is saved. */
export const showRecoveryKey = (recoveryKey) =>
  new Promise((resolve) => {
    const { element, report } = createReport();
    const close = actionButton({ label: 'Continue', kind: 'primary', disabled: true }, () => {
      dialog.close();
      dialog.remove();
      resolve();
    });
    const text = [
      'Recovery key for the Nextcloud vault',
      '',
      recoveryKey,
      '',
      'It opens the vault if the password is forgotten. Without the password and this key, the files in the vault are lost.',
      'Keep it somewhere other than this PC. Anyone who has it can open the vault.',
    ].join('\r\n');
    const dialog = h(
      'dialog',
      { 'aria-labelledby': 'recovery-title' },
      h('h2', { id: 'recovery-title' }, 'Save your recovery key'),
      h('p', {}, 'If you forget the password, only this key opens the vault. If you lose both, your files are gone and nobody can bring them back.'),
      h('p', { class: 'recovery-key' }, recoveryKey),
      h('p', { class: 'note' }, "Print it, or keep it on another device. Nextcloud can't show it again."),
      h(
        'div',
        { class: 'actions' },
        actionButton({ label: 'Save as a file', report }, () => call('saveText', { name: 'Nextcloud recovery key.txt', text })),
        actionButton({ label: 'Copy', busy: 'Copied', report }, async () => {
          await navigator.clipboard.writeText(recoveryKey);
          await new Promise((done) => setTimeout(done, 1200));
        }),
      ),
      checkbox({ label: 'I have saved the recovery key', checked: false }, (isSaved) => {
        close.disabled = !isSaved;
      }),
      element,
      h('div', { class: 'actions' }, close),
    );
    dialog.addEventListener('cancel', (event) => event.preventDefault());
    document.body.append(dialog);
    dialog.showModal();
  });

/** The driver is only installed for people who turn the vault on. */
const requireDriver = async () => {
  const { vault } = await call('load');
  if (vault.hasDriver) {
    return;
  }
  const { isInstalled, needsRestart } = await call('installVaultDriver');
  if (needsRestart) {
    throw new Error('Restart this PC to finish installing the vault driver, then try again.');
  }
  if (!isInstalled) {
    throw new Error('The vault needs its Windows driver. Try again, and choose Yes when Windows asks.');
  }
};

/** The password and how the vault opens. The choice is changed as the user types. */
const createVaultChoices = (choice) => {
  const password = field('Vault password, at least 8 characters', { type: 'password', autocomplete: 'new-password' });
  const repeated = field('Vault password again', { type: 'password', autocomplete: 'new-password' });
  const update = () => Object.assign(choice, { password: password.input.value, repeated: repeated.input.value });
  password.input.value = choice.password ?? '';
  repeated.input.value = choice.repeated ?? '';
  password.input.addEventListener('input', update);
  repeated.input.addEventListener('input', update);
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'stack form' }, password.element, repeated.element),
    radios(
      {
        name: 'opens',
        legend: 'When Nextcloud starts',
        value: choice.opensByItself,
        options: [
          { value: false, label: 'Ask for the vault password', note: "Safest. After a restart of this PC, phones can't connect until someone enters it." },
          { value: true, label: 'Open by itself', note: 'Anyone who is signed in to your Windows account can then open Nextcloud.' },
        ],
      },
      (opensByItself) => Object.assign(choice, { opensByItself }),
    ),
    h('p', { class: 'notice' }, 'If you lose both the vault password and the recovery key, everything in the vault is lost. Nobody can recover it.'),
  );
};

const checkVaultChoice = ({ password = '', repeated }) => {
  if (password.length < LEAST_PASSWORD_LENGTH) {
    throw new Error('The vault password needs at least 8 characters.');
  }
  if (password !== repeated) {
    throw new Error('The two vault passwords are different.');
  }
};

/** A step of the setup. */
export const vaultStep = ({ choices }) => {
  choices.vault ??= { isWanted: false, opensByItself: false };
  const details = h('div', {}, createVaultChoices(choices.vault));
  details.hidden = !choices.vault.isWanted;
  return [
    h('h1', {}, 'Encrypt what Nextcloud stores?'),
    h('p', { class: 'intro' }, 'This is optional. Files, previews and the database then go in an encrypted vault. Folders you connected stay as they are.'),
    checkbox({ label: 'Encrypt with a vault', note: 'Windows asks for permission once, to install the driver it needs.', checked: choices.vault.isWanted }, (isWanted) => {
      choices.vault.isWanted = isWanted;
      details.hidden = !isWanted;
    }),
    details,
  ];
};

export const prepareVault = async ({ choices }) => {
  if (choices.vault.isWanted) {
    checkVaultChoice(choices.vault);
    await requireDriver();
  }
};

export const getEncryption = ({ isWanted, password, opensByItself }) => (isWanted ? { password, opensByItself } : null);

/** Asks for the password, or for the recovery key if the password is forgotten. */
const createSecretForm = ({ label, busy }, onSubmit) => {
  let isRecovering = false;
  const { element, report } = createReport();
  const input = h('input', { type: 'password', required: true, autocomplete: 'off' });
  const name = h('span', {}, 'Vault password');
  const submit = h('button', { class: 'button primary', type: 'submit' }, label);
  const other = h('button', { class: 'button quiet', type: 'button' }, 'Use the recovery key');
  other.addEventListener('click', () => {
    isRecovering = !isRecovering;
    name.textContent = isRecovering ? 'Recovery key' : 'Vault password';
    other.textContent = isRecovering ? 'Use the password' : 'Use the recovery key';
    input.type = isRecovering ? 'text' : 'password';
    input.value = '';
    report('');
    input.focus();
  });
  const form = h('form', { class: 'stack form' }, h('label', { class: 'field' }, name, input), element, h('div', { class: 'actions' }, submit, other));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    submit.textContent = busy;
    report('');
    try {
      await onSubmit(isRecovering ? { recoveryKey: input.value } : { password: input.value });
      input.value = '';
    } catch (error) {
      report(error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  });
  return form;
};

export const createUnlockForm = () => createSecretForm({ label: 'Open the vault', busy: 'Opening' }, (secret) => call('unlockVault', secret));

/** The vault's part of the Security page. */
export const createVaultSettings = ({ store }) => {
  const section = h('section', { class: 'stack' });
  const { element, report } = createReport();
  const refresh = async () => {
    store.status = await call('load');
    show();
  };
  const showForm = (title, form) => section.replaceChildren(h('h2', {}, title), form, h('div', { class: 'actions' }, actionButton({ label: 'Cancel' }, show)));

  const showOff = () => {
    const choice = { opensByItself: false };
    const turnOn = actionButton({ label: 'Encrypt my library', busy: 'Encrypting', kind: 'primary', report }, async () => {
      checkVaultChoice(choice);
      const isSure = await askFirst({
        title: 'Encrypt your library now?',
        text: 'Nextcloud stops while everything is copied into the vault and checked, which can take hours for a large library. The old copy is removed after that.',
        confirm: 'Encrypt',
      });
      if (!isSure) {
        return;
      }
      await requireDriver();
      const { recoveryKey } = await call('turnOnVault', { password: choice.password, opensByItself: choice.opensByItself });
      await showRecoveryKey(recoveryKey);
      await refresh();
    });
    section.replaceChildren(
      h('h2', {}, 'Encryption'),
      h('p', {}, 'Keep files, previews and the database in an encrypted vault. Folders you connected stay as they are.'),
      createVaultChoices(choice),
      element,
      h('div', { class: 'actions' }, turnOn),
    );
  };

  const showOn = () => {
    const { opensByItself } = store.status.vault;
    const changePassword = () => {
      const password = field('New vault password, at least 8 characters', { type: 'password', autocomplete: 'new-password' });
      const repeated = field('New vault password again', { type: 'password', autocomplete: 'new-password' });
      const form = createSecretForm({ label: 'Change password', busy: 'Changing' }, async (secret) => {
        checkVaultChoice({ password: password.input.value, repeated: repeated.input.value });
        await call('changeVault', { secret, newPassword: password.input.value });
        await refresh();
      });
      form.prepend(password.element, repeated.element);
      showForm('Change the vault password', form);
    };
    const newKey = () =>
      showForm(
        'Make a new recovery key',
        createSecretForm({ label: 'Make a new key', busy: 'Making' }, async (secret) => {
          const { recoveryKey } = await call('changeVault', { secret, isNewRecoveryKey: true });
          await showRecoveryKey(recoveryKey);
          await refresh();
        }),
      );
    const changeOpening = () =>
      showForm(
        opensByItself ? 'Ask for the password at every start' : 'Open the vault by itself',
        createSecretForm({ label: 'Save', busy: 'Saving' }, async (secret) => {
          await call('changeVault', { secret, opensByItself: !opensByItself });
          await refresh();
        }),
      );
    const turnOff = () =>
      showForm(
        'Turn off encryption',
        createSecretForm({ label: 'Decrypt my library', busy: 'Decrypting' }, async (secret) => {
          await call('turnOffVault', secret);
          await refresh();
        }),
      );
    section.replaceChildren(
      h('h2', {}, 'Encryption'),
      h('p', {}, `Your library is encrypted. ${opensByItself ? 'The vault opens by itself for your Windows account.' : 'Nextcloud asks for the vault password every time it starts.'}`),
      element,
      h(
        'div',
        { class: 'actions' },
        actionButton({ label: opensByItself ? 'Always ask for the password' : 'Open by itself' }, changeOpening),
        actionButton({ label: 'Change password' }, changePassword),
        actionButton({ label: 'New recovery key' }, newKey),
        actionButton({ label: 'Turn off encryption' }, turnOff),
      ),
    );
  };

  const show = () => {
    report('');
    if (store.status.vault.exists) {
      showOn();
    } else {
      showOff();
    }
  };
  show();
  return section;
};
