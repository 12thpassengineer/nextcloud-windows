// Uses the assembled app with an encrypted vault: opens it the right and the wrong ways, loses the password, pulls the
// plug, and turns encryption off and on again. The Dokany driver has to be installed.
// Usage: node vault-app.mjs <app folder> <folder for its data> <folder with samples>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createClient, startEngine, until } from './engine-client.mjs';

const [app, work, samples] = process.argv.slice(2).map((folder) => path.resolve(folder));
const data = path.join(work, 'Vault profile');
const connectedFolder = path.join(samples, '..', 'Connected');
const home = path.join(work, 'Vault library');
const system = path.join(home, 'system');
const admin = { name: 'admin', email: 'admin@example.com', password: 'Correct-Horse-42-Battery' };
const hash = (content) => createHash('sha256').update(content).digest('hex');
const ok = (what) => console.log(`ok   ${what}`);
// The end is random, so it can be recognised wherever it turns up.
const photo = Buffer.concat([await readFile(path.join(samples, 'plain.jpg')), randomBytes(4096)]);
const mark = photo.subarray(-512, -256);

let engine;
let api;
let password = 'first vault password';
const open = async (account) => {
  engine = startEngine(app, data, { account });
  await engine.call('launch', {});
  return (await engine.call('load')).state.phase;
};
const checkPhoto = async () => {
  assert.equal((await engine.call('load')).state.phase, 'ready');
  assert.equal(hash(await api.download('/Holiday photo.jpg')), hash(photo));
  const preview = await api.request('GET', '/index.php/core/preview.png?file=/Holiday%20photo.jpg&x=256&y=256&a=1&forceIcon=0');
  assert.ok((await preview.arrayBuffer()).byteLength > 300);
};
const ping = () => fetch('http://127.0.0.1:8181/status.php').then(() => true, () => false);

await mkdir(connectedFolder, { recursive: true });
await writeFile(path.join(connectedFolder, 'note.txt'), 'kept where it is');

// set up with a vault that asks every time
engine = startEngine(app, data);
await engine.call('launch', {});
const location = await engine.call('describeLocation', { path: home });
const setup = {
  mediaLocation: home,
  storageLimitBytes: location.suggestedBytes,
  resources: { cpuPercent: 100, memoryPercent: 60 },
  folders: [{ path: connectedFolder, readOnly: true }],
};
await assert.rejects(engine.call('completeSetup', { ...setup, encryption: { password: 'short', opensByItself: false } }), /at least 8/);
assert.equal((await engine.call('load')).setupComplete, false);
const { recoveryKey } = await engine.call('completeSetup', { ...setup, encryption: { password, opensByItself: false } });
assert.match(recoveryKey, /^([2-9A-HJ-NP-Z]{4}-){7}[2-9A-HJ-NP-Z]{4}$/);
await engine.call('start');
await engine.call('createAdmin', admin);
api = createClient((await engine.call('load')).url, admin);

// the website, as a person uses it, with everything it keeps in the vault
const pages = ['/', '/apps/files/', '/apps/dashboard/', '/apps/photos/', '/apps/calendar/', '/apps/thispc/', '/settings/user', '/settings/users', '/settings/admin/overview'];
const useWebsite = async (client, addresses) => {
  const session = await client.openSession();
  const problems = [];
  for (const address of addresses) {
    const { status } = await session.get(address);
    if (status !== 200) {
      problems.push(`${address}: ${status}`);
    }
  }
  assert.deepEqual(problems, []);
};
const showErrors = async () => {
  for (const letter of 'VWXYZUTSR') {
    const log = await readFile(`${letter}:\\Nextcloud\\system\\logs\\nextcloud.log`, 'utf8').catch(() => '');
    for (const line of log.split('\n').filter(Boolean)) {
      const { level, message, url, exception } = JSON.parse(line);
      if (level >= 3) {
        console.log(`     ${url} ${String(message).slice(0, 300)} [${exception?.Exception} ${exception?.File}:${exception?.Line}]`);
      }
    }
  }
};
try {
  await useWebsite(api, pages);
  await api.ocs('POST', '/cloud/users', { userid: 'anna', password: 'Another-Staple-77-Pencil' });
  await useWebsite(createClient((await engine.call('load')).url, { name: 'anna', password: 'Another-Staple-77-Pencil' }), ['/', '/apps/files/', '/settings/user']);
  assert.equal((await engine.call('getFolders')).length, 1);
} finally {
  await showErrors();
}
ok('the website and a second person work with the vault');
await api.dav('PUT', '/Holiday photo.jpg', { body: photo });
await checkPhoto();
ok('Nextcloud runs from a vault');

const checkEncrypted = async () => {
  assert.deepEqual((await readdir(home)).toSorted(), ['system', 'vault']);
  assert.ok(!(await readdir(system)).some((name) => ['database', 'config', 'sessions'].includes(name)), 'the database is in the vault');
  const names = await readdir(path.join(home, 'vault'), { recursive: true });
  assert.ok(names.length > 100);
  assert.ok(!names.some((name) => /appdata|config|database|\.jpg|\.php/i.test(name)), 'names are encrypted');
  const readable = await Promise.all(
    names.map(async (name) => {
      const content = await readFile(path.join(home, 'vault', name)).catch(() => Buffer.alloc(0));
      return content.includes(mark) || content.includes('Holiday photo');
    }),
  );
  assert.ok(!readable.includes(true), 'content is encrypted');
  const kept = await readFile(path.join(system, 'vault.json'), 'utf8');
  assert.ok(!kept.includes(password) && !kept.includes(recoveryKey));
};
assert.equal(await engine.quit(), 0);
await checkEncrypted();
ok('files, previews, names and the database are encrypted on the drive');

// opening it
assert.equal(await open(), 'vaultLocked');
assert.equal(await ping(), false, 'nothing runs before the vault is open');
await assert.rejects(engine.call('unlockVault', { password: 'wrong password' }), { code: 'WRONG_KEY' });
await assert.rejects(engine.call('unlockVault', { recoveryKey: recoveryKey.replaceAll(/[2-9]/g, 'A') }), { code: 'WRONG_KEY' });
await engine.call('start');
assert.equal((await engine.call('load')).state.phase, 'vaultLocked', 'starting does not go around the vault');
await assert.rejects(engine.call('turnOffVault', { password }), { code: 'SIGN_IN_REQUIRED' });
await engine.call('unlockVault', { password });
await checkPhoto();
await engine.call('stop');
await engine.call('start');
assert.equal((await engine.call('load')).state.phase, 'vaultLocked', 'stopping Nextcloud closes the vault');
ok('only the right password opens the vault, at every start');

// a forgotten password
await engine.call('unlockVault', { recoveryKey: recoveryKey.toLowerCase().replaceAll('-', ' ') });
await checkPhoto();
await engine.call('signIn', admin);
await assert.rejects(engine.call('changeVault', { secret: { password: 'wrong password' }, newPassword: 'second vault password' }), { code: 'WRONG_KEY' });
await engine.call('changeVault', { secret: { recoveryKey }, newPassword: 'second vault password' });
assert.equal(await engine.quit(), 0);
assert.equal(await open(), 'vaultLocked');
await assert.rejects(engine.call('unlockVault', { password }), { code: 'WRONG_KEY' });
password = 'second vault password';
await engine.call('unlockVault', { password });
await checkPhoto();
ok('the recovery key opens the vault and sets a new password');

// opening by itself
await engine.call('signIn', admin);
await engine.call('changeVault', { secret: { password }, opensByItself: true });
assert.equal(await engine.quit(), 0);
assert.equal(await open(), 'ready');
await checkPhoto();
assert.equal(await engine.quit(), 0);
assert.equal(await open('another account'), 'vaultLocked');
await engine.call('unlockVault', { password });
await checkPhoto();
assert.equal(await engine.quit(), 0);
ok('it can open by itself, but only for the same Windows account');

// the vault program ends while Nextcloud runs
assert.equal(await open(), 'ready');
execFileSync('taskkill', ['/IM', 'cppcryptfs.exe', '/F']);
await until('Nextcloud to notice', async () => (await engine.call('load')).state.phase === 'failed');
await engine.call('start');
await checkPhoto();
ok('nothing is lost when the vault closes unexpectedly');

// off and on again
await engine.call('signIn', admin);
await assert.rejects(engine.call('turnOffVault', { password: 'wrong password' }), { code: 'WRONG_KEY' });
await engine.call('turnOffVault', { password });
await until('Nextcloud to start again', async () => (await engine.call('load')).state.phase === 'ready');
await checkPhoto();
assert.ok(!existsSync(path.join(home, 'vault')) && existsSync(path.join(system, 'database')));
ok('encryption can be turned off');

assert.equal(await engine.quit(), 0);
await mkdir(path.join(home, 'vault'));
await writeFile(path.join(home, 'vault', 'half.copy'), 'x');
await writeFile(path.join(system, 'vault.json'), JSON.stringify({ isComplete: false }));
assert.equal(await open(), 'ready');
await checkPhoto();
assert.ok(!existsSync(path.join(home, 'vault')));
ok('an interrupted change leaves the library as it was');

await engine.call('signIn', admin);
password = 'third vault password';
await engine.call('turnOnVault', { password, opensByItself: false });
await checkPhoto();
assert.equal(await engine.quit(), 0);
await checkEncrypted();
assert.equal(await open(), 'vaultLocked');
await engine.call('unlockVault', { password });
await checkPhoto();
assert.equal(await engine.quit(), 0);
ok('an existing library can be encrypted, and no unencrypted copy stays');
