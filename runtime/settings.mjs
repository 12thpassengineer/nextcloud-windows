import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeWhole } from './php.mjs';

// Kept free on the drive whatever the limit is, so the database and other programs always have room to work.
export const RESERVED_BYTES = 2 * 1024 ** 3;

const defaults = {
  // Recognises this library when its drive gets another letter.
  id: null,
  setupComplete: false,
  port: 8181,
  // The secure connection: off, own for a certificate made here, or bought.
  https: { mode: 'off' },
  mediaLocation: '',
  storageLimitBytes: null,
  // What Nextcloud keeps besides people's own files: previews, apps, the database, backups and logs.
  otherBytes: 0,
  // Chosen during setup, and added once there is an admin to add them.
  pendingFolders: [],
  // Shares of this PC, in percent.
  resources: { cpuPercent: 50, memoryPercent: 50 },
  // Whether Nextcloud's own installation has finished, by which version, and where its files were then.
  installedVersion: null,
  dataFolder: null,
  // The version whose included apps have been turned on.
  preparedVersion: null,
  // How many files each connected folder had when their dates and places were last read.
  readFiles: {},
  // The account that owns the connected folders.
  adminId: null,
  lastBackupAt: 0,
  // Whether a finished or interrupted change to the vault left files outside it that this app put there.
  isContentLeft: false,
  // Whether seeing and changing the settings needs the admin's sign-in.
  isLocked: true,
  signInCheck: null,
};

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file, content) => writeWhole(file, JSON.stringify(content, undefined, 2));

export class Settings {
  #folder;
  #file;
  #saving = Promise.resolve();

  constructor(folder) {
    this.use(folder);
    this.values = structuredClone(defaults);
  }

  use(folder) {
    this.#folder = folder;
    this.#file = path.join(folder, 'settings.json');
    this.policyFile = path.join(folder, 'policy.json');
  }

  async load() {
    if (existsSync(this.#file)) {
      this.values = { ...structuredClone(defaults), ...(await readJson(this.#file)) };
    }
  }

  async update(patch) {
    Object.assign(this.values, patch);
    this.#saving = this.#saving.catch(() => {}).then(() => this.#save());
    await this.#saving;
  }

  async #save() {
    await mkdir(this.#folder, { recursive: true });
    await writeJson(this.#file, this.values);
    // Nextcloud reads this file with every request that saves something, so a new limit applies at once.
    await writeJson(this.policyFile, { limitBytes: this.values.storageLimitBytes, otherBytes: this.values.otherBytes });
  }

  async loadSecrets(databaseFolder) {
    const file = path.join(this.#folder, 'secrets.json');
    if (existsSync(file)) {
      return readJson(file);
    }
    if (existsSync(databaseFolder)) {
      throw new Error(`${file} is missing. It holds the database password, so restore it from a backup.`);
    }
    const newPassword = () => randomBytes(24).toString('hex');
    const secrets = { databasePassword: newPassword(), nextcloudPassword: newPassword(), queuePassword: newPassword() };
    await writeJson(file, secrets);
    return secrets;
  }
}
