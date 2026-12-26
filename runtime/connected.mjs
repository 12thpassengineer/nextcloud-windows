// The folders of this PC that the admin connected. Nextcloud shows them from where they are, through its own
// "External storage" app, so they can be shared like any other folder.
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyseFolder } from './folders.mjs';
import { toForwardSlashes } from './php.mjs';
import { getStorageId } from './services.mjs';

const RESCAN_EVERY_MS = 6 * 60 * 60_000;
const IS_FILE = `types.mimetype <> 'httpd/unix-directory'`;
const HAS_PREVIEW = `(types.mimetype LIKE 'image/%' OR types.mimetype LIKE 'video/%')`;

const toWindowsPath = (value) => path.normalize(value);

export class ConnectedFolders {
  #services;
  #settings;
  #work = new Map();
  #turn = Promise.resolve();
  #timer;

  constructor({ services, settings }) {
    this.#services = services;
    this.#settings = settings;
  }

  /** What is being read or prepared now, for the progress shown to the admin. */
  get progress() {
    return [...this.#work.values()].map(({ name, total, completed }) => {
      const done = Math.min(completed, total);
      return { name, total, completed: done, remaining: total - done };
    });
  }

  async #list() {
    return this.#services.query(`
      SELECT mounts.mount_id AS id, mounts.mount_point AS name,
        (SELECT value FROM oc_external_config AS config WHERE config.mount_id = mounts.mount_id AND config.key = 'datadir') AS path,
        COALESCE((SELECT value FROM oc_external_options AS options WHERE options.mount_id = mounts.mount_id AND options.key = 'readonly'), 'false') = 'true' AS "readOnly",
        NOT EXISTS (SELECT 1 FROM oc_external_applicable AS who WHERE who.mount_id = mounts.mount_id AND who.type IN (2, 3)) AS "isForEveryone"
      FROM oc_external_mounts AS mounts
      WHERE mounts.type = 1 AND mounts.storage_backend = 'local'
      ORDER BY mounts.mount_id`);
  }

  async getAll() {
    const folders = await this.#list();
    const ids = JSON.stringify(folders.map((folder) => getStorageId(folder.path)));
    const counts = await this.#services.query(
      `SELECT storages.id, COUNT(*) FILTER (WHERE ${IS_FILE}) AS files, COUNT(*) FILTER (WHERE ${HAS_PREVIEW}) AS media,
        COALESCE(SUM(cache.size) FILTER (WHERE ${IS_FILE}), 0) AS bytes
      FROM oc_storages AS storages
      INNER JOIN oc_filecache AS cache ON cache.storage = storages.numeric_id
      INNER JOIN oc_mimetypes AS types ON types.id = cache.mimetype
      WHERE storages.id IN (SELECT json_array_elements_text(:'ids'::json))
      GROUP BY storages.id`,
      { ids },
    );
    return folders.map((folder) => {
      const { files = 0, media = 0, bytes = 0 } = counts.find(({ id }) => id === getStorageId(folder.path)) ?? {};
      return { ...folder, name: folder.name.replace(/^\//, ''), path: toWindowsPath(folder.path), files, media, bytes, isReading: this.#work.has(folder.id) };
    });
  }

  async get(id) {
    const folder = (await this.getAll()).find((other) => String(other.id) === String(id));
    if (!folder) {
      throw new Error('That folder is no longer connected.');
    }
    return folder;
  }

  /** A name nothing else in the admin's files has, as a connected folder would hide it. */
  async #findName(folder) {
    const base = (path.basename(folder) || `Drive ${folder.slice(0, 1)}`).trim();
    const taken = new Set((await this.#list()).map(({ name }) => name.replace(/^\//, '').toLowerCase()));
    const own = path.join(this.#services.folders.data, this.#settings.values.adminId, 'files');
    for (let number = 1; ; number++) {
      const name = number === 1 ? base : `${base} ${number}`;
      if (!taken.has(name.toLowerCase()) && !existsSync(path.join(own, name))) {
        return name;
      }
    }
  }

  /** Added in one step with its rules, so there is no moment when a read-only folder could be changed. */
  async add({ path: folder, readOnly, isForEveryone = false }) {
    const name = await this.#findName(folder);
    const file = path.join(this.#services.folders.temporary, `folder-${process.pid}-${Date.now()}.json`);
    const mount = {
      mount_id: null,
      mount_point: `/${name}`,
      storage: '\\OC\\Files\\Storage\\Local',
      authentication_type: 'null::null',
      configuration: { datadir: toForwardSlashes(folder) },
      options: { readonly: readOnly, enable_sharing: true, previews: true, filesystem_check_changes: 1 },
      applicable_users: isForEveryone ? [] : [this.#settings.values.adminId],
      applicable_groups: [],
    };
    await writeFile(file, JSON.stringify([mount]));
    try {
      await this.#services.php.occ('files_external:import', toForwardSlashes(file));
    } finally {
      await rm(file, { force: true });
    }
    const added = (await this.#list()).find((other) => other.name === `/${name}`);
    if (!added || added.readOnly !== readOnly) {
      throw new Error(`Nextcloud did not add ${folder}.`);
    }
    this.read(added.id);
    return added.id;
  }

  async setReadOnly(id, readOnly) {
    await this.#services.php.occ('files_external:option', String(id), 'readonly', readOnly ? 'true' : 'false');
  }

  async setForEveryone(id, isForEveryone) {
    const who = isForEveryone ? ['--remove-all'] : ['--add-user', this.#settings.values.adminId];
    await this.#services.php.occ('files_external:applicable', String(id), ...who);
  }

  /** Takes a folder out of Nextcloud. Its files stay where they are. */
  async remove(id) {
    await this.#services.php.occ('files_external:delete', String(id), '--yes');
  }

  /** Reads what is in the folder, one folder after the other, and then makes previews of its photos and videos. */
  read(id) {
    if (this.#work.has(id)) {
      return;
    }
    const work = { name: 'folders', total: 0, completed: 0 };
    this.#work.set(id, work);
    this.#turn = this.#turn
      .then(() => this.#read(id, work))
      .catch((error) => this.#services.isReady && console.error(`Reading folder ${id}: ${error.message}`))
      .finally(() => this.#work.delete(id));
  }

  /** Reads when and where each photo was taken. One problem ends the whole pass, so it may not depend on the internet. */
  async #readDetails(folder) {
    const { php } = this.#services;
    const read = async () => {
      const output = await php.occ('files:scan', `--path=${folder}`, '--generate-metadata');
      if (/exception|error during/i.test(output)) {
        throw new Error(output.slice(0, 1500));
      }
    };
    try {
      await read();
    } catch (error) {
      if (!this.#services.isReady) {
        throw error;
      }
      // The names of places come from a list that is downloaded once. Without it, dates still work.
      console.error(`Reading places: ${error.message}`);
      await php.occ('config:app:set', 'photos', 'disable_places', '--value=1');
      try {
        await read();
      } finally {
        await php.occ('config:app:set', 'photos', 'disable_places', '--value=0');
      }
    }
  }

  async #read(id, work) {
    if (!this.#services.isReady) {
      return;
    }
    const folder = await this.get(id);
    if (!existsSync(folder.path)) {
      return; // its drive is not connected now, and nothing may be forgotten because of that
    }
    const { files } = await analyseFolder(folder.path, {});
    Object.assign(work, { total: files, completed: Math.min(files, folder.files) });
    const timer = setInterval(async () => {
      const now = await this.get(id).catch(() => {});
      work.completed = now?.files ?? work.completed;
    }, 2000);
    const mine = `/${this.#settings.values.adminId}/files/${folder.name}`;
    // The timeline goes by the date in each photo. Reading those takes long, so only when files were added or removed.
    const { readFiles } = this.#settings.values;
    const isChanged = readFiles[id] !== files;
    try {
      await this.#services.php.occ('files:scan', `--path=${mine}`);
      if (isChanged) {
        // Only now, as Nextcloud can't read details of a file it doesn't know yet.
        await this.#readDetails(mine);
        await this.#settings.update({ readFiles: { ...this.#settings.values.readFiles, [id]: files } });
      }
    } finally {
      clearInterval(timer);
    }
    const { media } = await this.get(id);
    const { previewedMedia = {} } = this.#settings.values;
    if (media > 0 && previewedMedia[id] !== media && !this.#services.isFull) {
      Object.assign(work, { name: 'previews', total: media, completed: 0 });
      await this.#services.php.previews(['preview:generate-all', `--path=${mine}`], () => work.completed++);
      await this.#settings.update({ previewedMedia: { ...this.#settings.values.previewedMedia, [id]: media } });
    }
  }

  /** Looks for files that were added with File Explorer, now and every six hours. */
  async keepReading() {
    this.stopReading();
    this.#timer = setTimeout(() => void this.keepReading().catch((error) => console.error(error)), RESCAN_EVERY_MS);
    this.#timer.unref();
    for (const { id } of await this.#list()) {
      this.read(id);
    }
  }

  stopReading() {
    clearTimeout(this.#timer);
  }
}
