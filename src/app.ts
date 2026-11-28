import Fastify from 'fastify';
import { ApiError, openStore, type NewCoupon, type RedeemRequest } from './store.js';

const couponCode = {
  type: 'string',
  pattern: '^[A-Za-z0-9_-]+$',
  maxLength: 40,
};
const positiveInteger = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

const createCouponBody = {
  type: 'object',
  required: ['code', 'type', 'value', 'expiresAt', 'totalLimit', 'perUserLimit'],
  additionalProperties: false,
  properties: {
    code: couponCode,
    type: { type: 'string', enum: ['percentage', 'fixed'] },
    value: positiveInteger,
    expiresAt: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$' },
    totalLimit: positiveInteger,
    perUserLimit: positiveInteger,
  },
};

const redeemBody = {
  type: 'object',
  required: ['userId', 'subtotalCents', 'codes'],
  additionalProperties: false,
  properties: {
    userId: { type: 'string', pattern: '^\\S+$', maxLength: 128 },
    subtotalCents: { ...positiveInteger, minimum: 0 },
    codes: { type: 'array', minItems: 1, maxItems: 50, items: couponCode },
  },
};

function parseExpiry(value: string) {
  const parsed = Date.parse(value);
  // Date.parse normaliza algumas datas inválidas, como 30 de fevereiro.
  const [dateTime, fraction = ''] = value.slice(0, -1).split('.');
  const canonical = `${dateTime}.${fraction.padEnd(3, '0')}Z`;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== canonical) {
    throw new ApiError(400, 'INVALID_EXPIRY', 'Informe uma data de validade válida em UTC.');
  }
  return parsed;
}

export function buildApp({
  databasePath = 'cupons.sqlite',
  now = Date.now,
  logger = false,
} = {}) {
  const app = Fastify({
    logger,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const store = openStore(databasePath, now);
  app.addHook('onClose', async () => store.close());

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
    if (error instanceof Error && 'validation' in error && error.validation) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: error.message });
    }
    if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR' && 'errcode' in error &&
        typeof error.errcode === 'number' && (error.errcode & 0xff) === 5) {
      return reply.header('Retry-After', '1').code(503).send({
        code: 'DATABASE_BUSY',
        message: 'Banco de dados ocupado. Tente novamente.',
      });
    }
    return reply.send(error);
  });

  app.post<{ Body: NewCoupon }>('/coupons', { schema: { body: createCouponBody } }, async (request, reply) => {
    const input = request.body;
    if (input.type === 'percentage' && input.value > 100) {
      throw new ApiError(400, 'INVALID_PERCENTAGE', 'O percentual deve estar entre 1 e 100.');
    }
    if (input.perUserLimit > input.totalLimit) {
      throw new ApiError(400, 'INVALID_LIMITS', 'O limite por usuário deve ser menor ou igual ao limite total.');
    }
    const coupon = store.create({ ...input, code: input.code.toUpperCase() }, parseExpiry(input.expiresAt));
    return reply.code(201).header('Location', `/coupons/${coupon.code}`).send(coupon);
  });

  app.get<{ Params: { code: string } }>('/coupons/:code', {
    schema: {
      params: { type: 'object', required: ['code'], properties: { code: couponCode } },
    },
  }, async (request) => store.get(request.params.code.toUpperCase()));

  app.post<{ Body: RedeemRequest }>('/redemptions', { schema: { body: redeemBody } }, async (request, reply) => {
    const codes = request.body.codes.map((code) => code.toUpperCase());
    if (new Set(codes).size !== codes.length) {
      throw new ApiError(400, 'DUPLICATE_CODES', 'Cada código pode aparecer uma vez por resgate.');
    }
    return reply.code(201).send(store.redeem({ ...request.body, codes }));
  });

  return app;
}
