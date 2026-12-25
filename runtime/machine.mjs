// Decides whether this PC can run Nextcloud, and how much of it Nextcloud may use.
// Nextcloud's own minimums, plus what the database and Windows need.
import { availableParallelism, totalmem } from 'node:os';
import path from 'node:path';

const GIB = 1024 ** 3;

const gigabytes = (bytes) => `${Math.floor(bytes / GIB)} GB`;

const checkWindows = ({ name, build, is64Bit, isArm }) => {
  const value = `${name}, build ${build}`;
  const need = 'Windows 10 or 11, 64-bit';
  if (!is64Bit || build < 18_362) {
    return { value, need, status: 'bad', note: 'Update Windows, then check again.' };
  }
  if (isArm) {
    return { value, need, status: 'warn', note: 'This PC has an ARM processor, so Nextcloud will run slower.' };
  }
  return { value, need, status: 'good' };
};

const checkProcessor = ({ name, cores, threads, hasSse42 }) => {
  const value = `${name}, ${cores} ${cores === 1 ? 'core' : 'cores'}`;
  const need = '2 cores, 4 recommended';
  if (!hasSse42) {
    return { value, need, status: 'bad', note: 'This processor is too old. Nextcloud needs one made after about 2012.' };
  }
  if (threads < 2) {
    return { value, need, status: 'bad', note: 'Nextcloud needs a processor with at least 2 cores.' };
  }
  if (cores < 4) {
    return { value, need, status: 'warn', note: 'With several people at once it will be slower.' };
  }
  return { value, need, status: 'good' };
};

const checkMemory = ({ installedMb }) => {
  const value = `${Math.round(installedMb / 1024)} GB`;
  const need = '4 GB, 8 GB recommended';
  if (installedMb < 3.5 * 1024) {
    return { value, need, status: 'bad', note: 'Windows and Nextcloud would run out of memory.' };
  }
  if (installedMb < 7.5 * 1024) {
    return { value, need, status: 'warn', note: 'Close other large programs while many files are uploading.' };
  }
  return { value, need, status: 'good' };
};

const checkDrive = (drive) => {
  if (!drive) {
    return { value: 'None found', need: '10 GB free, SSD recommended', status: 'bad', note: 'Nextcloud needs a drive that stays connected.' };
  }
  const { root, freeBytes, isSolidState } = drive;
  const kind = isSolidState === false ? 'hard disk' : isSolidState ? 'SSD' : 'drive';
  const value = `${root.replace('\\', '')} ${kind}, ${gigabytes(freeBytes)} free`;
  const need = '10 GB free, SSD recommended';
  if (freeBytes < 10 * GIB) {
    return { value, need, status: 'bad', note: `Free up some space on ${root.replace('\\', '')}, then check again.` };
  }
  if (isSolidState === false) {
    return { value, need, status: 'warn', note: 'Searching and scrolling are faster with an SSD.' };
  }
  return { value, need, status: 'good' };
};

/** Below this Nextcloud itself runs out of memory. */
const getLeastMemoryMb = (totalMb) => (totalMb < 7.5 * 1024 ? 2 : 3) * 1024;

/** The shares of this PC the user can choose from, in percent. */
export const getLimits = ({ processor, memory }) => {
  const least = Math.min(75, Math.ceil((getLeastMemoryMb(memory.usableMb) / memory.usableMb) * 20) * 5);
  return {
    cpu: { least: 20, most: 100, suggested: 50, threads: processor.threads },
    memory: { least, most: 90, suggested: Math.max(least, 50), totalGb: memory.usableMb / 1024 },
  };
};

/** What the chosen shares come to on this PC. */
export const resolveResources = ({ cpuPercent, memoryPercent }) => {
  const totalMb = totalmem() / 1024 ** 2;
  return {
    cpus: Math.max(2, Math.round((availableParallelism() * cpuPercent) / 100)),
    memoryMb: Math.round(Math.max(getLeastMemoryMb(totalMb), (totalMb * memoryPercent) / 100)),
  };
};

export const assess = (hardware) => {
  // Where Nextcloud would suggest to keep its folder.
  const [drive] = hardware.drives.filter(({ isRemovable }) => !isRemovable).toSorted((a, b) => b.freeBytes - a.freeBytes);
  const rows = [
    { name: 'Windows', ...checkWindows(hardware.windows) },
    { name: 'Processor', ...checkProcessor(hardware.processor) },
    { name: 'Memory', ...checkMemory(hardware.memory) },
    { name: 'Storage drive', ...checkDrive(drive) },
  ];
  const verdict = rows.some(({ status }) => status === 'bad')
    ? 'blocked'
    : rows.some(({ status }) => status === 'warn')
      ? 'limited'
      : 'ready';
  return { verdict, rows, limits: getLimits(hardware) };
};

/** Beside the folders already on this PC, or else on the drive with the most free space. */
export const suggestLocation = ({ drives, userFolder }, folders) => {
  const roots = folders.map((folder) => path.parse(folder).root.toLowerCase());
  const usable = drives.filter(({ isRemovable }) => !isRemovable).toSorted((a, b) => b.freeBytes - a.freeBytes);
  const drive = usable.find(({ root }) => roots.includes(root.toLowerCase())) ?? usable[0];
  return drive.isSystem ? path.join(userFolder, 'Nextcloud Server') : path.join(drive.root, 'Nextcloud Server');
};

/** Shares the memory and processor threads the user allows between the programs Nextcloud is made of. */
export const planResources = ({ cpus, memoryMb }) => {
  const share = (fraction, least, most) => Math.round(Math.min(most, Math.max(least, memoryMb * fraction)));
  const databaseMb = share(0.125, 128, 1024);
  // Each worker answers one request at a time and usually needs about 100 MB, but much more for a large photo.
  const workers = Math.max(4, Math.min(cpus * 3, Math.floor((memoryMb - databaseMb - 512) / 200), 24));
  return {
    workers,
    workerMemoryMb: 512,
    queueMb: share(0.03, 64, 256),
    database: {
      shared_buffers: `${databaseMb}MB`,
      effective_cache_size: `${share(0.5, 512, 16_384)}MB`,
      maintenance_work_mem: `${share(0.05, 64, 512)}MB`,
      max_connections: '200',
      max_parallel_workers: String(cpus),
      max_parallel_workers_per_gather: String(Math.min(4, Math.ceil(cpus / 2))),
    },
  };
};
