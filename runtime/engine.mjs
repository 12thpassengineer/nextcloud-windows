// The part of the app without a window. NextcloudServer.exe starts it and talks to it through its input and output.
// Usage: node engine.mjs --data <folder with the pointer to the library>
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, networkInterfaces } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { HIDDEN_REASON, createSignInCheck, guard, passesSignInCheck } from './access.mjs';
import { createChannel } from './channel.mjs';
import { ConnectedFolders } from './connected.mjs';
import { diagnose, formatReport } from './diagnose.mjs';
import { analyseFolder, findConnectedFolderProblem, findMediaLocationProblem, getDrive, isInside } from './folders.mjs';
import { getHttpsFiles, makeCertificate, needsRenewal, useBoughtCertificate } from './https.mjs';
import { Home, allowUser, copyChecked, getSystemFolder, hasLibrary, measureFolder } from './home.mjs';
import { assess, planResources, resolveResources, suggestLocation } from './machine.mjs';
import { SignInRequired } from './php.mjs';
import { Services, isPortFree } from './services.mjs';
import { RESERVED_BYTES, Settings } from './settings.mjs';
import { Vault } from './vault.mjs';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SIGN_IN_LASTS_MS = 30 * MINUTE;
const BACKGROUND_WORK_EVERY_MS = 5 * MINUTE;
const MEASURE_AT_MOST_EVERY_MS = MINUTE;

const { values: options } = parseArgs({ options: { data: { type: 'string' } } });
if (!options.data) {
  throw new Error('--data <folder> is required');
}

const app = path.resolve(import.meta.dirname, '..');
const data = path.resolve(options.data);
/** What this app brings: Nextcloud's version, the apps added to it, and a mark that changes with any of them. */
const bundle = JSON.parse(await readFile(path.join(app, 'bundle.json'), 'utf8'));
const home = new Home(data);
const settings = new Settings(data);
const analyses = new Map();
let session;
let computer;
let assessment;
let isAssessmentFailed = false;
let workTimer;
let hostsTimer;
let healthTimer;
let startedAt = 0;
let measureTimer;
let findProblem;
let isFolderMissing = false;
let currentFolder;

/** The admin who signed in to this window. It ends after a while without use. */
const getAdmin = () => (session && session.until > Date.now() ? session.user : undefined);
const extendSession = () => {
  if (getAdmin()) {
    session.until = Date.now() + SIGN_IN_LASTS_MS;
  }
};
const openSession = (user) => {
  session = { user, until: Date.now() + SIGN_IN_LASTS_MS };
  return user;
};

const isLocked = () => {
  const { setupComplete, signInCheck, isLocked: isWanted } = settings.values;
  return setupComplete && !!signInCheck && isWanted && !getAdmin();
};
let wasLocked;
const announceLock = () => {
  if (isLocked() !== wasLocked) {
    wasLocked = isLocked();
    channel.emit('lockChanged', { isLocked: wasLocked });
  }
};

// The reason for a problem can name folders.
const describeState = ({ phase, detail }) => ({ phase, detail: phase === 'failed' && isLocked() ? HIDDEN_REASON : detail });

const services = new Services({ app, onState: (state) => channel.emit('state', describeState(state)) });
const connected = new ConnectedFolders({ services, settings });

const vault = new Vault({
  app,
  protect: (text) => channel.ask('protect', { text }),
  unprotect: (text) => channel.ask('unprotect', { text }),
  onLost: () => void services.stop().finally(() => services.fail('The vault closed unexpectedly. Start Nextcloud again to open it.')),
});

/** Where Nextcloud's own files are: in the folder the user chose, or in the vault inside it. */
const getContent = () => (vault.isOpen ? path.join(vault.root, 'Nextcloud') : settings.values.mediaLocation);

// What moves in or out when the vault is turned on or off. This app's settings stay outside, as they open it.
const CONTENT = ['data', 'apps', 'backups', ...['config', 'sessions', 'database', 'https'].map((name) => path.join('system', name))];
const LEFTOVERS = [
  ...['temporary', 'web'],
  ...['nextcloud', 'php', 'web', 'web-start', 'workers', 'cache', 'database', 'database-start'].flatMap((name) => [`logs/${name}.log`, `logs/${name}.log.old`]),
  'logs/nextcloud.log.1',
].map((name) => path.join('system', name));

const removeContent = async (folder) => {
  for (const name of [...CONTENT, ...LEFTOVERS]) {
    await rm(path.join(folder, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
};

const moveContent = async (from, to, message) => {
  await mkdir(getSystemFolder(to), { recursive: true });
  for (const [index, name] of CONTENT.entries()) {
    services.announce(`${message}, part ${index + 1} of ${CONTENT.length}`);
    if (existsSync(path.join(from, name))) {
      await copyChecked(path.join(from, name), path.join(to, name));
    }
  }
  await allowUser(getSystemFolder(to));
};

const requireRoomForCopy = async (from) => {
  services.announce('Checking the free space');
  const bytes = await measureFolder(from, ['vault']);
  const { freeBytes, root } = await getDrive(settings.values.mediaLocation);
  if (freeBytes < bytes + RESERVED_BYTES) {
    const missing = Math.ceil((bytes + RESERVED_BYTES - freeBytes) / 1024 ** 3);
    throw new Error(`Drive ${root} needs ${missing} GB more free space, because everything is copied and checked before the old copy is removed.`);
  }
};

/** Opens the vault if there is one. Returns false if it needs the user's password first. */
const openVault = async () => {
  if (vault.exists && !vault.isComplete) {
    // Turning it on was interrupted. The files outside it were never touched, so it can start over.
    await vault.remove();
  }
  if (vault.exists && !(await vault.unlockWithWindows())) {
    return false;
  }
  if (settings.values.isContentLeft) {
    if (vault.exists) {
      await removeContent(settings.values.mediaLocation);
    }
    await settings.update({ isContentLeft: false });
  }
  services.use(getContent());
  return true;
};

// usage

let usage;
let uploadProgress;
/** What Nextcloud uses now, beside what it may use. */
const describeUsage = () => {
  if (!usage) {
    return;
  }
  const { cpuPercent, memoryPercent } = settings.values.resources;
  const progress = services.isReady ? [...connected.progress, ...(uploadProgress ? [uploadProgress] : [])].filter(({ total }) => total > 0) : [];
  return { ...usage, progress, cpuLimitPercent: cpuPercent, memoryLimitPercent: memoryPercent };
};

// The page for admins on the website asks here. Only programs that know the secret get an answer.
const usageSecret = randomBytes(24).toString('hex');
const usageServer = createServer(async (request, response) => {
  if (request.url !== `/${usageSecret}` || !usage) {
    response.writeHead(404).end('{}');
    return;
  }
  const storage = await getStorage().catch(() => null);
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...describeUsage(), storage }));
});
await new Promise((resolve) => usageServer.listen(0, '127.0.0.1', resolve));
usageServer.unref();

/** How much of a drive people's own files and the connected folders take, from Nextcloud's database. */
const getSizes = async (root) => {
  if (!services.isReady) {
    return { uploadedBytes: 0, mappedBytes: 0 };
  }
  const [{ bytes }] = await services.query(
    `SELECT COALESCE(SUM(GREATEST(cache.size, 0)), 0) AS bytes FROM oc_filecache AS cache
      INNER JOIN oc_storages AS storages ON storages.numeric_id = cache.storage
      WHERE cache.path IN ('files', 'files_trashbin', 'files_versions', 'uploads') AND storages.id LIKE 'home::%'`,
  );
  const folders = await connected.getAll();
  const mappedBytes = folders.filter(({ path: folder }) => folder.toLowerCase().startsWith(root.toLowerCase())).reduce((sum, folder) => sum + folder.bytes, 0);
  return { uploadedBytes: bytes, mappedBytes };
};

/** Everything in Nextcloud's folder except people's own files, which Nextcloud counts itself. */
const measureOther = async () => {
  const content = getContent();
  const entries = await readdir(path.join(content, 'data'), { withFileTypes: true }).catch(() => []);
  const own = entries.filter((entry) => entry.isDirectory() && /^(appdata_|updater-|files_external$)/.test(entry.name));
  const parts = [measureFolder(content, ['data', 'vault']), ...own.map(({ name }) => measureFolder(path.join(content, 'data', name)))];
  if (vault.isOpen) {
    parts.push(measureFolder(getSystemFolder(settings.values.mediaLocation)));
  }
  return (await Promise.all(parts)).reduce((sum, bytes) => sum + bytes, 0);
};

const measure = async () => {
  clearTimeout(measureTimer);
  const startedAt = Date.now();
  const otherBytes = await measureOther();
  if (otherBytes !== settings.values.otherBytes) {
    await settings.update({ otherBytes });
  }
  if (services.isReady) {
    const { uploadedBytes } = await getSizes(path.parse(settings.values.mediaLocation).root);
    services.isFull = uploadedBytes + otherBytes >= settings.values.storageLimitBytes;
    await services.updateConfig({ hasRoomForPreviews: !services.isFull });
    clearTimeout(measureTimer);
    // A slow drive with many files is measured less often.
    measureTimer = setTimeout(() => void measure().catch((error) => console.error(error)), Math.max(MEASURE_AT_MOST_EVERY_MS, (Date.now() - startedAt) * 20));
    measureTimer.unref();
  }
};

const useFolder = async (folder) => {
  settings.use(getSystemFolder(folder));
  services.use(folder);
  currentFolder = folder;
  await settings.load();
  await vault.use(folder);
  if (settings.values.mediaLocation !== folder) {
    await settings.update({ mediaLocation: folder }); // its drive has another letter now
  }
};

const describeLocation = async (folder) => {
  const isOwn = settings.values.setupComplete && path.resolve(folder) === path.resolve(settings.values.mediaLocation);
  const otherBytes = isOwn ? settings.values.otherBytes : 0;
  const drive = await getDrive(folder);
  const { uploadedBytes, mappedBytes } = isOwn ? await getSizes(drive.root) : { uploadedBytes: 0, mappedBytes: 0 };
  const usedBytes = uploadedBytes + otherBytes;
  const leastBytes = Math.max(usedBytes, 2 * 1024 ** 3);
  const mostBytes = usedBytes + drive.freeBytes - RESERVED_BYTES;
  return {
    path: path.resolve(folder),
    drive,
    uploadedBytes,
    mappedBytes,
    otherBytes,
    usedBytes,
    leastBytes,
    mostBytes,
    hasLibrary: !isOwn && (await hasLibrary(folder)),
    isHardDisk: computer?.drives.find(({ root }) => root.toLowerCase() === drive.root.toLowerCase())?.isSolidState === false,
    suggestedBytes: Math.min(mostBytes, Math.max(leastBytes, Math.round(usedBytes + drive.freeBytes * 0.8))),
  };
};

const getStorage = async () => ({ ...(await describeLocation(settings.values.mediaLocation)), limitBytes: settings.values.storageLimitBytes });

const requireRoom = ({ leastBytes, mostBytes, drive }, limitBytes) => {
  if (mostBytes < leastBytes) {
    throw new Error(`Drive ${drive.root} has too little free space. Choose another drive.`);
  }
  if (!Number.isSafeInteger(limitBytes) || limitBytes < leastBytes || limitBytes > mostBytes) {
    throw new Error('That limit is more than the drive has free, or less than Nextcloud already uses.');
  }
};

const requireWritableFolder = async (folder) => {
  const probe = path.join(folder, `.nextcloud-check-${process.pid}`);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(probe, '');
    await rm(probe);
  } catch (error) {
    throw new Error(`Windows would not let Nextcloud save files in ${folder}. Choose another folder.`, { cause: error });
  }
};

const requireReady = () => {
  if (!services.isReady) {
    throw new Error('Nextcloud is not running. Start it and try again.');
  }
};

/** Connected folders need a real sign-in, also when the settings are not locked. */
const requireAdmin = () => {
  requireReady();
  if (!getAdmin()) {
    throw new SignInRequired();
  }
};

const addFolder = async ({ path: folder, readOnly, isForEveryone }) => {
  const absolute = path.resolve(folder);
  const added = (await connected.getAll()).map((other) => other.path);
  const problem =
    vault.isOpen && isInside(vault.root, absolute)
      ? 'That folder is in the vault, so its files are already in Nextcloud.'
      : await findConnectedFolderProblem(absolute, { mediaLocation: settings.values.mediaLocation, added });
  if (problem) {
    throw new Error(problem);
  }
  return connected.add({ path: absolute, readOnly: readOnly !== false, isForEveryone: isForEveryone === true });
};

const findProblems = () => {
  if (!services.folders) {
    throw new Error('Finish the setup first.');
  }
  return diagnose({ services, connected, settings, bundle, startedAt, port: settings.values.port });
};

const isPercent = (value) => Number.isInteger(value) && value >= 10 && value <= 100;

const checkResources = ({ cpuPercent, memoryPercent }) => {
  if (![cpuPercent, memoryPercent].every((value) => isPercent(value))) {
    throw new Error('Choose between 10% and 100%.');
  }
  return { cpuPercent, memoryPercent };
};

// background work

/** Makes previews of new uploads ahead of time, so they show at once. */
const prepareUploads = async () => {
  const countWaiting = async () => (await services.query('SELECT COUNT(*) AS waiting FROM oc_preview_generation'))[0].waiting;
  const total = await countWaiting();
  if (total === 0) {
    return;
  }
  uploadProgress = { name: 'previews', total, completed: 0, remaining: total };
  const timer = setInterval(async () => {
    const remaining = Math.min(total, await countWaiting().catch(() => total));
    if (uploadProgress) {
      Object.assign(uploadProgress, { remaining, completed: total - remaining });
    }
  }, 2000);
  try {
    await services.php.occ('preview:pre-generate');
  } finally {
    clearInterval(timer);
  }
};

const doBackgroundWork = async () => {
  if (!services.isReady) {
    return;
  }
  const startedAt = Date.now();
  try {
    if (startedAt - settings.values.lastBackupAt > DAY) {
      await services.backUp();
      await settings.update({ lastBackupAt: startedAt });
    }
    await services.php.cron();
    if (!services.isFull) {
      await prepareUploads();
    }
  } catch (error) {
    if (services.isReady) {
      console.error(`Background work: ${error.message}`);
    }
  } finally {
    uploadProgress = undefined;
    planBackgroundWork(Math.max(MINUTE, BACKGROUND_WORK_EVERY_MS - (Date.now() - startedAt)));
  }
};

const planBackgroundWork = (delay) => {
  clearTimeout(workTimer);
  if (services.isReady) {
    workTimer = setTimeout(() => void doBackgroundWork(), delay);
    workTimer.unref();
  }
};

// network

/** The country chosen in Windows, so phone numbers can be written without a country code. */
const getCountry = async () => {
  const { stdout } = await promisify(execFile)('reg', ['query', 'HKCU\\Control Panel\\International\\Geo', '/v', 'Name'], { windowsHide: true }).catch(() => ({ stdout: '' }));
  return stdout.match(/REG_SZ\s+([A-Z]{2})\s*$/)?.[1];
};

const getPort = (port) => (port === 443 ? '' : `:${port}`);

/** The addresses for phones and other computers. */
const getUrl = (address) => {
  const { https, port } = settings.values;
  return https.mode === 'off' ? `http://${address}:${port}` : `https://${address}${getPort(https.port)}`;
};

/** A name in a certificate can stand for many, such as *.example.com, which is no address by itself. */
const getBoughtName = ({ names }) => names.find((name) => !name.startsWith('*.')) ?? names[0].replace('*', 'nextcloud');

/** What the web server needs for the secure connection. A certificate made here is renewed before it ends. */
const getHttps = async () => {
  const { https } = settings.values;
  if (https.mode === 'off') {
    return;
  }
  const folder = services.folders.https;
  const files = getHttpsFiles(folder);
  if (https.mode === 'own' && needsRenewal({ folder, expiresAt: https.expiresAt })) {
    const made = await makeCertificate({ php: services.php, folder, names: getHosts() });
    await settings.update({ https: { ...https, ...made } });
  } else if (!existsSync(files.certificate) || !existsSync(files.key)) {
    console.error('The certificate is missing, so Nextcloud starts without the secure connection.');
    return;
  }
  const { mode, port, names } = settings.values.https;
  return { ...files, port, name: mode === 'bought' ? getBoughtName({ names }) : names[0], isBought: mode === 'bought' };
};

const getAddresses = () =>
  Object.entries(networkInterfaces())
    .filter(([name]) => !/loopback|vethernet|virtualbox|vmware|wsl|bluetooth/i.test(name))
    .flatMap(([name, addresses]) => addresses.map((address) => ({ name, ...address })))
    .filter(({ family, internal, address }) => family === 'IPv4' && !internal && !address.startsWith('169.254.'))
    .map(({ name, address }) => ({ name, url: getUrl(address) }))
    .slice(0, settings.values.https.mode === 'bought' ? 0 : undefined)
    .concat(settings.values.https.mode === 'bought' ? [{ name: 'Your website name', url: getUrl(getBoughtName(settings.values.https)) }] : []);

/** Nextcloud only answers to names it knows. The addresses of a PC change when it joins another network. */
const getHosts = () => {
  const name = hostname().toLowerCase();
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address);
  const { https } = settings.values;
  return [name, `${name}.local`, ...addresses.toSorted(), ...(https.mode === 'bought' ? https.names : [])];
};

/** Notices when Nextcloud locks everyone out while it runs, and opens it again. */
const watchHealth = () => {
  clearInterval(healthTimer);
  let timesInMaintenance = 0;
  healthTimer = setInterval(async () => {
    try {
      timesInMaintenance = services.isReady && (await services.isInMaintenance()) ? timesInMaintenance + 1 : 0;
      if (timesInMaintenance >= 2) {
        timesInMaintenance = 0;
        console.error('Nextcloud was left in maintenance mode. Restarting it.');
        await methods.restart();
      }
    } catch (error) {
      console.error(error);
    }
  }, MINUTE / 2);
  healthTimer.unref();
};

const afterStart = () => {
  startedAt = Date.now();
  watchHealth();
  void measure().catch((error) => console.error(error));
  void connected.keepReading().catch((error) => console.error(error));
  planBackgroundWork(MINUTE / 2);
  clearInterval(hostsTimer);
  hostsTimer = setInterval(() => void services.updateConfig({ hosts: getHosts() }).catch((error) => console.error(error)), MINUTE / 2);
  hostsTimer.unref();
};

const start = async ({ isRepairWanted = false } = {}) => {
  await findFolder();
  if (findProblem) {
    services.fail(findProblem);
    throw new Error(findProblem);
  }
  if (!(await openVault())) {
    services.waitForVault();
    return;
  }
  await settings.update({}); // Nextcloud needs the limit beside the settings before it starts
  const { port, resources, installedVersion, dataFolder, preparedVersion } = settings.values;
  const { cpus, memoryMb } = resolveResources(resources);
  await channel.ask('applyLimits', { cpuPercent: resources.cpuPercent, memoryMb });
  await services.start({
    port,
    installedVersion,
    dataFolder,
    release: bundle.release,
    version: bundle.nextcloud,
    hosts: getHosts(),
    country: await getCountry(),
    hasRoomForPreviews: true,
    host: { policyFile: settings.policyFile.replaceAll('\\', '/'), usageUrl: `http://127.0.0.1:${usageServer.address().port}/${usageSecret}` },
    secrets: await settings.loadSecrets(services.folders.database),
    plan: planResources({ cpus, memoryMb }),
    getHttps,
    apps: bundle.allApps,
    isRepairWanted,
    isPrepared: preparedVersion === bundle.release && !isRepairWanted,
    prepare: async () => {
      await services.php.occ('files:windows-compatible-filenames', '--enable');
      await services.php.occ('background:cron');
      await services.php.occ('db:add-missing-indices');
      await services.php.occ('maintenance:repair', '--include-expensive');
      await services.php.occ('app:enable', ...bundle.neededApps);
      // Recognising people needs another program, so its empty page is left out.
      await services.php.occ('config:app:set', 'photos', 'showPeopleMenuEntry', '--value=false');
      for (const name of bundle.extraApps) {
        // Nextcloud works without them, so a problem in one of them must not stop it.
        await services.php.occ('app:enable', name).catch((error) => console.error(`${name} was not added: ${error.message}`));
      }
      await settings.update({ preparedVersion: bundle.release });
    },
    onInstalled: (installed) => settings.update({ installedVersion: bundle.release, ...installed }),
  });
  if (services.isReady) {
    afterStart();
  }
};

const assessHardware = async ({ hardware }) => {
  computer = hardware;
  assessment = assess(hardware);
  channel.emit('assessed', assessment);
  return assessment;
};

const methods = {
  /** What the app does when it opens, with or without its window. */
  launch: async ({ hardware }) => {
    if (hardware) {
      await assessHardware({ hardware }).catch((error) => console.error(error));
    } else {
      isAssessmentFailed = true;
      channel.emit('assessmentFailed', {});
    }
    if (settings.values.setupComplete) {
      await start();
    }
  },

  load: async () => {
    const { setupComplete, mediaLocation, storageLimitBytes, resources, port, pendingFolders, signInCheck } = settings.values;
    return {
      setupComplete,
      ...(!isLocked() && { mediaLocation, storageLimitBytes, resources, pendingFolders }),
      isFolderMissing,
      vault: { exists: vault.exists, opensByItself: vault.opensByItself, hasDriver: Vault.hasDriver },
      isLocked: isLocked(),
      isLockWanted: settings.values.isLocked,
      url: `http://localhost:${port}`,
      state: describeState(services.state),
      hasAdmin: !!signInCheck,
      admin: getAdmin(),
      assessment,
      isAssessmentFailed,
    };
  },

  assess: assessHardware,

  checkFolder: async ({ path: folder, added = [] }) => {
    const problem = await findConnectedFolderProblem(folder, { mediaLocation: settings.values.mediaLocation, added });
    if (problem) {
      throw new Error(problem);
    }
    return { path: path.resolve(folder) };
  },

  analyseFolder: async ({ path: folder }) => {
    const controller = new AbortController();
    analyses.get(folder)?.abort();
    analyses.set(folder, controller);
    try {
      return await analyseFolder(folder, {
        signal: controller.signal,
        onProgress: (total) => channel.emit('folderProgress', { path: folder, ...total }),
      });
    } finally {
      if (analyses.get(folder) === controller) {
        analyses.delete(folder);
      }
    }
  },

  cancelAnalysis: ({ path: folder }) => analyses.get(folder)?.abort(),

  suggestLocation: ({ folders }) => ({ path: suggestLocation(computer, folders) }),

  describeLocation: async ({ path: folder }) => {
    const problem = await findMediaLocationProblem(folder);
    if (problem) {
      throw new Error(problem);
    }
    return describeLocation(folder);
  },

  completeSetup: async ({ mediaLocation, storageLimitBytes, resources, folders, encryption }) => {
    const location = path.resolve(mediaLocation);
    const problem = await findMediaLocationProblem(location);
    if (problem) {
      throw new Error(problem);
    }
    if (await hasLibrary(location)) {
      throw new Error('That folder already has a Nextcloud library. Open it, or choose another folder.');
    }
    const taken = CONTENT.find((name) => existsSync(path.join(location, name)));
    if (taken) {
      throw new Error(`${path.join(location, taken)} already exists. Choose an empty folder.`);
    }
    requireRoom(await describeLocation(location), storageLimitBytes);
    await requireWritableFolder(location);
    const checked = checkResources(resources);
    settings.use(getSystemFolder(location));
    services.use(location);
    currentFolder = location;
    const id = randomUUID();
    await vault.use(location);
    let recoveryKey;
    if (encryption) {
      try {
        recoveryKey = await vault.create(encryption);
        await vault.markComplete();
      } catch (error) {
        await vault.remove();
        throw error;
      }
    }
    let { port } = settings.values;
    while (!(await isPortFree(port))) {
      port++;
    }
    await settings.update({ id, setupComplete: true, mediaLocation: location, storageLimitBytes, resources: checked, pendingFolders: folders, port });
    await home.remember(location, id);
    return { recoveryKey };
  },

  /** Uses a library made earlier, for example before Windows was installed again. */
  openLibrary: async ({ path: folder }) => {
    const location = path.resolve(folder);
    if (services.state.phase !== 'stopped' && services.state.phase !== 'failed') {
      throw new Error('Stop Nextcloud first.');
    }
    if (!(await hasLibrary(location))) {
      throw new Error('That folder has no Nextcloud library.');
    }
    await useFolder(location);
    await home.remember(location, settings.values.id);
    findProblem = undefined;
    isFolderMissing = false;
    channel.emit('state', describeState(services.state));
  },

  start: () => start(),
  stop: async () => {
    connected.stopReading();
    await services.stop();
    await vault.close();
  },
  restart: async () => {
    if (!settings.values.setupComplete) {
      throw new Error('Finish the setup first.');
    }
    connected.stopReading();
    await services.stop();
    await start();
  },

  /** Puts Nextcloud's own settings and apps back in order. Files, accounts and shares stay. */
  repair: async () => {
    if (!settings.values.installedVersion) {
      throw new Error('Finish the setup first.');
    }
    connected.stopReading();
    await services.stop();
    await start({ isRepairWanted: true });
  },

  getHttps: () => {
    const { mode, expiresAt } = settings.values.https;
    return { mode, expiresAt, urls: getAddresses().map(({ url }) => url) };
  },

  setHttps: async ({ mode, files = [] }) => {
    requireAdmin();
    if (!['off', 'own', 'bought'].includes(mode)) {
      throw new Error('Choose one of the three.');
    }
    const before = settings.values.https;
    const folder = services.folders.https;
    let https = { mode };
    if (mode === 'bought') {
      https = { mode, ...(await useBoughtCertificate({ files, folder })) };
    } else if (mode === 'own') {
      https = { mode, ...(await makeCertificate({ php: services.php, folder, names: getHosts() })) };
    }
    if (mode !== 'off') {
      let port = before.port ?? 443;
      while (before.mode === 'off' && !(await isPortFree(port))) {
        port = port === 443 ? 8443 : port + 1;
      }
      https.port = port;
    }
    await settings.update({ https });
    await methods.restart();
  },

  diagnose: () => findProblems(),
  getReport: async () => ({ text: formatReport(await findProblems(), { bundle, state: services.state }) }),

  createAdmin: async ({ isLocked: isWanted = true, name, email, password }) => {
    if (settings.values.signInCheck) {
      throw new Error('This library already has an admin.');
    }
    const login = String(name).trim();
    await services.install({
      name: login,
      email: email?.trim(),
      password,
      onAccount: async () => {
        await settings.update({ adminId: login, isLocked: isWanted, signInCheck: await createSignInCheck({ name: login, password }) });
        openSession({ id: login, name: login });
      },
    });
    const problems = [];
    for (const folder of settings.values.pendingFolders) {
      await addFolder(folder).catch((error) => problems.push(`${folder.path}: ${error.message}`));
    }
    await settings.update({ pendingFolders: [] });
    afterStart();
    return { problems };
  },

  /** Anyone may try, as the vault itself decides. */
  unlockVault: async ({ password, recoveryKey }) => {
    if (!vault.exists) {
      throw new Error('This library has no vault.');
    }
    await vault.unlock({ password, recoveryKey });
    await start();
  },

  turnOnVault: async ({ password, opensByItself }) => {
    if (vault.exists) {
      throw new Error('The vault is already on.');
    }
    const folder = settings.values.mediaLocation;
    await services.stop();
    try {
      await requireRoomForCopy(folder);
      const recoveryKey = await vault.create({ password, opensByItself });
      await moveContent(folder, getContent(), 'Encrypting your library');
      await settings.update({ isContentLeft: true });
      await vault.markComplete();
      await start();
      return { recoveryKey };
    } catch (error) {
      if (vault.exists && !vault.isComplete) {
        await vault.remove();
        await settings.update({ isContentLeft: false });
      }
      void start().catch(() => {});
      throw error;
    }
  },

  turnOffVault: async (secret) => {
    await vault.check(secret);
    const folder = settings.values.mediaLocation;
    const taken = CONTENT.find((name) => !settings.values.isContentLeft && existsSync(path.join(folder, name)));
    if (taken) {
      throw new Error(`${path.join(folder, taken)} already exists. Move it away first.`);
    }
    await services.stop();
    try {
      await vault.unlock(secret);
      await requireRoomForCopy(getContent());
      await settings.update({ isContentLeft: true });
      await moveContent(getContent(), folder, 'Decrypting your library');
      await vault.remove();
      await settings.update({ isContentLeft: false });
    } finally {
      void start().catch(() => {});
    }
  },

  /** Changes to how the vault opens need the password or the recovery key again. */
  changeVault: async ({ secret, opensByItself, newPassword, isNewRecoveryKey }) => {
    if (newPassword !== undefined) {
      await vault.setPassword(newPassword, secret);
    }
    if (opensByItself !== undefined) {
      await vault.setOpensByItself(opensByItself, newPassword === undefined ? secret : { password: newPassword });
    }
    return { recoveryKey: isNewRecoveryKey ? await vault.replaceRecoveryKey(secret) : undefined };
  },

  signIn: async ({ name, password }) => {
    session = undefined;
    if (services.isReady) {
      const account = await services.php.checkAdmin({ name, password });
      if (!account.isKnown) {
        await new Promise((resolve) => setTimeout(resolve, 1000)); // slows down guessing
        throw new Error('Incorrect name or password');
      }
      if (!account.isAdmin) {
        throw new Error('That account is not an admin. Only an admin can open the settings.');
      }
      await settings.update({ signInCheck: await createSignInCheck({ name, password }) });
      return openSession({ id: account.id, name: account.name });
    }
    if (services.state.phase === 'starting' || services.state.phase === 'stopping') {
      throw new Error('Nextcloud is busy. Try again in a moment.');
    }
    const { signInCheck } = settings.values;
    if (!signInCheck) {
      throw new Error('Start Nextcloud first, then sign in.');
    }
    if (!(await passesSignInCheck(signInCheck, { name, password }))) {
      throw new Error('Incorrect name or password');
    }
    return openSession({ id: name, name });
  },
  signOut: () => {
    session = undefined;
  },

  reportUsage: (measured) => {
    usage = measured;
    channel.emit('usage', describeUsage());
  },

  /** Asked by NextcloudServer.exe before it does something itself that the lock covers. */
  requireAccess: () => {},

  setLock: async ({ isLocked: isWanted }) => {
    if (!getAdmin()) {
      throw new SignInRequired();
    }
    await settings.update({ isLocked: isWanted === true });
  },

  getFolders: () => {
    requireAdmin();
    return connected.getAll();
  },
  addFolder: (folder) => {
    requireAdmin();
    return addFolder(folder);
  },
  scanFolder: ({ id }) => {
    requireAdmin();
    connected.read(id);
  },
  setFolderAccess: async ({ id, readOnly, isForEveryone }) => {
    requireAdmin();
    if (readOnly !== undefined) {
      await connected.setReadOnly(id, readOnly);
    }
    if (isForEveryone !== undefined) {
      await connected.setForEveryone(id, isForEveryone);
    }
  },
  removeFolder: ({ id }) => {
    requireAdmin();
    return connected.remove(id);
  },

  getStorage: async () => {
    await measure();
    return getStorage();
  },

  setStorageLimit: async ({ bytes }) => {
    requireRoom(await describeLocation(settings.values.mediaLocation), bytes);
    await settings.update({ storageLimitBytes: bytes });
    void measure().catch((error) => console.error(error));
  },

  backUp: async () => {
    requireReady();
    const file = await services.backUp();
    await settings.update({ lastBackupAt: Date.now() });
    return { path: file };
  },

  setResources: async (resources) => {
    await settings.update({ resources: checkResources(resources) });
  },

  getAddresses,
};

const quit = async () => {
  for (const analysis of analyses.values()) {
    analysis.abort();
  }
  connected.stopReading();
  await services.stop();
  await vault.close();
  process.exit(0);
};

/** Finds the library where the pointer says. */
const findFolder = async () => {
  findProblem = undefined;
  isFolderMissing = false;
  try {
    const { folder, missing } = await home.find();
    if (missing) {
      isFolderMissing = true;
      settings.values.setupComplete = true;
      findProblem = `Nextcloud's folder ${missing} can't be found. Connect its drive, then try again.`;
      return;
    }
    if (folder && currentFolder !== folder) {
      await useFolder(folder);
    }
  } catch (error) {
    console.error(error); // kept in engine.log, as the window may only say that the admin has to sign in
    settings.values.setupComplete = true;
    findProblem = error.message;
  }
};

// What still works while Nextcloud's folder can't be found.
const NEEDS_NO_LIBRARY = new Set(['assess', 'openLibrary', 'requireAccess']);

const known = await home.find().catch(() => ({}));
if (known.folder) {
  await useFolder(known.folder);
} else if (known.missing) {
  isFolderMissing = true;
  settings.values.setupComplete = true;
}
wasLocked = isLocked();
if (settings.values.setupComplete) {
  services.state = { phase: 'starting', detail: 'Checking this PC' };
}

// A sign-in also ends by itself, after a while without use.
setInterval(announceLock, 10_000).unref();

const channel = createChannel({
  input: process.stdin,
  output: process.stdout,
  methods: guard(
    { ...methods, quit },
    {
      isLocked,
      onUse: (name) => {
        if (findProblem && !NEEDS_NO_LIBRARY.has(name)) {
          throw new Error(findProblem);
        }
        extendSession();
      },
      onDone: announceLock,
    },
  ),
  onClose: () => void quit(),
});
