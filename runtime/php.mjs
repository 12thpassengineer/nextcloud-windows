// Runs Nextcloud's own command line, and writes the settings PHP and Nextcloud start with.
import { spawn } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const toForwardSlashes = (value) => value.replaceAll('\\', '/');

export class SignInRequired extends Error {
  code = 'SIGN_IN_REQUIRED';

  constructor() {
    super('Sign in as the admin first.');
  }
}

const literal = (value) => {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => literal(item)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    return `[${Object.entries(value)
      .map(([key, item]) => `${literal(key)} => ${literal(item)}`)
      .join(', ')}]`;
  }
  return typeof value === 'string' ? `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'` : String(value);
};

/** Written beside the old file and then swapped, so Nextcloud never reads half a file. */
export const writeWhole = async (file, content) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, content, { flush: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(`${file}.tmp`, file);
      return;
    } catch (error) {
      // Windows refuses while another program has the file open, which only takes a moment.
      if (attempt === 40) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

export const formatConfig = (values) => `<?php\n// Written by Nextcloud Server for Windows at every start. Changes here are lost.\n$CONFIG = ${literal(values)};\n`;

export const formatIni = (values) =>
  Object.entries(values)
    .flatMap(([key, value]) => [value].flat().map((item) => `${key} = ${typeof item === 'number' ? item : `"${item}"`}`))
    .join('\r\n');

/** The PHP settings Nextcloud's documentation asks for. */
export const getIni = ({ app, folders, workerMemoryMb }) => {
  const certificates = toForwardSlashes(path.join(app, 'nextcloud', 'resources', 'config', 'ca-bundle.crt'));
  const temporary = toForwardSlashes(folders.temporary);
  return {
    extension_dir: toForwardSlashes(path.join(app, 'php', 'ext')),
    extension: ['mbstring', 'bz2', 'curl', 'exif', 'fileinfo', 'gd', 'gmp', 'intl', 'ldap', 'openssl', 'pdo_pgsql', 'pgsql', 'sodium', 'zip', 'redis', 'imagick'].map((name) => `php_${name}.dll`),
    // In PHP 8.4 this one is not an ordinary extension yet.
    zend_extension: 'opcache',
    auto_prepend_file: toForwardSlashes(path.join(app, 'runtime', 'php', 'windows.php')),
    default_charset: 'UTF-8',
    'date.timezone': 'UTC',
    memory_limit: `${workerMemoryMb}M`,
    max_execution_time: 3600,
    max_input_time: 3600,
    upload_max_filesize: '1024G',
    post_max_size: '1024G',
    max_file_uploads: 100,
    output_buffering: 0,
    enable_post_data_reading: 1,
    display_errors: 0,
    display_startup_errors: 0,
    log_errors: 1,
    error_log: toForwardSlashes(path.join(folders.logs, 'php.log')),
    expose_php: 0,
    upload_tmp_dir: temporary,
    sys_temp_dir: temporary,
    'session.save_path': toForwardSlashes(folders.sessions),
    'session.gc_maxlifetime': 86_400,
    'session.gc_probability': 1,
    'session.gc_divisor': 1000,
    'curl.cainfo': certificates,
    'openssl.cafile': certificates,
    realpath_cache_size: '16M',
    'opcache.enable': 1,
    'opcache.memory_consumption': 192,
    'opcache.interned_strings_buffer': 24,
    'opcache.max_accelerated_files': 30_000,
    'opcache.revalidate_freq': 60,
    'opcache.save_comments': 1,
    'cgi.fix_pathinfo': 1,
    'fastcgi.logging': 0,
  };
};

export class Php {
  #app;
  #getFolders;
  #running = new Set();

  constructor({ app, getFolders }) {
    this.#app = app;
    this.#getFolders = getFolders;
  }

  get iniFile() {
    return path.join(this.#getFolders().config, 'php.ini');
  }

  get env() {
    const { config, temporary } = this.#getFolders();
    const bundled = ['php', 'ffmpeg', 'postgres/bin'].map((folder) => path.join(this.#app, folder));
    return {
      ...process.env,
      PATH: [...bundled, process.env.PATH].join(path.delimiter),
      TEMP: temporary,
      TMP: temporary,
      // Without it nobody can sign in on a PC that has no OpenSSL of its own.
      OPENSSL_CONF: path.join(this.#app, 'php', 'extras', 'ssl', 'openssl.cnf'),
      NEXTCLOUD_CONFIG_DIR: toForwardSlashes(config),
      PHPRC: config,
      // Only the programs that came with this app decide which settings files are read.
      PHP_INI_SCAN_DIR: '',
    };
  }

  /** Runs a PHP file and gives it what it needs through its input, as other programs can read a command line. */
  #run(file, input, { onLine } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(path.join(this.#app, 'php', 'php.exe'), ['-c', this.iniFile, file], {
        cwd: path.join(this.#app, 'nextcloud'),
        env: this.env,
        windowsHide: true,
      });
      this.#running.add(child);
      let output = '';
      let errors = '';
      child.stdout.setEncoding('utf8').on('data', (text) => {
        output += text;
        onLine?.(text);
      });
      child.stderr.setEncoding('utf8').on('data', (text) => {
        errors = (errors + text).slice(-20_000);
      });
      child.once('error', reject);
      child.once('close', (code) => {
        this.#running.delete(child);
        resolve({ code, output, errors });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  /** One of Nextcloud's own commands. Its messages become the error if it fails. */
  occ(...args) {
    return this.#occ(args);
  }

  /** Makes previews ahead of time, and says when it goes on to the next file. */
  previews(args, onFile) {
    return this.#occ([...args, '-vv'], (text) => {
      for (const _ of text.matchAll(/generating previews? for/gi)) {
        onFile();
      }
    });
  }

  async #occ(args, onLine) {
    const { code, output, errors } = await this.#run(path.join(this.#app, 'runtime', 'php', 'occ.php'), JSON.stringify([...args, '--no-warnings', '--no-interaction']), { onLine });
    if (code !== 0) {
      const reason = `${output}\n${errors}`.trim().split(/\r?\n/).slice(0, 8).join('\n');
      throw Object.assign(new Error(reason || `Nextcloud ended with ${code}.`), { output, errors });
    }
    return output.trim();
  }

  /** Nextcloud's background work, which it wants to do every five minutes. */
  async cron() {
    const { code, output, errors } = await this.#run(path.join(this.#app, 'nextcloud', 'cron.php'), '');
    if (code !== 0) {
      throw new Error(`Background work ended with ${code}: ${`${output}\n${errors}`.trim().slice(0, 2000)}`);
    }
  }

  async makeCertificate(names) {
    const { output, errors } = await this.#run(path.join(this.#app, 'runtime', 'php', 'certificate.php'), JSON.stringify({ names }));
    const answer = output.match(/^nextcloud-server:(.*)$/m)?.[1];
    if (!answer) {
      throw new Error(`The certificate could not be made. ${`${output}\n${errors}`.trim().slice(0, 300)}`);
    }
    return JSON.parse(answer);
  }

  /** Whether this is the right password of an admin. Nextcloud itself decides. */
  async checkAdmin({ name, password }) {
    const { code, output, errors } = await this.#run(path.join(this.#app, 'runtime', 'php', 'sign-in.php'), JSON.stringify({ name, password }));
    const answer = output.match(/^nextcloud-server:(.*)$/m)?.[1];
    if (code !== 0 || !answer) {
      throw new Error(`Nextcloud could not check the sign-in. ${`${output}\n${errors}`.trim().slice(0, 300)}`);
    }
    return JSON.parse(answer);
  }

  /** Ends commands that are still running, such as reading a large folder. They continue where they were next time. */
  async stop() {
    await Promise.all(
      [...this.#running].map((child) => {
        const closed = new Promise((resolve) => child.once('close', resolve));
        child.kill();
        return closed;
      }),
    );
  }
}
