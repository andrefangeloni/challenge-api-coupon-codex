import { parentPort, workerData } from 'node:worker_threads';
import { buildApp } from '../src/app.js';

const app = buildApp({ databasePath: workerData.databasePath, now: () => workerData.now });
const ready = new Int32Array(workerData.barrier);

app.addHook('preHandler', async () => {
  // As duas requisições chegam ao handler juntas, em threads independentes.
  if (Atomics.add(ready, 0, 1) === 0 && Atomics.wait(ready, 0, 1, 5_000) === 'timed-out') {
    throw new Error('A segunda requisição não chegou a tempo.');
  }
  Atomics.notify(ready, 0);
});

try {
  const response = await app.inject({
    method: 'POST',
    url: '/redemptions',
    payload: { userId: workerData.userId, subtotalCents: 1000, codes: ['PROMO'] },
  });
  parentPort!.postMessage({ status: response.statusCode, body: response.json() });
} finally {
  await app.close();
}
