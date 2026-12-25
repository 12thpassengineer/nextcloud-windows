// Messages between the window and the engine: one JSON object on each line.
// A request has an id and a method. Its reply has the same id and a result or an error. An event has a name only.
import { createInterface } from 'node:readline';

export const createChannel = ({ input, output, methods, onClose }) => {
  const waiting = new Map();
  let lastId = 0;
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);

  const answer = async ({ id, method, params }) => {
    try {
      if (!Object.hasOwn(methods, method)) {
        throw new Error(`Unknown request: ${method}`);
      }
      send({ id, result: (await methods[method](params ?? {})) ?? null });
    } catch (error) {
      send({ id, error: error.message, code: error.code });
    }
  };

  createInterface({ input })
    .on('line', (line) => {
      if (!line.trim()) {
        return;
      }
      const message = JSON.parse(line);
      if (message.method) {
        void answer(message);
        return;
      }
      const settle = waiting.get(message.id);
      waiting.delete(message.id);
      settle?.(message);
    })
    .on('close', () => onClose?.());

  return {
    emit: (event, data) => send({ event, data }),
    ask: (method, params) =>
      new Promise((resolve, reject) => {
        const id = `engine-${++lastId}`;
        waiting.set(id, ({ result, error }) => (error ? reject(new Error(error)) : resolve(result)));
        send({ id, method, params });
      }),
  };
};
