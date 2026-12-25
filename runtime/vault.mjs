// Optional encryption of everything Nextcloud stores. The encrypted files are in the gocryptfs format, which other tools
// can open too, and cppcryptfs shows them to Nextcloud as a drive while the vault is open.
//
// A random key opens the vault. That key is only stored encrypted: once with the user's password, once with the
// recovery key, and, if the user wants the vault to open by itself, once by Windows for this Windows account.
import { execFile, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const derive = promisify(scrypt);
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 ** 2 };
// No letters or digits that look alike.
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const RECOVERY_LENGTH = 32;
const PREFERRED_LETTERS = [...'VWXYZUTSRQPONMLKJIHGFED'];
const LEAST_PASSWORD_LENGTH = 8;
// The vault program loses a request that comes while it is still starting, and then never answers.
const STARTING_PAUSES_MS = [1000, 3000, 8000];
const MOUNT_TIMEOUT_MS = 10_000;

export const VAULT_FOLDER = 'vault';

export class WrongKey extends Error {
  code = 'WRONG_KEY';
}

const isRunning = async (program) => {
  const { stdout } = await run('tasklist', ['/FI', `IMAGENAME eq ${program}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
  return stdout.toLowerCase().includes(program);
};

const wrap = async (key, secret) => {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await derive(secret, salt, 32, COST), iv);
  const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return { salt: salt.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: data.toString('hex') };
};

const unwrap = async ({ salt, iv, tag, data }, secret) => {
  const hashed = await derive(secret, Buffer.from(salt, 'hex'), 32, COST);
  const decipher = createDecipheriv('aes-256-gcm', hashed, Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return;
  }
};

const newRecoveryKey = () => {
  const characters = Array.from(randomBytes(RECOVERY_LENGTH), (byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]);
  return characters.join('').replaceAll(/.{4}(?=.)/g, '$&-');
};

const readRecoveryKey = (typed) => typed.toUpperCase().replaceAll(/[^\dA-Z]/g, '');

const checkPassword = (password) => {
  if (typeof password !== 'string' || password.length < LEAST_PASSWORD_LENGTH) {
    throw new Error(`Use at least ${LEAST_PASSWORD_LENGTH} characters for the vault password.`);
  }
};

export class Vault {
  #program;
  #control;
  #protect;
  #unprotect;
  #onLost;
  #file;
  #cipherFolder;
  #details;
  #letter;
  #child;

  /** Windows' own encryption for this account is asked for through the app, which is what protect and unprotect do. */
  constructor({ app, protect, unprotect, onLost }) {
    this.#program = path.join(app, 'vault', 'cppcryptfs.exe');
    this.#control = path.join(app, 'vault', 'cppcryptfsctl.exe');
    this.#protect = protect;
    this.#unprotect = unprotect;
    this.#onLost = onLost;
  }

  static get hasDriver() {
    return existsSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'dokan2.sys'));
  }

  /** Reads whether the library in this folder has a vault. */
  async use(folder) {
    this.#cipherFolder = path.join(folder, VAULT_FOLDER);
    this.#file = path.join(folder, 'system', 'vault.json');
    this.#details = existsSync(this.#file) ? JSON.parse(await readFile(this.#file, 'utf8')) : undefined;
  }

  get exists() {
    return !!this.#details;
  }

  /** False while the files are still being copied into it. */
  get isComplete() {
    return this.#details?.isComplete === true;
  }

  get opensByItself() {
    return !!this.#details?.windows;
  }

  get isOpen() {
    return !!this.#letter;
  }

  /** Where the decrypted files are while the vault is open. */
  get root() {
    return this.#letter && `${this.#letter}:\\`;
  }

  async #save(patch) {
    const details = { ...this.#details, ...patch };
    await mkdir(path.dirname(this.#file), { recursive: true });
    await writeFile(`${this.#file}.tmp`, JSON.stringify(details, undefined, 2), { flush: true });
    await rename(`${this.#file}.tmp`, this.#file);
    this.#details = details;
  }

  /** Makes an empty vault and opens it. The recovery key is only ever shown here. */
  async create({ password, opensByItself }) {
    checkPassword(password);
    if (this.exists) {
      throw new Error('This library already has a vault.');
    }
    if (existsSync(this.#cipherFolder)) {
      throw new Error(`${this.#cipherFolder} already exists. Move it away first.`);
    }
    const key = randomBytes(32).toString('hex');
    const recoveryKey = newRecoveryKey();
    await mkdir(this.#cipherFolder, { recursive: true });
    if (!Vault.hasDriver) {
      throw Object.assign(new Error('The vault needs a Windows driver. Install it first.'), { code: 'DRIVER_REQUIRED' });
    }
    const maker = run(this.#control, [`--init=${this.#cipherFolder}`], { windowsHide: true });
    maker.child.stdin.end(`${key}\n${key}\n`);
    await maker;
    await this.#save({
      isComplete: false,
      password: await wrap(key, password),
      recovery: await wrap(key, readRecoveryKey(recoveryKey)),
      windows: opensByItself ? await this.#protect(key) : null,
    });
    await this.#open(key);
    return recoveryKey;
  }

  markComplete() {
    return this.#save({ isComplete: true });
  }

  async #getKey({ password, recoveryKey }) {
    const key = recoveryKey
      ? await unwrap(this.#details.recovery, readRecoveryKey(recoveryKey))
      : await unwrap(this.#details.password, String(password ?? ''));
    if (!key) {
      throw new WrongKey(recoveryKey ? 'That is not the recovery key of this vault.' : 'That is not the vault password.');
    }
    return key;
  }

  async unlock(secret) {
    const key = await this.#getKey(secret);
    if (!this.isOpen) {
      await this.#open(key);
    }
  }

  /** Opens with this Windows account. Returns false if Windows can't, for example after Windows was installed again. */
  async unlockWithWindows() {
    if (this.isOpen) {
      return true;
    }
    const key = this.opensByItself && (await this.#unprotect(this.#details.windows).catch(() => {}));
    if (!key) {
      return false;
    }
    await this.#open(key);
    return true;
  }

  async check(secret) {
    await this.#getKey(secret);
  }

  async setOpensByItself(opensByItself, secret) {
    const key = await this.#getKey(secret);
    await this.#save({ windows: opensByItself ? await this.#protect(key) : null });
  }

  async setPassword(password, secret) {
    checkPassword(password);
    const key = await this.#getKey(secret);
    await this.#save({ password: await wrap(key, password) });
  }

  async replaceRecoveryKey(secret) {
    const key = await this.#getKey(secret);
    const recoveryKey = newRecoveryKey();
    await this.#save({ recovery: await wrap(key, readRecoveryKey(recoveryKey)) });
    return recoveryKey;
  }

  #ask(...args) {
    return run(this.#control, args, { windowsHide: true, timeout: MOUNT_TIMEOUT_MS, encoding: 'utf16le' });
  }

  /** Mounts the vault and waits until its files are really there. Returns why it didn't work, or nothing. */
  async #mount(key, letter) {
    let reason = 'The vault program did not answer.';
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        await this.#ask(`--mount=${this.#cipherFolder}`, `--drive=${letter}`, `--password=${key}`);
        reason = 'Its drive did not appear.';
        break;
      } catch (error) {
        // Never the command itself, as that has the key in it.
        reason = `${error.code}: ${error.stdout ?? ''} ${error.stderr ?? ''}`.replaceAll(key, '(key)').trim();
        if (error.code !== 2) {
          return reason; // 2 means that the program isn't ready yet
        }
        await sleep(250);
      }
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      if (existsSync(`${letter}:\\`)) {
        return;
      }
      await sleep(100);
    }
    return reason;
  }

  async #open(key) {
    if (!Vault.hasDriver) {
      throw Object.assign(new Error('The vault needs a Windows driver. Install it first.'), { code: 'DRIVER_REQUIRED' });
    }
    if (!existsSync(path.join(this.#cipherFolder, 'gocryptfs.conf'))) {
      throw new Error(`The vault in ${this.#cipherFolder} is missing or damaged.`);
    }
    if (await isRunning('cppcryptfs.exe')) {
      // It only runs once for each Windows user, and would show this vault and the other one together.
      throw new Error('Another app has an encrypted vault open, such as Immich. Close that app, then try again.');
    }
    const free = PREFERRED_LETTERS.filter((letter) => !existsSync(`${letter}:\\`));
    if (free.length === 0) {
      throw new Error('Every drive letter is in use. Disconnect a drive, then try again.');
    }
    // The same letter as last time, so Nextcloud doesn't have to update the paths it stored.
    const letters = [...new Set([...free.filter((letter) => letter === this.#details.letter), ...free])];

    let child;
    let letter;
    for (const [index, pause] of STARTING_PAUSES_MS.entries()) {
      // Another letter only for the last try, in case something is wrong with the first.
      const candidate = letters[index < 2 ? 0 : 1] ?? letters[0];
      child = spawn(this.#program, ['--tray'], { stdio: 'ignore', windowsHide: true });
      child.once('error', () => {});
      await sleep(pause);
      const reason = await this.#mount(key, candidate);
      if (!reason) {
        letter = candidate;
        break;
      }
      console.error(`The vault did not open as ${candidate}: ${reason}`);
      const exited = new Promise((resolve) => child.once('exit', resolve));
      if (child.exitCode === null && child.kill()) {
        await exited;
      }
      await sleep(500);
    }
    if (!letter) {
      throw new Error('The vault did not open. Restart this PC, then try again.');
    }
    this.#child = child;
    this.#letter = letter;
    child.once('exit', () => {
      if (this.#child === child) {
        this.#child = undefined;
        this.#letter = undefined;
        this.#onLost();
      }
    });
    if (this.#details.letter !== letter) {
      await this.#save({ letter });
    }
  }

  async close() {
    const child = this.#child;
    const letter = this.#letter;
    this.#child = undefined;
    this.#letter = undefined;
    if (letter) {
      await this.#ask(`--unmount=${letter}`, '--force').catch(() => {});
      for (let attempt = 0; attempt < 40 && existsSync(`${letter}:\\`); attempt++) {
        await sleep(100);
      }
    }
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      await this.#ask('--exit').catch(() => {});
      await Promise.race([exited, sleep(3000)]);
      if (child.exitCode === null) {
        child.kill();
        await exited;
      }
    }
  }

  /** Forgets the vault and removes its encrypted files. Only called when their content is safe outside it. */
  async remove() {
    await this.close();
    await rm(this.#file, { force: true });
    this.#details = undefined;
    await rm(this.#cipherFolder, { recursive: true, force: true });
  }
}
