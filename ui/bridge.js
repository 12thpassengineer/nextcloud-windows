// Messages between this page and Nextcloud.exe, which answers some itself and passes the rest to the engine.
const host = window.chrome?.webview ?? window.previewHost;
const waiting = new Map();
const listeners = new Map();
let lastId = 0;

host.addEventListener('message', ({ data }) => {
  if (data.event) {
    for (const listener of listeners.get(data.event) ?? []) {
      listener(data.data);
    }
    return;
  }
  const settle = waiting.get(data.id);
  waiting.delete(data.id);
  settle?.(data);
});

export const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++lastId;
    waiting.set(id, ({ result, error, code }) =>
      error ? reject(Object.assign(new Error(error), { code })) : resolve(result),
    );
    host.postMessage({ id, method, params });
  });

/** Listens until the signal aborts, which happens when the page that asked is replaced. */
export const on = (event, listener, signal) => {
  const all = listeners.get(event) ?? new Set();
  listeners.set(event, all.add(listener));
  signal?.addEventListener('abort', () => all.delete(listener));
};
