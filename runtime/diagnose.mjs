// Looks for what is wrong, in words the admin understands, and writes a report without anyone's file names.
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MOST_LOG_BYTES = 4 * 1024 ** 2;
const MOST_ERRORS = 12;

/** The end of a log, as an old one can be large. */
const readEnd = async (file) => {
  const handle = await open(file).catch(() => {});
  if (!handle) {
    return '';
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - MOST_LOG_BYTES);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await handle.close();
  }
};

/** Takes out names of files, folders and addresses. What stays is where in the program it happened. */
export const mask = (text) =>
  String(text)
    .replaceAll(/[a-z]:[\\/](?:[^"'\n:*?<>|]*?[\\/])?(nextcloud[\\/](?:lib|core|apps|3rdparty)[\\/][^\s"'()]*)/gi, '$1')
    .replaceAll(/[a-z]:[\\/][^"'\n:*?<>|]*/gi, '(folder)')
    .replaceAll(/(["'])\/[^"'\n]*\1/g, '(file)')
    .replaceAll(/\/files\/[^\s"']*/g, '/files/(file)')
    .replaceAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '(address)')
    .replaceAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '(email)');

/** What went wrong since then, each kind once, with how often. */
export const readErrors = async (logs, since = Date.now() - DAY) => {
  const kinds = new Map();
  const add = (at, from, message, place) => {
    const key = mask(`${from}: ${message}`).slice(0, 400);
    const kind = kinds.get(key) ?? { message: key, place: place && mask(place), times: 0, lastAt: 0 };
    kind.times++;
    kind.lastAt = Math.max(kind.lastAt, at);
    kinds.set(key, kind);
  };
  for (const line of (await readEnd(path.join(logs, 'nextcloud.log'))).split('\n')) {
    try {
      const { level, time, app, message, exception } = JSON.parse(line);
      const at = Date.parse(time);
      // Files that were refused, for example for their name, are an answer to the person who sent them.
      if (level >= 3 && at >= since && !/deprecated|default value will change/i.test(message) && !/^Sabre\\DAV|OCA\\DAV\\Connector\\Sabre\\Exception/.test(exception?.Exception ?? '')) {
        add(at, app, message, exception && `${exception.File}:${exception.Line}`);
      }
    } catch {
      // the first or last line can be half a line
    }
  }
  for (const line of (await readEnd(path.join(logs, 'php.log'))).split('\n')) {
    const [, time, message] = line.match(/^\[([^\]]+)\] PHP (?:Fatal|Parse) error:\s+(.*)$/) ?? [];
    const at = Date.parse(time);
    if (message && at >= since) {
      add(at, 'PHP', message);
    }
  }
  return [...kinds.values()].toSorted((a, b) => b.lastAt - a.lastAt).slice(0, MOST_ERRORS);
};

export const diagnose = async ({ services, connected, settings, bundle, port, startedAt }) => {
  const checks = [];
  const good = (name, value) => checks.push({ name, status: 'good', value });
  const bad = (name, value, note) => checks.push({ name, status: 'bad', value, note });
  const warn = (name, value, note) => checks.push({ name, status: 'warn', value, note });
  /** One check that fails must not hide the others. */
  const check = async (name, action) => {
    try {
      await action();
    } catch (error) {
      bad(name, 'Could not be checked', mask(error.message).slice(0, 200));
    }
  };

  if (!services.isReady) {
    bad('Nextcloud', 'Not running', services.state.detail || 'Start it, or press Repair.');
  } else {
    await check('Website', async () => {
      const answer = await fetch(`http://127.0.0.1:${port}/status.php`, { signal: AbortSignal.timeout(20_000) });
      const { installed } = await answer.json();
      if (installed) {
        good('Website', 'Answers');
      } else {
        bad('Website', 'Does not answer properly', 'Press Repair.');
      }
    });
  }

  await check('Maintenance mode', async () => {
    if (await services.isInMaintenance()) {
      bad('Maintenance mode', 'On, so nobody can use Nextcloud', 'Press Repair to turn it off.');
    } else {
      good('Maintenance mode', 'Off');
    }
  });

  if (services.isReady) {
    await check('Database', async () => {
      const [{ files }] = await services.query('SELECT COUNT(*) AS files FROM oc_filecache');
      good('Database', `Works, knows ${files.toLocaleString('en')} files and folders`);
    });
    await check('Background work', async () => {
      const [last] = await services.query(`SELECT configvalue AS at FROM oc_appconfig WHERE appid = 'core' AND configkey = 'lastcron'`);
      const at = Number(last?.at ?? 0) * 1000;
      const minutes = Math.round((Date.now() - at) / 60_000);
      if (minutes <= 30) {
        good('Background work', minutes < 1 ? 'Ran just now' : `Ran ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`);
      } else if (Date.now() - startedAt < 10 * 60_000) {
        good('Background work', 'Starts a few minutes after Nextcloud');
      } else {
        warn('Background work', at > 0 ? `Last ran ${Math.round(minutes / 60)} hours ago` : 'Has not run yet', 'Restart Nextcloud. If this stays, press Repair.');
      }
    });
    await check('Apps', async () => {
      const on = await services.query(`SELECT appid AS name FROM oc_appconfig WHERE configkey = 'enabled' AND configvalue <> 'no'`);
      const names = on.map(({ name }) => name);
      const others = names.filter((name) => !bundle.allApps.includes(name));
      const missing = [...bundle.neededApps, ...bundle.extraApps].filter((name) => !names.includes(name));
      if (others.length > 0 || missing.length > 0) {
        bad('Apps', [others.length > 0 && `Not part of this version: ${others.join(', ')}`, missing.length > 0 && `Turned off: ${missing.join(', ')}`].filter(Boolean).join('. '), 'Press Repair.');
      } else {
        good('Apps', 'Only the tested ones are on');
      }
    });
    await check('Connected folders', async () => {
      const folders = await connected.getAll();
      const gone = folders.filter((folder) => !existsSync(folder.path));
      if (gone.length > 0) {
        warn('Connected folders', `${gone.length} of ${folders.length} can't be reached`, 'Connect the drive they are on.');
      } else {
        good('Connected folders', folders.length === 0 ? 'None' : `All ${folders.length} can be reached`);
      }
    });
    if (services.isFull) {
      bad('Storage', 'The limit has been reached', 'Raise the limit on the Storage page, or delete files.');
    } else {
      good('Storage', 'Within the limit');
    }
  }
  const { lastBackupAt, https } = settings.values;
  if (https.mode === 'off') {
    good('Secure connection', 'Off');
  } else if (https.expiresAt < Date.now()) {
    bad('Secure connection', 'The certificate has expired', 'Choose the new files on the Security page.');
  } else if (https.mode === 'bought' && https.expiresAt < Date.now() + 21 * DAY) {
    warn('Secure connection', `The certificate ends on ${new Date(https.expiresAt).toLocaleDateString('en', { dateStyle: 'medium' })}`, 'Get a new one from the seller.');
  } else {
    good('Secure connection', 'On');
  }
  if (lastBackupAt > Date.now() - 3 * DAY) {
    good('Database backup', new Date(lastBackupAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }));
  } else {
    warn('Database backup', lastBackupAt ? 'Older than three days' : 'None yet', 'One is made every day while Nextcloud runs.');
  }

  const errors = await readErrors(services.folders.logs);
  return { checks, errors };
};

export const formatReport = ({ checks, errors }, { bundle, state }) =>
  [
    'Nextcloud Server for Windows, report',
    `Made ${new Date().toISOString()}`,
    `Version ${bundle.release}`,
    `State: ${state.phase}${state.detail ? `, ${mask(state.detail)}` : ''}`,
    '',
    'Checks',
    ...checks.map(({ name, status, value, note }) => `- ${status.toUpperCase()} ${name}: ${mask(value)}${note && status !== 'good' ? ` (${mask(note)})` : ''}`),
    '',
    'Errors of the last 24 hours. Names of files and folders are left out.',
    ...(errors.length === 0 ? ['- None'] : errors.map(({ message, place, times, lastAt }) => `- ${times}x, last ${new Date(lastAt).toISOString()}: ${message}${place ? ` [${place}]` : ''}`)),
    '',
  ].join('\r\n');
