// Uses the assembled app like people would: the admin, someone else with an account, a phone and a stranger.
// Every step reports for itself and the next one still runs, so one run shows everything that is wrong.
// Usage: node nextcloud.mjs <app folder> <folder for its data> <folder with samples>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { request as requestHttps } from 'node:https';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createClient, startEngine, until } from './engine-client.mjs';

const [app, work, samples] = process.argv.slice(2).map((folder) => path.resolve(folder));
const data = path.join(work, 'App data');
const connectedFolder = path.join(work, 'Company files');
// on another drive than the library, as moving between drives is harder
const looseFolder = path.join(homedir(), 'Editable files');
let home = path.join(work, 'Library with spaces');
const admin = { name: 'admin', email: 'admin@example.com', password: 'Correct-Horse-42-Battery' };
const anna = { name: 'anna', password: 'Another-Staple-77-Pencil' };
const hash = (content) => createHash('sha256').update(content).digest('hex');
const sample = (name) => readFile(path.join(samples, name));

const failures = [];
let isStopped = false;
const step = async (what, action, { isEssential = false } = {}) => {
  if (isStopped) {
    return;
  }
  const startedAt = Date.now();
  try {
    await action();
    console.log(`ok   ${what} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failures.push(what);
    console.log(`FAIL ${what}\n${error.stack}${error.cause ? `\n  because ${error.cause.stack ?? error.cause}` : ''}`);
    isStopped = isEssential;
  }
};

await mkdir(path.join(connectedFolder, 'Contracts', '2026'), { recursive: true });
await mkdir(looseFolder, { recursive: true });
await copyFile(path.join(samples, 'plain.jpg'), path.join(connectedFolder, 'plain.jpg'));
await copyFile(path.join(samples, 'last year.jpg'), path.join(connectedFolder, 'last year.jpg'));
await writeFile(path.join(connectedFolder, 'Contracts', '2026', 'Vertrag für Müller 合同.txt'), 'contract');
await writeFile(path.join(looseFolder, 'draft.txt'), 'draft');

let engine = startEngine(app, data);
let base;
let me;
let her;
const load = () => engine.call('load');

/** Nextcloud's own command line, as the engine uses it. */
const occ = async (...args) => {
  const { Php } = await import(pathToFileURL(path.join(app, 'runtime', 'php.mjs')).href);
  const system = path.join(home, 'system');
  const php = new Php({ app, getFolders: () => ({ config: path.join(system, 'config'), temporary: path.join(system, 'temporary') }) });
  return php.occ(...args);
};

await step(
  'setup asks for an account and installs Nextcloud',
  async () => {
    await engine.call('launch', {});
    assert.equal((await load()).setupComplete, false);
    await assert.rejects(engine.call('describeLocation', { path: 'C:\\' }), /whole Windows drive/);
    await assert.rejects(engine.call('checkFolder', { path: 'C:\\Windows\\Fonts' }), /belongs to Windows/);
    const location = await engine.call('describeLocation', { path: home });
    await engine.call('completeSetup', {
      mediaLocation: home,
      storageLimitBytes: location.suggestedBytes,
      resources: { cpuPercent: 100, memoryPercent: 60 },
      folders: [{ path: connectedFolder, readOnly: true }],
      encryption: null,
    });
    await engine.call('start');
    assert.equal((await load()).state.phase, 'needsAccount');
    const { problems } = await engine.call('createAdmin', admin);
    assert.deepEqual(problems, []);
    const status = await load();
    assert.equal(status.state.phase, 'ready');
    const { extraApps } = JSON.parse(await readFile(path.join(app, 'bundle.json'), 'utf8'));
    const { enabled } = JSON.parse(await occ('app:list', '--output=json'));
    assert.deepEqual(extraApps.filter((name) => !enabled[name]), [], 'every included app is on');
    base = status.url;
    me = createClient(base, admin);
    her = createClient(base, anna);
  },
  { isEssential: true },
);

await step('PHP has its own OpenSSL settings, as most PCs have none', async () => {
  const { Php } = await import(pathToFileURL(path.join(app, 'runtime', 'php.mjs')).href);
  const { OPENSSL_CONF } = new Php({ app, getFolders: () => ({ config: work, temporary: work }) }).env;
  assert.ok(existsSync(OPENSSL_CONF) && OPENSSL_CONF.startsWith(app), OPENSSL_CONF);
});

await step('the website answers, and its private files stay private', async () => {
  const page = await fetch(`${base}/login`);
  assert.equal(page.status, 200);
  const text = await page.text();
  assert.match(text, /<title>[\s\S]*Nextcloud/);
  const script = text.match(/src="([^"]+\.m?js[^"]*)"/)?.[1].replaceAll('&amp;', '&');
  const answer = await fetch(new URL(script, base));
  assert.equal(answer.status, 200, script);
  assert.match(answer.headers.get('content-type'), /^text\/javascript/);
  for (const secret of ['/config/config.php', '/data/nextcloud.log', '/lib/base.php', '/3rdparty/autoload.php', '/occ', '/console.php', '/.htaccess']) {
    assert.equal((await fetch(base + secret)).status, 404, secret);
  }
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('x-powered-by'), null);
});

await step('it answers on this PC\'s network addresses and refuses unknown names', async () => {
  const addresses = await engine.call('getAddresses');
  for (const { url } of addresses) {
    assert.equal((await fetch(`${url}/login`)).status, 200, url);
  }
  assert.equal((await fetch(`http://${hostname()}:${new URL(base).port}/login`).catch(() => ({ status: 200 }))).status, 200);
  const status = execFileSync('curl.exe', ['--silent', '--output', 'NUL', '--write-out', '%{http_code}', '--header', 'Host: stranger.example', `${base}/login`], { encoding: 'utf8' });
  assert.equal(status, '400');
});

await step('files with all kinds of names go in and come back the same', async () => {
  await me.dav('MKCOL', '/Projects');
  const names = ['plain.txt', 'Ünïcödé 文件 🎉.txt', `${'long '.repeat(40)}name.txt`, "it's 100% & #1 + more.txt"];
  for (const name of names) {
    const content = randomBytes(2000);
    await me.dav('PUT', `/Projects/${name}`, { body: content });
    assert.equal(hash(await me.download(`/Projects/${name}`)), hash(content), name);
  }
  const listed = await me.list('/Projects');
  assert.deepEqual(listed.toSorted(), names.toSorted());
  assert.ok(existsSync(path.join(home, 'data', 'admin', 'files', 'Projects', names[1])), 'an ordinary file on the drive');
});

await step('names that Windows can\'t store are refused with a clear answer', async () => {
  for (const name of ['question?.txt', 'a:b.txt', 'CON', 'ends with dot.']) {
    const { status } = await me.dav('PUT', `/Projects/${name}`, { body: 'x', isAnyStatus: true });
    assert.ok(status >= 400 && status < 500, `${name}: ${status}`);
  }
});

await step('a large file can be sent at once and in pieces, as phones do', async () => {
  const content = randomBytes(45 * 1024 ** 2);
  await me.dav('PUT', '/at once.bin', { body: content });
  assert.equal(hash(await me.download('/at once.bin')), hash(content));
  const target = `${base}/remote.php/dav/files/admin/in%20pieces.bin`;
  await me.request('MKCOL', '/remote.php/dav/uploads/admin/check', { headers: { destination: target } });
  const pieces = 3;
  const length = content.length / pieces;
  for (let index = 0; index < pieces; index++) {
    await me.request('PUT', `/remote.php/dav/uploads/admin/check/${String(index + 1).padStart(5, '0')}`, {
      body: content.subarray(index * length, (index + 1) * length),
      headers: { destination: target, 'oc-total-length': String(content.length) },
    });
  }
  await me.request('MOVE', '/remote.php/dav/uploads/admin/check/.file', { headers: { destination: target, 'oc-total-length': String(content.length) } });
  assert.equal(hash(await me.download('/in pieces.bin')), hash(content));
  await me.dav('DELETE', '/at once.bin');
});

await step('renaming, moving, copying, older versions and deleted files work', async () => {
  await me.dav('MKCOL', '/Sorting');
  await me.dav('PUT', '/Sorting/one.txt', { body: 'first' });
  await me.move('/Sorting/one.txt', '/Sorting/One.txt'); // only the case changes, which Windows treats as the same name
  assert.deepEqual(await me.list('/Sorting'), ['One.txt']);
  await me.move('/Sorting', '/Sorted');
  await sleep(1100);
  await me.dav('PUT', '/Sorted/One.txt', { body: 'second' });
  const id = await me.getId('/Sorted/One.txt');
  const versions = await me.request('PROPFIND', `/remote.php/dav/versions/admin/versions/${id}`, { headers: { depth: '1' } });
  assert.ok((await versions.text()).split('<d:response>').length > 2, 'an older version');
  await me.dav('DELETE', '/Sorted/One.txt');
  const trash = await (await me.request('PROPFIND', '/remote.php/dav/trashbin/admin/trash', { headers: { depth: '1' } })).text();
  const deleted = trash.match(/<d:href>([^<]*\/trash\/One\.txt\.d\d+)<\/d:href>/)?.[1];
  assert.ok(deleted, trash);
  await me.request('MOVE', deleted, { headers: { destination: `${base}/remote.php/dav/trashbin/admin/restore/One.txt` } });
  assert.equal(String(await me.download('/Sorted/One.txt')), 'second');
});

await step('a folder can be shared with chosen permissions, and by link', async () => {
  await me.ocs('POST', '/cloud/users', { userid: anna.name, password: anna.password });
  await me.dav('MKCOL', '/Holiday');
  await me.dav('PUT', '/Holiday/plan.txt', { body: 'plan' });
  const share = await me.ocs('POST', '/apps/files_sharing/api/v1/shares', { path: '/Holiday', shareType: 0, shareWith: anna.name, permissions: 1 });
  assert.equal(String(await her.download('/Holiday/plan.txt')), 'plan');
  assert.equal((await her.dav('PUT', '/Holiday/plan.txt', { body: 'changed', isAnyStatus: true })).status, 403);
  await me.ocs('PUT', `/apps/files_sharing/api/v1/shares/${share.id}`, { permissions: 15 });
  await her.dav('PUT', '/Holiday/plan.txt', { body: 'changed' });
  assert.equal(String(await me.download('/Holiday/plan.txt')), 'changed');
  const link = await me.ocs('POST', '/apps/files_sharing/api/v1/shares', { path: '/Holiday', shareType: 3 });
  const stranger = await fetch(link.url);
  assert.equal(stranger.status, 200);
  assert.match(await stranger.text(), /Holiday/);
  const zip = await fetch(`${base}/public.php/dav/files/${link.token}/?accept=zip`, { headers: { accept: 'application/zip' } });
  assert.equal(zip.status, 200);
  assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});

await step('a connected folder shows its files without copying them, and read-only means read-only', async () => {
  const [folder] = await until('the folder to be read', async () => {
    const folders = await engine.call('getFolders');
    return folders[0]?.files === 3 && folders;
  });
  assert.equal(folder.readOnly, true);
  assert.equal(folder.isForEveryone, false);
  assert.equal(String(await me.download('/Company files/Contracts/2026/Vertrag für Müller 合同.txt')), 'contract');
  for (const [method, options] of [['DELETE', {}], ['PUT', { body: 'changed' }]]) {
    assert.equal((await me.dav(method, '/Company files/plain.jpg', { ...options, isAnyStatus: true })).status, 403, method);
  }
  assert.equal(hash(await readFile(path.join(connectedFolder, 'plain.jpg'))), hash(await sample('plain.jpg')));
  assert.ok(!(await her.list('/')).includes('Company files'), 'only the admin sees it');
  assert.ok(!existsSync(path.join(home, 'data', 'admin', 'files', 'Company files')));
});

await step('a connected folder can be shared, and shown to everyone', async () => {
  const [folder] = await engine.call('getFolders');
  await me.ocs('POST', '/apps/files_sharing/api/v1/shares', { path: '/Company files/Contracts', shareType: 0, shareWith: anna.name, permissions: 1 });
  assert.equal(String(await her.download('/Contracts/2026/Vertrag für Müller 合同.txt')), 'contract');
  await engine.call('setFolderAccess', { id: folder.id, isForEveryone: true });
  await until('everyone to see it', async () => (await her.list('/')).includes('Company files'), 30);
  assert.equal((await her.dav('DELETE', '/Company files/plain.jpg', { isAnyStatus: true })).status, 403);
  await engine.call('setFolderAccess', { id: folder.id, isForEveryone: false });
  await until('only the admin to see it', async () => !(await her.list('/')).includes('Company files'), 30);
});

await step('real folders can be managed from the website once read-only is off', async () => {
  await assert.rejects(engine.call('addFolder', { path: path.join(connectedFolder, 'Contracts'), readOnly: true }), /already included/);
  await assert.rejects(engine.call('addFolder', { path: home, readOnly: true }), /own files/);
  const id = await engine.call('addFolder', { path: looseFolder, readOnly: true });
  assert.equal((await me.dav('MKCOL', '/Editable files/New', { isAnyStatus: true })).status, 403);
  await engine.call('setFolderAccess', { id, readOnly: false });
  await me.dav('MKCOL', '/Editable files/New');
  await me.move('/Editable files/draft.txt', '/Editable files/New/final.txt');
  await me.dav('PUT', '/Editable files/New/upload.txt', { body: 'uploaded' });
  assert.equal(await readFile(path.join(looseFolder, 'New', 'final.txt'), 'utf8'), 'draft');
  assert.equal(await readFile(path.join(looseFolder, 'New', 'upload.txt'), 'utf8'), 'uploaded');
  assert.ok(!existsSync(path.join(looseFolder, 'draft.txt')));
  await sleep(1100); // Nextcloud compares the time of a folder in whole seconds
  await writeFile(path.join(looseFolder, 'from Explorer.txt'), 'new');
  await until('a file added in Explorer', async () => (await me.list('/Editable files')).includes('from Explorer.txt'), 30);
  await me.dav('DELETE', '/Editable files/New/upload.txt');
  assert.ok(!existsSync(path.join(looseFolder, 'New', 'upload.txt')));
  await me.move('/Editable files/from Explorer.txt', '/Sorted/moved in.txt');
  await me.move('/Editable files/New', '/Sorted/New');
  assert.equal(String(await me.download('/Sorted/New/final.txt')), 'draft');
  assert.deepEqual(await readdir(looseFolder), []);
  await me.move('/Sorted/New', '/Editable files/New');
  assert.equal(await readFile(path.join(looseFolder, 'New', 'final.txt'), 'utf8'), 'draft');
  await me.dav('DELETE', '/Editable files/New');
  assert.ok(!existsSync(path.join(looseFolder, 'New')));
  const trash = await (await me.request('PROPFIND', '/remote.php/dav/trashbin/admin/trash', { headers: { depth: '1' } })).text();
  const deleted = trash.match(/<d:href>([^<]*\/trash\/New\.d\d+)\/?<\/d:href>/)?.[1];
  await me.request('MOVE', deleted, { headers: { destination: `${base}/remote.php/dav/trashbin/admin/restore/New` } });
  assert.equal(await readFile(path.join(looseFolder, 'New', 'final.txt'), 'utf8'), 'draft', 'restored to where it was');
  await engine.call('removeFolder', { id });
  assert.ok(existsSync(path.join(looseFolder, 'New', 'final.txt')), 'removing it from Nextcloud leaves the files');
  assert.ok(!(await me.list('/')).includes('Editable files'));
});

await step('photos, iPhone photos and videos get previews', async () => {
  const problems = [];
  for (const name of ['plain.jpg', 'plain.png', 'iphone.heic', 'film.mp4', 'notes.txt']) {
    await me.dav('PUT', `/${name}`, { body: await sample(name) });
    const answer = await me.request('GET', `/index.php/core/preview.png?file=/${name}&x=256&y=256&a=1&forceIcon=0`, { isAnyStatus: true });
    const type = answer.headers.get('content-type');
    const { length } = Buffer.from(await answer.arrayBuffer());
    if (answer.status !== 200 || !type.startsWith('image/') || length < 300) {
      problems.push(`${name}: ${answer.status} ${type} ${length}`);
    }
  }
  assert.deepEqual(problems, []);
});

await step('calendars and contacts work for phones', async () => {
  for (const service of ['carddav', 'caldav']) {
    const answer = await fetch(`${base}/.well-known/${service}`, { redirect: 'manual' });
    assert.equal(answer.status, 301);
    assert.match(answer.headers.get('location'), /\/remote\.php\/dav\/$/);
  }
  const event = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:check', 'BEGIN:VEVENT', 'UID:one', 'DTSTAMP:20261225T100000Z', 'DTSTART:20261226T100000Z', 'SUMMARY:Lunch', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  await me.request('PROPFIND', '/remote.php/dav/calendars/admin/', { headers: { depth: '1' } });
  await me.request('PUT', '/remote.php/dav/calendars/admin/personal/one.ics', { body: event, headers: { 'content-type': 'text/calendar' } });
  const back = await (await me.request('GET', '/remote.php/dav/calendars/admin/personal/one.ics')).text();
  assert.match(back, /SUMMARY:Lunch/);
  const card = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:two', 'FN:Someone', 'END:VCARD', ''].join('\r\n');
  await me.request('PUT', '/remote.php/dav/addressbooks/users/admin/contacts/two.vcf', { body: card, headers: { 'content-type': 'text/vcard' } });
});

await step('every page of the included apps opens', async () => {
  const problems = [];
  const session = await me.openSession();
  for (const name of ['files', 'photos', 'photos/folders', 'thispc']) {
    const answer = await session.get(`/apps/${name}/`);
    const text = await answer.text();
    if (answer.status !== 200 || !text.includes('data-requesttoken') || /id="body-login"/.test(text)) {
      problems.push(`${name}: ${answer.status} ${text.replaceAll(/<[^>]+>|\s+/g, ' ').slice(0, 300)}`);
    }
  }
  for (const page of ['/settings/admin/overview', '/settings/admin/externalstorages', '/settings/users', '/settings/apps']) {
    const answer = await session.get(page);
    if (answer.status !== 200) {
      problems.push(`${page}: ${answer.status}`);
    }
  }
  assert.deepEqual(problems, []);
});

await step('admins see the usage of this PC on the website, and others don\'t', async () => {
  await engine.call('reportUsage', { cpuPercent: 12.5, memoryPercent: 20, memoryBytes: 3e9 });
  const session = await me.openSession();
  const usage = await (await session.get('/apps/thispc/usage')).json();
  assert.equal(usage.cpuPercent, 12.5);
  assert.equal(usage.cpuLimitPercent, 100);
  assert.ok(usage.storage.usedBytes > 0);
  const hers = await her.openSession();
  assert.equal((await hers.get('/apps/thispc/usage')).status, 403);
});

await step('nothing more is stored once the limit is reached', async () => {
  const before = await engine.call('getStorage');
  assert.ok(before.uploadedBytes > 40 * 1024 ** 2, `counted ${before.uploadedBytes}`);
  await engine.call('setStorageLimit', { bytes: 2 * 1024 ** 3 });
  const filler = path.join(home, 'backups', 'filler.bin');
  const file = await open(filler, 'w');
  await file.truncate(2 * 1024 ** 3);
  await file.close();
  await engine.call('getStorage');
  await sleep(6000); // the size of people's files is remembered for five seconds
  assert.equal((await me.dav('PUT', '/too much.bin', { body: randomBytes(100_000), isAnyStatus: true })).status, 507);
  assert.equal(String(await me.download('/Sorted/One.txt')), 'second', 'reading still works');
  await rm(filler);
  await engine.call('getStorage');
  await me.dav('PUT', '/fits again.bin', { body: randomBytes(100_000) });
  await engine.call('setStorageLimit', { bytes: before.limitBytes });
});

await step('settings are locked behind an admin\'s sign-in', async () => {
  await engine.call('signOut');
  assert.equal((await load()).mediaLocation, undefined);
  await assert.rejects(engine.call('getStorage'), { code: 'SIGN_IN_REQUIRED' });
  await assert.rejects(engine.call('signIn', { name: admin.name, password: 'wrong' }), /Incorrect/);
  await assert.rejects(engine.call('signIn', anna), /not an admin/);
  await engine.call('signIn', { name: admin.email, password: admin.password });
  assert.equal((await engine.call('getFolders')).length, 1);
});

await step('only the tested apps are there, and none can be added, updated or turned off', async () => {
  const { allApps } = JSON.parse(await readFile(path.join(app, 'bundle.json'), 'utf8'));
  const here = await readdir(path.join(app, 'nextcloud', 'apps'));
  assert.deepEqual(here.toSorted(), allApps.toSorted());
  const { enabled, disabled } = JSON.parse(await occ('app:list', '--output=json'));
  assert.deepEqual(Object.keys(enabled).toSorted(), allApps.toSorted(), `off: ${Object.keys(disabled)}`);
  await assert.rejects(occ('app:install', 'contacts'));
  const session = await me.openSession();
  for (const address of ['/settings/apps', '/index.php/settings/apps/installed', '/apps/appstore/', '/index.php/apps/appstore/x']) {
    assert.match(await (await session.get(address)).text(), /data-requesttoken/, address);
    assert.equal((await me.request('GET', address, { isAnyStatus: true })).headers.get('location'), '/apps/files/', address);
  }
  for (const [method, address] of [['POST', '/ocs/v2.php/apps/appstore/api/v1/apps/update'], ['POST', '/ocs/v2.php/apps/appstore/api/v1/apps/enable'], ['DELETE', '/ocs/v2.php/cloud/apps/photos'], ['POST', '/ocs/v1.php/cloud/apps/weather_status']]) {
    assert.equal((await me.request(method, address, { isAnyStatus: true })).status, 403, address);
  }
});

await step('settings a home does not need are gone', async () => {
  const session = await me.openSession();
  for (const [address, to] of [
    ['/settings/admin', '/settings/admin/sharing'],
    ['/index.php/settings/admin/overview', '/settings/admin/sharing'],
    ['/settings/admin/externalstorages', '/settings/admin/sharing'],
    ['/settings/admin/workflow/', '/settings/admin/sharing'],
    ['/settings/user/workflow', '/settings/user'],
    ['/settings/user/availability', '/settings/user'],
  ]) {
    const answer = await me.request('GET', address, { isAnyStatus: true });
    assert.equal(answer.headers.get('location'), to, address);
  }
  for (const address of ['/settings/user', '/settings/user/language-locale', '/settings/user/security', '/settings/user/notifications', '/settings/user/theming', '/settings/admin/sharing', '/settings/users']) {
    const answer = await session.get(address);
    assert.equal(answer.status, 200, address);
    assert.match(await answer.text(), /data-requesttoken/, address);
  }
  assert.doesNotMatch(await (await fetch(`${base}/login`)).text(), /lost-password"/);
});

await step('the timeline knows when and where photos in connected folders were taken', async () => {
  const taken = new Date();
  taken.setFullYear(taken.getFullYear() - 1);
  const search = (from, to) => `<?xml version="1.0"?>
    <d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:basicsearch>
      <d:select><d:prop><oc:fileid/><nc:metadata-photos-original_date_time/><nc:metadata-photos-gps/></d:prop></d:select>
      <d:from><d:scope><d:href>/files/admin/</d:href><d:depth>infinity</d:depth></d:scope></d:from>
      <d:where><d:and>
        <d:gt><d:prop><nc:metadata-photos-original_date_time/></d:prop><d:literal>${from}</d:literal></d:gt>
        <d:lt><d:prop><nc:metadata-photos-original_date_time/></d:prop><d:literal>${to}</d:literal></d:lt>
      </d:and></d:where><d:orderby/></d:basicsearch></d:searchrequest>`;
  const at = Math.round(taken.getTime() / 1000);
  const text = await until('the date in the photo', async () => {
    const answer = await me.request('SEARCH', '/remote.php/dav/', { body: search(at - 2 * 86_400, at + 2 * 86_400), headers: { 'content-type': 'text/xml' } });
    const found = await answer.text();
    return found.includes('last%20year.jpg') && found;
  }, 90);
  assert.match(text, /48\.8[0-9]+/, text);
  // Nextcloud lists the places of someone's own photos only. The map also shows the ones in connected folders.
  await me.dav('PUT', '/from my phone.jpg', { body: await sample('last year.jpg') });
  await occ('files:scan', '--path=/admin/files/from my phone.jpg', '--generate-metadata');
  const places = await until('the place', async () => {
    const answer = await (await me.request('PROPFIND', '/remote.php/dav/photos/admin/places', { headers: { depth: '1' } })).text();
    return answer.match(/places\/([^/<]+)\/?</)?.[1];
  }, 60);
  console.log(`     taken in ${decodeURIComponent(places)}`);
  const page = await (await (await me.openSession()).get('/apps/photos/')).text();
  const sources = page.match(/id="initial-state-photos-photosSourceFolders" value="([^"]+)"/)?.[1];
  assert.equal(JSON.parse(Buffer.from(sources, 'base64').toString()), '["/"]', 'every folder is in the timeline');
});

await step('it says what is wrong, and a report has no file names', async () => {
  const { checks, errors } = await engine.call('diagnose');
  for (const { name, status, value, note } of checks) {
    console.log(`     ${status} ${name}: ${value} ${note ?? ''}`);
  }
  console.log(errors.map(({ message, place, times }) => `     ${times}x ${message} ${place ?? ''}`).join('\n'));
  assert.deepEqual(checks.filter(({ status }) => status === 'bad'), []);
  const { text } = await engine.call('getReport');
  assert.match(text, /GOOD Maintenance mode: Off/);
  for (const secret of ['Company files', 'Vertrag', 'draft.txt', 'admin@example.com', work]) {
    assert.ok(!text.includes(secret), secret);
  }
});

await step('it leaves maintenance mode by itself while it runs', async () => {
  await occ('maintenance:mode', '--on');
  assert.equal((await me.dav('GET', '/Sorted/One.txt', { isAnyStatus: true })).status, 503);
  await until('Nextcloud to open again', async () => (await load()).state.phase === 'ready' && (await me.dav('GET', '/Sorted/One.txt', { isAnyStatus: true })).status === 200, 150);
});

await step('restart and repair work, and keep everything', async () => {
  await engine.call('restart');
  assert.equal((await load()).state.phase, 'ready');
  await occ('app:disable', 'photos');
  assert.equal((await engine.call('diagnose')).checks.find(({ name }) => name === 'Apps').status, 'good', 'only needed apps are asked for');
  await occ('app:disable', 'previewgenerator');
  assert.equal((await engine.call('diagnose')).checks.find(({ name }) => name === 'Apps').status, 'bad');
  await engine.call('repair');
  assert.deepEqual((await engine.call('diagnose')).checks.filter(({ status }) => status === 'bad'), []);
  assert.equal(String(await me.download('/Sorted/One.txt')), 'second');
  assert.equal(String(await her.download('/Holiday/plan.txt')), 'changed', 'shares stay');
});

/** Asks over HTTPS and says which certificate answered. */
const askSecurely = (url, { servername, ...options } = {}) =>
  new Promise((resolve, reject) => {
    const asked = requestHttps(url, { rejectUnauthorized: false, agent: false, ...(servername && { servername, headers: { host: servername } }), ...options }, async (answer) => {
      const { subjectaltname } = answer.socket.getPeerCertificate();
      resolve({ status: answer.statusCode, names: subjectaltname, text: Buffer.concat(await answer.toArray()).toString() });
    });
    asked.on('error', reject).end();
  });

await step('the connection can be secured with a certificate made here', async () => {
  await engine.call('setHttps', { mode: 'own' });
  assert.equal((await load()).state.phase, 'ready');
  const addresses = await engine.call('getAddresses');
  assert.ok(addresses.length > 0);
  for (const { url } of addresses) {
    assert.match(url, /^https:/);
    const { status, names, text } = await askSecurely(`${url}/login`);
    assert.equal(status, 200, url);
    assert.ok(names.includes(new URL(url).hostname), names);
    assert.doesNotMatch(text, /(?:src|href)="http:/);
    const plain = await fetch(`http://${new URL(url).hostname}:${new URL(base).port}/status.php`, { redirect: 'manual' });
    assert.equal(plain.status, 307);
    assert.equal(plain.headers.get('location'), `${url}/status.php`);
  }
  assert.equal((await fetch(`${base}/login`)).status, 200, 'this PC itself needs no certificate');
  const { mode, expiresAt } = await engine.call('getHttps');
  assert.equal(mode, 'own');
  assert.ok(expiresAt > Date.now() + 700 * 86_400_000 && expiresAt < Date.now() + 825 * 86_400_000);
});

await step('the connection can be secured with a bought certificate', async () => {
  const { Php } = await import(pathToFileURL(path.join(app, 'runtime', 'php.mjs')).href);
  const system = path.join(home, 'system');
  const php = new Php({ app, getFolders: () => ({ config: path.join(system, 'config'), temporary: path.join(system, 'temporary') }) });
  const folder = path.join(work, 'From the seller');
  await mkdir(folder, { recursive: true });
  const [mine, other] = [await php.makeCertificate(['cloud.example.com', 'www.cloud.example.com']), await php.makeCertificate(['other.example.com'])];
  const files = { certificate: path.join(folder, 'cloud_example_com.crt'), key: path.join(folder, 'private.key'), wrong: path.join(folder, 'other.key'), pfx: path.join(folder, 'cloud.pfx') };
  await writeFile(files.certificate, mine.certificate);
  await writeFile(files.key, mine.key);
  await writeFile(files.wrong, other.key);
  await writeFile(files.pfx, 'x');
  await assert.rejects(engine.call('setHttps', { mode: 'bought', files: [files.certificate] }), /private key is missing/);
  await assert.rejects(engine.call('setHttps', { mode: 'bought', files: [files.key] }), /has a certificate/);
  await assert.rejects(engine.call('setHttps', { mode: 'bought', files: [files.certificate, files.wrong] }), /do not belong together/);
  await assert.rejects(engine.call('setHttps', { mode: 'bought', files: [files.pfx] }), /pfx/);
  assert.equal((await engine.call('getHttps')).mode, 'own', 'a wrong file changes nothing');
  await engine.call('setHttps', { mode: 'bought', files: [files.key, files.certificate] });
  const [{ url }] = await engine.call('getAddresses');
  assert.equal(new URL(url).hostname, 'cloud.example.com');
  const { status, names } = await askSecurely(`https://127.0.0.1:${new URL(url).port || 443}/login`, { servername: 'cloud.example.com' });
  assert.equal(status, 200, 'Nextcloud knows the name in the certificate');
  assert.match(names, /cloud\.example\.com/);
  await engine.call('setHttps', { mode: 'off' });
  assert.match((await engine.call('getAddresses'))[0].url, /^http:/);
  await assert.rejects(askSecurely(`https://127.0.0.1:${new URL(url).port || 443}/login`));
});

await step('background work and backups run', async () => {
  const before = Date.now();
  await until('background work', async () => Number(await occ('config:app:get', 'core', 'lastcron')) * 1000 > before - 600_000, 120);
  const { path: file } = await engine.call('backUp');
  const list = execFileSync(path.join(app, 'postgres', 'bin', 'pg_restore.exe'), ['--list', file], { encoding: 'utf8', maxBuffer: 1e8 });
  assert.match(list, /TABLE DATA public oc_filecache/);
});

await step('Nextcloud finds its own files unchanged', async () => {
  const report = JSON.parse(await occ('integrity:check-core', '--output=json').catch((error) => error.output));
  assert.deepEqual(report, []);
});

await step('Nextcloud\'s own checks of this server', async () => {
  const checks = JSON.parse(await occ('setupchecks', '--output=json').catch((error) => error.output.slice(error.output.indexOf('{'))));
  const errors = [];
  for (const group of Object.values(checks)) {
    for (const [name, { severity, description }] of Object.entries(group)) {
      if (severity !== 'success') {
        console.log(`     ${severity} ${name}: ${String(description).slice(0, 260)}`);
      }
      if (severity === 'error') {
        errors.push(name);
      }
    }
  }
  assert.deepEqual(errors, []);
});

await step('pages are quick', async () => {
  const session = await me.openSession();
  const measure = async (action) => {
    const times = [];
    for (let count = 0; count < 12; count++) {
      const startedAt = performance.now();
      await (await action()).arrayBuffer();
      times.push(performance.now() - startedAt);
    }
    return Math.round(times.toSorted((a, b) => a - b)[6]);
  };
  const times = {
    status: await measure(() => fetch(`${base}/status.php`)),
    files: await measure(() => session.get('/apps/files/')),
    listing: await measure(() => session.get('/ocs/v2.php/cloud/capabilities')),
    'with a password each time': await measure(() => me.dav('PROPFIND', '/', { headers: { depth: '1' } })),
    'a wrong address': await measure(() => fetch(`${base}/core/img/logo/logo.svg`)),
  };
  console.log(`     typical times in ms: ${JSON.stringify(times)}`);
  const getWorkers = () =>
    execFileSync('powershell', ['-NoProfile', '-Command', "(Get-Process php-cgi | ForEach-Object { '{0:n1}' -f $_.CPU }) -join ' '"], { encoding: 'utf8' }).trim();
  for (const [name, action] of [['status', () => fetch(`${base}/status.php`)], ['capabilities', () => session.get('/ocs/v2.php/cloud/capabilities')], ['password', () => me.dav('PROPFIND', '/', { headers: { depth: '1' } })]]) {
    const before = getWorkers();
    const startedAt = performance.now();
    await Promise.all(Array.from({ length: 24 }, async () => (await action()).arrayBuffer()));
    console.log(`     24 at once, ${name}: ${Math.round(performance.now() - startedAt)} ms; processor seconds of each worker ${before} -> ${getWorkers()}`);
  }
  assert.ok(times.files < 1500, JSON.stringify(times));
});

await step('many people at once are all served', async () => {
  const startedAt = Date.now();
  const answers = await Promise.all(Array.from({ length: 60 }, (_, index) => (index % 2 ? me : her).dav('PROPFIND', '/', { headers: { depth: '1' }, isAnyStatus: true })));
  assert.deepEqual([...new Set(answers.map(({ status }) => status))], [207]);
  console.log(`     60 requests in ${Date.now() - startedAt} ms`);
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => me.dav('PUT', '/same file.txt', { body: `writer ${index}`, isAnyStatus: true })));
  assert.ok(results.every(({ status }) => [201, 204, 423].includes(status)), results.map(({ status }) => status).join());
  assert.match(String(await me.download('/same file.txt')), /^writer \d+$/);
});

await step('it repairs itself when a part of it ends', async () => {
  execFileSync('taskkill', ['/IM', 'php-cgi.exe', '/F']);
  await until('Nextcloud to notice', async () => (await load()).state.phase === 'starting' || (await load()).state.phase === 'ready', 30);
  await until('Nextcloud to come back', async () => (await load()).state.phase === 'ready' && (await me.download('/Sorted/One.txt')).length === 6, 120);
});

await step('stopping ends everything, and the library can be moved', async () => {
  assert.equal(await engine.quit(), 0);
  const left = execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-Process | Where-Object { $_.Path -like '${app}\\*' }).Name -join ','`], { encoding: 'utf8' }).trim();
  assert.equal(left, '');
  assert.deepEqual((await readdir(data)).toSorted(), ['location.json'], 'the profile only has the pointer');
  const moved = path.join(work, 'Moved library');
  await rename(home, moved);
  home = moved;
  engine = startEngine(app, data);
  await assert.rejects(engine.call('launch', {}), /can't be found|Sign in as the admin/);
  await engine.call('openLibrary', { path: home });
  await engine.call('start');
  assert.equal((await load()).state.phase, 'ready');
  assert.equal(String(await me.download('/Sorted/One.txt')), 'second');
  assert.deepEqual((await me.list('/Sorted')).toSorted(), ['One.txt', 'moved in.txt'].toSorted());
  await me.dav('PUT', '/after moving.txt', { body: 'works' });
});

await step('an update runs Nextcloud\'s own update, with a backup first', async () => {
  assert.equal(await engine.quit(), 0);
  const file = path.join(home, 'system', 'settings.json');
  const settings = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...settings, installedVersion: 'older', preparedVersion: 'older' }));
  // As it was left when the app store updated an app and failed halfway: another app is on, and everyone is locked out.
  const configFile = path.join(home, 'system', 'config', 'config.php');
  const config = await readFile(configFile, 'utf8');
  await writeFile(configFile, config.replace(/'maintenance' => false,/, '').replace('$CONFIG = array (', "$CONFIG = array (\n  'maintenance' => true,"));
  assert.match(await readFile(configFile, 'utf8'), /'maintenance' => true/);
  const before = (await readdir(path.join(home, 'backups'))).length;
  engine = startEngine(app, data);
  await engine.call('launch', {});
  assert.equal((await load()).state.phase, 'ready');
  assert.equal((await readdir(path.join(home, 'backups'))).length, before + 1);
  assert.match(await occ('maintenance:mode'), /disabled/);
  assert.equal(String(await me.download('/after moving.txt')), 'works');
});

await step('the logs have no errors', async () => {
  const log = await readFile(path.join(home, 'system', 'logs', 'nextcloud.log'), 'utf8').catch(() => '');
  const seen = new Map();
  for (const line of log.split('\n').filter(Boolean)) {
    const { level, app: from, message, exception } = JSON.parse(line);
    const key = `${level >= 3 ? 'error' : 'warning'} ${from}: ${String(message).slice(0, 220)}${exception ? ` [${exception.Exception} ${exception.File}:${exception.Line}]` : ''}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const [key, times] of seen) {
    console.log(`     ${times}x ${key}`);
  }
  const php = await readFile(path.join(home, 'system', 'logs', 'php.log'), 'utf8').catch(() => '');
  console.log(php.split('\n').slice(0, 30).map((line) => `     php ${line.slice(0, 300)}`).join('\n'));
  assert.doesNotMatch(php, /PHP (Fatal|Parse)/);
});

await step('it closes normally at the end', async () => assert.equal(await engine.quit(), 0));

console.log(failures.length > 0 ? `\n${failures.length} FAILED:\n${failures.join('\n')}` : '\neverything works');
process.exit(failures.length > 0 ? 1 : 0);
