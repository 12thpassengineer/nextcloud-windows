// Runs the engine and plays the part of NextcloudServer.exe for the checks, and talks to Nextcloud like its apps do.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

export const startEngine = (app, data, { account = 'someone' } = {}) => {
  const child = spawn(path.join(app, 'node', 'node.exe'), [path.join(app, 'runtime', 'engine.mjs'), '--data', data], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  const events = [];
  const limits = [];
  let lastId = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.event) {
      events.push(message);
      if (message.event === 'state') {
        console.log(`     ${message.data.phase} ${message.data.detail}`);
      }
    } else if (message.method === 'protect') {
      send({ id: message.id, result: `${account}:${message.params.text}` });
    } else if (message.method === 'unprotect') {
      const isSame = message.params.text.startsWith(`${account}:`);
      send({ id: message.id, ...(isSame ? { result: message.params.text.slice(account.length + 1) } : { error: 'Another account.' }) });
    } else if (message.method) {
      assert.equal(message.method, 'applyLimits');
      limits.push(message.params);
      send({ id: message.id, result: null });
    } else {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
    }
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  void exited.then(() => {
    for (const settle of waiting.values()) {
      settle({ error: 'The engine has ended.' });
    }
  });

  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      waiting.set(id, ({ result, error, code }) => (error === undefined ? resolve(result) : reject(Object.assign(new Error(error), { code }))));
      send({ id, method, params });
    });

  return {
    call,
    events,
    limits,
    quit: async () => {
      send({ id: ++lastId, method: 'quit' });
      return exited;
    },
  };
};

export const until = async (what, check, seconds = 180) => {
  const deadline = Date.now() + seconds * 1000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(400);
  }
  throw new Error(`timed out waiting for ${what}`, { cause: lastError });
};

const encodePath = (value) => value.split('/').map((part) => encodeURIComponent(part)).join('/');

/** One person with an account, using Nextcloud through the ways its phone and computer apps do. */
export const createClient = (base, { name, password }) => {
  const authorization = `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}`;
  const home = `/remote.php/dav/files/${name}`;

  const request = async (method, address, { body, headers, isAnyStatus = false } = {}) => {
    const response = await fetch(new URL(address, base), { method, body, headers: { authorization, 'ocs-apirequest': 'true', ...headers }, redirect: 'manual' });
    if (!isAnyStatus && !response.ok) {
      throw new Error(`${method} ${address}: ${response.status} ${(await response.text()).slice(0, 600)}`);
    }
    return response;
  };
  const dav = (method, file, options) => request(method, `${home}${encodePath(file)}`, options);

  return {
    request,
    dav,
    download: async (file) => Buffer.from(await (await dav('GET', file)).arrayBuffer()),
    move: (from, to) => dav('MOVE', from, { headers: { destination: `${base}${home}${encodePath(to)}` } }),
    list: async (folder) => {
      const text = await (await dav('PROPFIND', folder === '/' ? '/' : folder, { headers: { depth: '1' } })).text();
      return [...text.matchAll(/<d:href>([^<]+)<\/d:href>/g)]
        .slice(1)
        .map(([, href]) => decodeURIComponent(href.replaceAll('&amp;', '&').replace(/\/$/, '').split('/').at(-1)));
    },
    getId: async (file) => {
      const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>';
      const text = await (await dav('PROPFIND', file, { body, headers: { depth: '0' } })).text();
      return text.match(/<oc:fileid>(\d+)</)[1];
    },
    ocs: async (method, route, body) => {
      const response = await request(method, `/ocs/v2.php${route}`, {
        body: body && JSON.stringify(body),
        headers: { accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
      });
      return (await response.json()).ocs.data;
    },
    /** Signs in with the form on the website, as a browser does. */
    openSession: async () => {
      const cookies = new Map();
      const visit = async (method, address, options = {}) => {
        const response = await fetch(new URL(address, base), {
          method,
          redirect: 'manual',
          ...options,
          headers: { cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '), ...options.headers },
        });
        for (const cookie of response.headers.getSetCookie()) {
          const [, key, value] = cookie.match(/^([^=]+)=([^;]*)/);
          cookies.set(key, value);
        }
        return response;
      };
      let token = (await (await visit('GET', '/login')).text()).match(/data-requesttoken="([^"]+)"/)[1];
      const answer = await visit('POST', '/login', {
        body: new URLSearchParams({ user: name, password, requesttoken: token }),
        headers: { origin: base },
      });
      const to = answer.headers.get('location') ?? '';
      if (answer.status !== 303 || to.includes('/login')) {
        throw new Error(`The sign-in form answered ${answer.status} ${to}`);
      }
      token = (await (await visit('GET', '/apps/files/')).text()).match(/data-requesttoken="([^"]+)"/)?.[1] ?? token;
      return {
        get: async (address) => {
          let response = await visit('GET', address, { headers: { requesttoken: token } });
          for (let count = 0; count < 5 && [301, 302, 303, 307].includes(response.status); count++) {
            response = await visit('GET', response.headers.get('location'), { headers: { requesttoken: token } });
          }
          return response;
        },
      };
    },
  };
};
