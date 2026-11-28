import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { buildApp } from '../src/app.js';

const referenceTime = Date.parse('2030-01-01T00:00:00Z');
const defaults = {
  code: 'PROMO',
  type: 'fixed',
  value: 300,
  expiresAt: '2030-01-02T00:00:00Z',
  totalLimit: 10,
  perUserLimit: 2,
};

async function setup(t: TestContext, databasePath = ':memory:') {
  const app = buildApp({ databasePath, now: () => referenceTime });
  t.after(() => app.close());
  await app.ready();

  return {
    create: (overrides: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: '/coupons', payload: { ...defaults, ...overrides } }),
    get: (code = 'PROMO') => app.inject({ method: 'GET', url: `/coupons/${code}` }),
    redeem: (overrides: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: '/redemptions',
        payload: { userId: 'ana', subtotalCents: 1000, codes: ['PROMO'], ...overrides },
      }),
  };
}

test('cadastra, consulta e rejeita códigos duplicados independentemente de maiúsculas', async (t) => {
  const { create, get } = await setup(t);
  const created = await create({ code: 'promo' });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers.location, '/coupons/PROMO');
  assert.deepEqual(created.json(), { ...defaults, expiresAt: '2030-01-02T00:00:00.000Z', totalUses: 0 });
  assert.deepEqual((await get('promo')).json(), created.json());
  const duplicate = await create();
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().code, 'COUPON_EXISTS');
  assert.equal((await get('AUSENTE')).statusCode, 404);
});

test('valida percentuais, limites, validade, valores monetários e códigos repetidos', async (t) => {
  const { create, redeem } = await setup(t);
  for (const input of [
    { type: 'percentage', value: 101 },
    { type: 'percentage', value: 0 },
    { value: 1.5 },
    { value: '300' },
    { totalLimit: 0 },
    { perUserLimit: 0 },
    { totalLimit: 1, perUserLimit: 2 },
    { expiresAt: '2030-02-30T00:00:00Z' },
    { expiresAt: '2030-01-02' },
    { code: '' },
  ]) {
    assert.equal((await create(input)).statusCode, 400, JSON.stringify(input));
  }
  for (const input of [
    { subtotalCents: -1 },
    { subtotalCents: 12.5 },
    { subtotalCents: Number.MAX_SAFE_INTEGER + 1 },
    { userId: ' ' },
    { codes: [] },
    { codes: 'PROMO' },
    { codes: ['promo', 'PROMO'] },
  ]) {
    assert.equal((await redeem(input)).statusCode, 400, JSON.stringify(input));
  }
});

test('rejeita cupom desconhecido ou vencido, incluindo o instante exato da validade', async (t) => {
  const { create, get, redeem } = await setup(t);
  for (const expiresAt of ['2029-12-31T23:59:59.999Z', '2030-01-01T00:00:00Z']) {
    const code = expiresAt.startsWith('2029') ? 'ANTIGO' : 'AGORA';
    assert.equal((await create({ code, expiresAt })).statusCode, 201);
    const denied = await redeem({ codes: [code] });
    assert.equal(denied.statusCode, 422);
    assert.equal(denied.json().code, 'COUPON_EXPIRED');
    assert.equal((await get(code)).json().totalUses, 0);
  }
  assert.equal((await create({ expiresAt: '2030-01-01T00:00:00.001Z' })).statusCode, 201);
  const unknown = await redeem({ codes: ['PROMO', 'AUSENTE'] });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().code, 'COUPON_NOT_FOUND');
  assert.equal((await get()).json().totalUses, 0);
  assert.equal((await redeem()).statusCode, 201);
});

test('aplica o percentual ao subtotal, arredonda para baixo e depois desconta os fixos', async (t) => {
  const { create, redeem } = await setup(t);
  await create({ type: 'percentage', value: 10 });
  await create({ code: 'FIXO_A', value: 20 });
  await create({ code: 'FIXO_B', value: 40 });

  for (const codes of [['FIXO_A', 'promo', 'FIXO_B'], ['PROMO', 'FIXO_B', 'FIXO_A']]) {
    const result = await redeem({ codes, subtotalCents: 105 });
    assert.equal(result.statusCode, 201);
    const { id, ...details } = result.json();
    assert.equal(typeof id, 'string');
    assert.deepEqual(details, {
      userId: 'ana', codes: codes.map((code) => code.toUpperCase()),
      subtotalCents: 105, discountCents: 70, totalCents: 35,
    });
  }
});

test('limita desconto ao subtotal, inclusive com subtotal zero e percentual de 100%', async (t) => {
  const { create, redeem } = await setup(t);
  await create({ value: Number.MAX_SAFE_INTEGER });
  await create({ code: 'OUTRO', value: Number.MAX_SAFE_INTEGER });
  await create({ code: 'INTEGRAL', type: 'percentage', value: 100 });

  for (const [subtotalCents, codes] of [
    [100, ['PROMO', 'OUTRO']],
    [0, ['PROMO']],
    [Number.MAX_SAFE_INTEGER, ['INTEGRAL']],
  ] as const) {
    const result = await redeem({ subtotalCents, codes });
    assert.equal(result.statusCode, 201);
    assert.equal(result.json().discountCents, subtotalCents);
    assert.equal(result.json().totalCents, 0);
  }
});

test('rejeita dois percentuais sem consumir nenhum cupom da combinação', async (t) => {
  const { create, get, redeem } = await setup(t);
  await create();
  for (const code of ['P10', 'P20']) {
    await create({ code, type: 'percentage', value: 10 });
  }
  const denied = await redeem({ codes: ['PROMO', 'P10', 'P20'] });
  assert.equal(denied.statusCode, 422);
  assert.equal(denied.json().code, 'PERCENTAGE_COMBINATION');
  for (const code of ['PROMO', 'P10', 'P20']) {
    assert.equal((await get(code)).json().totalUses, 0);
  }
});

test('rejeita o limite por usuário e o limite total sem consumir outros cupons da solicitação', async (t) => {
  const { create, get, redeem } = await setup(t);
  await create({ totalLimit: 2, perUserLimit: 1 });
  await create({ code: 'FIXO' });
  assert.equal((await redeem()).statusCode, 201);

  const userLimit = await redeem({ codes: ['FIXO', 'PROMO'] });
  assert.equal(userLimit.statusCode, 409);
  assert.equal(userLimit.json().code, 'USER_LIMIT_REACHED');
  assert.equal((await redeem({ userId: 'bia' })).statusCode, 201);

  const totalLimit = await redeem({ codes: ['FIXO', 'PROMO'], userId: 'caio' });
  assert.equal(totalLimit.statusCode, 409);
  assert.equal(totalLimit.json().code, 'TOTAL_LIMIT_REACHED');
  assert.equal((await get()).json().totalUses, 2);
  assert.equal((await get('FIXO')).json().totalUses, 0);
});

for (const limit of ['total', 'perUser'] as const) {
  test(`duas instâncias HTTP disputam o último uso (${limit}) no mesmo SQLite`, { timeout: 10_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'cupons-api-'));
    const databasePath = join(directory, 'shared.sqlite');
    const workers: Worker[] = [];
    try {
      const initial = buildApp({ databasePath, now: () => referenceTime });
      try {
        const created = await initial.inject({
          method: 'POST',
          url: '/coupons',
          payload: { ...defaults, totalLimit: limit === 'total' ? 1 : 2, perUserLimit: 1 },
        });
        assert.equal(created.statusCode, 201);
      } finally {
        await initial.close();
      }

      const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const results = await Promise.all([0, 1].map(async (index) => {
        const worker = new Worker(new URL('./server-worker.js', import.meta.url), {
          workerData: {
            databasePath,
            now: referenceTime,
            barrier,
            userId: limit === 'total' ? `user-${index}` : 'same-user',
          },
        });
        workers.push(worker);
        const [result] = await once(worker, 'message', { signal: AbortSignal.timeout(7_000) });
        return result as { status: number; body: { code?: string } };
      }));
      assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
      assert.equal(results.find(({ status }) => status === 409)?.body.code,
        limit === 'total' ? 'TOTAL_LIMIT_REACHED' : 'USER_LIMIT_REACHED');

      const reopened = buildApp({ databasePath });
      try {
        const coupon = await reopened.inject('/coupons/PROMO');
        assert.equal(coupon.statusCode, 200);
        assert.equal(coupon.json().totalUses, 1);
      } finally {
        await reopened.close();
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
