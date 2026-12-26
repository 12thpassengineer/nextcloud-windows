// Uses the real NextcloudServer.exe: its window, the Windows folder picker, the limits, the tray, the startup entry, and what
// is left after it is closed or killed.
// Usage: node window.mjs <app folder> <work folder> <folder with sample photos> <folder with playwright-core> [--setup-only]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { until } from './engine-client.mjs';

const isSetupOnly = process.argv.at(-1) === '--setup-only';
const [app, work, samples, tools] = process.argv.slice(2, 6).map((folder) => path.resolve(folder));
const { chromium } = createRequire(path.join(tools, 'package.json'))('playwright-core');
const program = path.join(app, 'NextcloudServer.exe');
const files = path.join(work, 'Family files');
const mediaLocation = path.join(work, 'My Nextcloud');
const screens = path.join(work, 'screens');
const base = 'http://127.0.0.1:8181';
const password = 'Correct-Horse-42-Battery';
const takePicture = (shown, name) => shown.screenshot({ path: path.join(screens, `${name}.png`) });
const ok = (what) => console.log(`ok   ${what}`);
let page;

const powershell = (script) =>
  execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();

const open = (...options) =>
  spawn(program, options, {
    stdio: 'ignore',
    env: {
      ...process.env,
      NEXTCLOUD_APP_DATA: path.join(work, 'Window data'),
      NEXTCLOUD_WEBVIEW2_ARGUMENTS: '--remote-debugging-port=9333',
      NEXTCLOUD_TRACE: '1',
    },
  });

const connect = () =>
  until('the window', async () => {
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
    const page = browser.contexts()[0].pages()[0];
    if (!page) {
      await browser.close();
      return false;
    }
    page.setDefaultTimeout(30_000);
    page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
    return page;
  }, 60);

/** Fills in the real Windows folder dialog and presses its "Select Folder" button. */
const chooseFolder = (title, folder) =>
  until(
    `the dialog "${title}"`,
    () =>
      powershell(`$ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        Add-Type -Namespace Windows -Name Messages -MemberDefinition '
          [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr first, string text);
          [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int message, IntPtr first, IntPtr second);'
        $element = [System.Windows.Automation.AutomationElement]
        function Find($parent, $scope, $property, $value) {
          $parent.FindFirst($scope, (New-Object System.Windows.Automation.PropertyCondition($property, $value)))
        }
        $dialog = Find $element::RootElement 'Descendants' $element::NameProperty '${title}'
        if ($dialog) {
          $field = (Find $dialog 'Descendants' $element::AutomationIdProperty '1152').Current.NativeWindowHandle
          $button = (Find $dialog 'Descendants' $element::NameProperty 'Select Folder').Current.NativeWindowHandle
          [void][Windows.Messages]::SendMessage($field, 0x000C, [IntPtr]::Zero, '${folder.replaceAll("'", "''")}')
          [void][Windows.Messages]::PostMessage($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
          'chosen'
        }`) === 'chosen',
    30,
  );
const heading = (page, name, timeout = 30_000) =>
  page.getByRole('heading', { level: 1, name }).waitFor({ timeout });

const getPrograms = () =>
  JSON.parse(
    powershell(`ConvertTo-Json -Compress @(Get-Process | Where-Object { $_.Path -like '${app}\\*' -and $_.Path -ne '${program}' } |
      ForEach-Object { @{ name = $_.Name; affinity = [long]$_.ProcessorAffinity; priority = "$($_.PriorityClass)" } })`) || '[]',
  );
const isComplete = (programs) => ['node', 'postgres', 'valkey-server', 'php-cgi', 'caddy'].every((name) => programs.some((program) => program.name === name));
const getLimits = async () => {
  const folders = [path.join(work, 'Window data'), path.join(mediaLocation, 'system')];
  const logs = await Promise.all(folders.map((folder) => readFile(path.join(folder, 'logs', 'window.log'), 'utf8').catch(() => '')));
  return logs.join('').match(/limits: .*/g)?.at(-1).trim();
};
const ping = () =>
  fetch(`${base}/status.php`).then(
    (response) => response.ok,
    () => false,
  );
const startupEntry = () =>
  powershell("(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).'Nextcloud Server'");
const closeWindow = () => powershell("(Get-Process NextcloudServer).CloseMainWindow()");
const hasWindow = () => powershell("@(Get-Process NextcloudServer | Where-Object MainWindowHandle -ne 0).Count") !== '0';
const everythingClosed = () =>
  until('everything to close', () => powershell(`@(Get-Process | Where-Object { $_.Path -like '${app}\\*' }).Count`) === '0', 60);

const checkLayout = async (page, name) => {
  await takePicture(page, `window ${name}`);
  const problems = await page.evaluate(() => {
    const limit = window.innerWidth;
    return [...document.querySelectorAll('main *, footer *')]
      .filter((element) => element.getClientRects().length > 0 && element.getBoundingClientRect().right > limit + 0.5)
      .map((element) => `${element.tagName} ${element.className}`);
  });
  assert.deepEqual(problems, [], `${name}: parts reach outside the window`);
};

/** Says what the page shows and what it loads, for when a check fails. */
const explain = async (shown) => {
  const notes = [];
  shown.on('console', (message) => notes.push(`console ${message.type()}: ${message.text()}`));
  shown.on('pageerror', (error) => notes.push(`page error: ${error.message}`));
  shown.on('requestfailed', (request) => notes.push(`failed ${request.failure()?.errorText} ${request.url()}`));
  shown.on('response', (response) => notes.push(`${response.status()} ${response.headers()['content-type']} ${response.url()}`));
  const describe = () =>
    shown.evaluate(() => ({ text: document.body.innerText.slice(0, 800), host: typeof window.chrome?.webview?.postMessage }));
  console.log('page:', await describe());
  await shown.reload();
  await sleep(4000);
  console.log('after loading it again:', await describe());
  console.log(notes.join('\n'));
};
process.on('uncaughtException', async (error) => {
  console.error(error);
  await takePicture(page, 'window failed').catch(() => {});
  await explain(page).catch((other) => console.error(other.message));
  process.exit(1);
});

await mkdir(screens, { recursive: true });
await mkdir(files, { recursive: true });
await mkdir(mediaLocation, { recursive: true });
await copyFile(path.join(samples, 'last year.jpg'), path.join(files, 'last year.jpg'));

// setup
open();
page = await connect();
await page.getByRole('button', { name: 'Check again' }).waitFor({ timeout: 45_000 });
console.log((await page.locator('.requirements').innerText()).replaceAll(/^/gm, '     '));
await checkLayout(page, 'This PC');
await page.getByRole('button', { name: 'Continue' }).click();

await page.getByRole('button', { name: 'Add a folder' }).click();
await chooseFolder('Choose a folder to connect', files);
await page.getByText('1 file, less than 1 MB').waitFor();
assert.ok(await page.getByRole('checkbox', { name: 'Read-only' }).isChecked(), 'read-only unless the user changes it');
ok('a folder chosen in the Windows dialog is counted, and is read-only');
await checkLayout(page, 'Your folders');
await page.getByRole('button', { name: 'Continue' }).click();

// These follow the window: closing and opening it again makes a new page.
const getLimit = () => page.getByRole('slider', { name: 'Limit for everything Nextcloud stores' });
await getLimit().waitFor();
assert.match(await getLimit().getAttribute('aria-valuetext'), /, (79|80|81)% of the free space$/);
await page.getByRole('button', { name: 'Change' }).click();
await chooseFolder('Choose where Nextcloud keeps everything', mediaLocation);
await page.getByText(mediaLocation, { exact: true }).waitFor();
await getLimit().fill('3');
assert.match(await getLimit().getAttribute('aria-valuetext'), /^3 GB, /);
await checkLayout(page, 'Storage step');
await page.getByRole('button', { name: 'Continue' }).click();

assert.equal(await page.getByRole('checkbox', { name: 'Encrypt with a vault' }).isChecked(), false, 'off unless chosen');
await page.getByRole('checkbox', { name: 'Encrypt with a vault' }).check();
await page.getByRole('button', { name: 'Continue' }).click();
await page.getByText('The vault password needs at least 8 characters.').waitFor();
await checkLayout(page, 'Encryption');
await page.getByRole('checkbox', { name: 'Encrypt with a vault' }).uncheck();
await page.getByRole('button', { name: 'Continue' }).click();

await page.getByRole('slider', { name: 'Processor' }).fill('40');
await page.getByRole('slider', { name: 'Memory' }).fill('45');
await checkLayout(page, 'Performance step');
await page.getByRole('button', { name: 'Continue' }).click();

const getKeepRunning = () => page.getByRole('checkbox', { name: 'Keep running when I close the window' });
const getStartWithWindows = () => page.getByRole('checkbox', { name: 'Start Nextcloud when I sign in to Windows' });
assert.deepEqual([await getKeepRunning().isChecked(), await getStartWithWindows().isChecked()], [false, false], 'off unless chosen');
await page.getByText('it can use the processor and memory').waitFor();
await getKeepRunning().check();
await getStartWithWindows().check();
ok('every step of the setup works');
if (isSetupOnly) {
  closeWindow();
  await everythingClosed();
  ok('closing the window during setup closes everything');
  process.exit(0);
}
await page.getByRole('button', { name: 'Start Nextcloud' }).click();
await heading(page, 'Create the admin account');
await checkLayout(page, 'Your account');
await page.getByLabel('Name to sign in with').fill('admin');
await page.getByLabel('Email, optional').fill('admin@example.com');
await page.getByLabel('Password, at least 10 characters').fill(password);
await page.getByLabel('Password again').fill(password);
await page.getByRole('button', { name: 'Create account' }).click();
await until('Nextcloud to install itself', async () => {
  const problem = (await page.locator('.report').allInnerTexts()).join(' ').trim();
  if (problem) {
    console.error(`the window says: ${problem}`);
    process.exit(1);
  }
  return page.getByRole('heading', { level: 1, name: 'Nextcloud is running' }).isVisible();
}, 600);
await page.getByRole('heading', { name: 'Connect a phone or computer' }).waitFor();
await page.getByRole('heading', { name: 'Resource usage' }).waitFor();
assert.match(await page.locator('.usage').innerText(), /Processor\s+\d+%[\s\S]*Memory\s+\d+%, [\d.]+ (GB|MB)/);
await checkLayout(page, 'Home');
ok('setup finishes with Nextcloud running');

// limits
const programs = getPrograms();
console.log(`     ${[...new Set(programs.map(({ name }) => name))].join(', ')}`);
assert.ok(isComplete(programs));
for (const { name, priority } of programs) {
  assert.equal(priority, 'BelowNormal', name);
}
assert.match(await getLimits(), /processor 40%, memory \d+ MB/);
ok('Windows is given the chosen limits, and every part of Nextcloud runs at a lower priority');

// the folder from setup
await page.getByRole('button', { name: 'Connected folders' }).click();
await page.getByText('1 file, less than 1 MB').first().waitFor({ timeout: 90_000 });
await page.getByRole('button', { name: 'Remove from Nextcloud' }).waitFor();
await checkLayout(page, 'Connected folders');
ok('the folder from setup is in Nextcloud');

// the website, in a real browser
const checkWebsite = async () => {
  const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((file) => existsSync(file));
  const browser = await chromium.launch({ executablePath: edge });
  const website = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  website.setDefaultTimeout(60_000);
  const problems = [];
  website.on('response', (response) => {
    if (response.url().startsWith(base) && response.status() >= 400) {
      problems.push(`${response.status()} ${response.url()}`);
    }
  });
  website.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  try {
    await website.goto(`${base}/login`);
    await website.locator('#user').fill('admin');
    await website.locator('#password').fill(password);
    await takePicture(website, 'website sign in');
    await website.locator('button[type=submit]').first().click();
    await website.waitForURL(/\/apps\//);
    await website.goto(`${base}/apps/files/`);
    await website.getByText('Family files').first().waitFor();
    await sleep(2000);
    assert.equal(await website.locator('[role=dialog]:visible').count(), 0, 'nothing covers the page after the first sign-in');
    for (const name of ['Personal files', 'External storage', 'Folder tree']) {
      assert.equal(await website.getByRole('link', { name, exact: true }).count(), 0, name);
    }
    assert.ok((await website.getByRole('link', { name: 'All files', exact: true }).count()) > 0);
    await takePicture(website, 'website files');
    const waitForPhoto = () => website.locator('main img[src*="preview"]:visible, .app-content img[src*="preview"]:visible').first().waitFor();
    await website.goto(`${base}/apps/photos/`);
    await waitForPhoto();
    await takePicture(website, 'website timeline');
    for (const name of ['On this day', 'Folders', 'Map']) {
      await website.getByRole('navigation').getByRole('link', { name, exact: true }).click();
      if (name === 'On this day') {
        await waitForPhoto();
      }
      await sleep(6000);
      await takePicture(website, `website ${name}`);
    }
    for (const [name, address] of [['this pc', '/apps/thispc/'], ['people', '/settings/users'], ['settings', '/settings/user'], ['sharing settings', '/settings/admin/sharing']]) {
      await website.goto(`${base}${address}`);
      await sleep(5000);
      await takePicture(website, `website ${name}`);
    }
    await website.goto(`${base}/settings/user`);
    await website.locator('a[href*="/settings/user/security"]').first().waitFor();
    const menu = await website.locator('a[href*="/settings/user"]:visible, a[href*="/settings/admin"]:visible').evaluateAll((links) => [...new Set(links.map((link) => new URL(link.href).pathname.replace('/index.php', '')))]);
    console.log(`     settings: ${menu.join(' ')}`);
    assert.deepEqual(
      menu.filter((address) => !/^\/settings\/(user(\/(profile-contact|language-locale|security|notifications|theming))?|admin(\/sharing)?)$/.test(address)),
      [],
    );
    await website.goto(`${base}/apps/thispc/`);
    await website.getByRole('heading', { name: 'Resource usage' }).waitFor();
    await website.getByText('Used of the limit').waitFor();
  } catch (error) {
    await takePicture(website, 'website failed').catch(() => {});
    throw new Error(`The website: ${error.message}\n${problems.join('\n')}`, { cause: error });
  } finally {
    await browser.close();
  }
  console.log(problems.map((problem) => `     ${problem}`).join('\n'));
};
await checkWebsite();
ok('the website works in a browser');

// phones
const callHost = (method, params = {}) =>
  page.evaluate(
    ([name, values]) =>
      new Promise((resolve) => {
        const id = `check-${name}`;
        const listen = ({ data }) => {
          if (data.id === id) {
            window.chrome.webview.removeEventListener('message', listen);
            resolve(data);
          }
        };
        window.chrome.webview.addEventListener('message', listen);
        window.chrome.webview.postMessage({ id, method: name, params: values });
      }),
    [method, params],
  );
assert.equal((await callHost('allowPhones')).result, true);
assert.equal((await callHost('getPhoneAccess')).result.isAllowed, true);
assert.equal(powershell("(Get-NetFirewallRule -DisplayName 'Nextcloud Server' | Get-NetFirewallApplicationFilter).Program"), path.join(app, 'caddy', 'caddy.exe'));
powershell("Remove-NetFirewallRule -DisplayName 'Nextcloud Server'");
ok('phones can be allowed through Windows Firewall');

// tray and startup
assert.equal(startupEntry(), `"${program}" --background`);
closeWindow();
await until('the window to close', () => !hasWindow());
assert.ok(await ping(), 'Nextcloud keeps running without its window');
open();
page = await connect();
await heading(page, 'Nextcloud is running');
assert.equal(powershell('@(Get-Process NextcloudServer).Count'), '1', 'opening it twice shows the same one');
ok('it keeps running in the tray, and opening it again brings the window back');

// locked after the window was closed
for (const name of ['Connected folders', 'Storage', 'Performance', 'Background', 'Fix problems', 'Security']) {
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
  await page.getByText('Settings are locked').waitFor();
}
assert.ok(!(await page.locator('body').innerText()).includes(work), 'no folder is shown');
for (const [method, params] of [['setBackground', { keepInTray: false }], ['pickFolder', {}], ['openFolder', { path: work }]]) {
  assert.equal((await callHost(method, params)).code, 'SIGN_IN_REQUIRED', method);
}
await checkLayout(page, 'Locked');
await page.getByLabel('Name').fill('admin');
await page.getByLabel('Password').fill(password);
await page.getByRole('button', { name: 'Sign in' }).click();
await page.getByRole('checkbox', { name: 'Lock settings' }).waitFor();
await checkLayout(page, 'Security');
ok('settings are locked again once the window has been closed');

// problems
await page.getByRole('button', { name: 'Fix problems' }).click();
await page.getByText('Only the tested ones are on').waitFor({ timeout: 60_000 });
await checkLayout(page, 'Fix problems');
await page.getByRole('main').getByRole('button', { name: 'Restart Nextcloud' }).click();
await until('the restart', async () => (await page.getByRole('main').getByRole('button', { name: 'Restart Nextcloud' }).isEnabled()) && (await ping()), 120);
await page.getByRole('button', { name: 'Home' }).click();
await page.getByRole('button', { name: 'Restart', exact: true }).click();
await heading(page, 'Nextcloud is running', 120_000);
await until('Nextcloud after the restart', ping);
ok('problems can be looked at, and Nextcloud restarts from the window');

// changing the limits later
await page.getByRole('button', { name: 'Performance' }).click();
await page.getByRole('slider', { name: 'Processor' }).fill('60');
await page.getByRole('button', { name: 'Save and restart Nextcloud' }).click();
await until('the restart', async () => {
  return /processor 60%/.test(await getLimits()) && isComplete(getPrograms()) && (await ping());
});
ok('new limits apply after a restart');

await page.getByRole('button', { name: 'Storage' }).click();
await getLimit().waitFor();
await getLimit().fill('4');
await page.getByRole('button', { name: 'Save limit' }).click();
await until('the new limit', async () => (await getLimit().getAttribute('aria-valuetext'))?.startsWith('4 GB') && (await page.getByRole('button', { name: 'Save limit' }).isDisabled()));
await checkLayout(page, 'Storage');
ok('the storage limit can be changed while Nextcloud runs');

await page.getByRole('button', { name: 'Background' }).click();
await getStartWithWindows().uncheck();
await until('the startup entry to go', () => startupEntry() === '');
await getKeepRunning().uncheck();
await sleep(500);
ok('starting with Windows can be turned off again');

// closing
closeWindow();
await page.getByRole('dialog').getByRole('button', { name: 'Close Nextcloud' }).click();
await everythingClosed();
assert.equal(await ping(), false);
ok('closing the window stops everything');

// killed, as by Task Manager
open();
page = await connect();
await heading(page, 'Nextcloud is running', 180_000);
powershell('Stop-Process -Name NextcloudServer -Force');
await everythingClosed();
ok('killing it leaves nothing running');

open();
page = await connect();
await heading(page, 'Nextcloud is running', 180_000);
closeWindow();
await page.getByRole('dialog').getByRole('button', { name: 'Close Nextcloud' }).click();
await everythingClosed();
ok('it starts normally after being killed');
assert.deepEqual((await readdir(path.join(work, 'Window data'))).toSorted(), ['location.json', 'window.json']);
assert.ok((await readdir(path.join(mediaLocation, 'system'))).includes('window'), 'the cache of the window is in the folder too');
ok('the profile only has the pointer and the choice about the tray');
process.exit(0);
