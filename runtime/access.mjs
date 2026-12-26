// Decides who may see and change the settings. While they are locked, only the admin's sign-in opens them.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignInRequired } from './php.mjs';

const derive = promisify(scrypt);
const KEY_BYTES = 32;
const COST = { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 ** 2 };

// What anyone may do while the settings are locked. Everything else needs the admin.
const OPEN_TO_ALL = new Set(['launch', 'load', 'start', 'stop', 'restart', 'createAdmin', 'signIn', 'signOut', 'unlockVault', 'getAddresses', 'reportUsage', 'quit']);

export const HIDDEN_REASON = 'Sign in as the admin to see the reason.';

/** Lets the admin sign in while Nextcloud is stopped. The password itself is never kept. */
export const createSignInCheck = async ({ name, password }) => {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, KEY_BYTES, COST);
  return { name: name.trim().toLowerCase(), salt: salt.toString('hex'), hash: hash.toString('hex') };
};

export const passesSignInCheck = async (check, { name, password }) => {
  const hash = await derive(password, Buffer.from(check.salt, 'hex'), KEY_BYTES, COST);
  return timingSafeEqual(hash, Buffer.from(check.hash, 'hex')) && name.trim().toLowerCase() === check.name;
};

/** Puts the lock in front of every method, so nothing depends on what the window shows. */
export const guard = (methods, { isLocked, onUse, onDone }) =>
  Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      async (params) => {
        if (!OPEN_TO_ALL.has(name)) {
          if (isLocked()) {
            throw new SignInRequired();
          }
          onUse(name);
        }
        try {
          return await method(params);
        } catch (error) {
          // Reasons can name folders.
          throw isLocked() && (name === 'start' || name === 'launch' || name === 'restart') ? new Error(HIDDEN_REASON) : error;
        } finally {
          onDone();
        }
      },
    ]),
  );