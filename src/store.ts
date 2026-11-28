import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface NewCoupon {
  code: string;
  type: 'percentage' | 'fixed';
  value: number;
  expiresAt: string;
  totalLimit: number;
  perUserLimit: number;
}

export interface RedeemRequest {
  userId: string;
  subtotalCents: number;
  codes: string[];
}

interface CouponRow {
  code: string;
  type: NewCoupon['type'];
  value: number;
  expires_at: number;
  total_limit: number;
  per_user_limit: number;
}

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function openStore(path: string, now: () => number) {
  const db = new DatabaseSync(path, { timeout: 2_000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS coupons (
        code TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('percentage', 'fixed')),
        value INTEGER NOT NULL CHECK (value > 0 AND (type = 'fixed' OR value <= 100)),
        expires_at INTEGER NOT NULL,
        total_limit INTEGER NOT NULL CHECK (total_limit > 0),
        per_user_limit INTEGER NOT NULL CHECK (per_user_limit BETWEEN 1 AND total_limit)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS redemptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        redeemed_at INTEGER NOT NULL,
        subtotal_cents INTEGER NOT NULL,
        discount_cents INTEGER NOT NULL CHECK (discount_cents BETWEEN 0 AND subtotal_cents)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS coupon_uses (
        redemption_id TEXT NOT NULL REFERENCES redemptions(id),
        coupon_code TEXT NOT NULL REFERENCES coupons(code),
        PRIMARY KEY (redemption_id, coupon_code)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS coupon_uses_by_coupon ON coupon_uses(coupon_code);
    `);

    const insertCoupon = db.prepare(`
      INSERT INTO coupons VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (code) DO NOTHING
    `);
    const findCoupon = db.prepare('SELECT * FROM coupons WHERE code = ?');
    const countTotal = db.prepare('SELECT count(*) AS uses FROM coupon_uses WHERE coupon_code = ?');
    const countByUser = db.prepare(`
      SELECT count(*) AS uses
      FROM coupon_uses JOIN redemptions ON redemptions.id = coupon_uses.redemption_id
      WHERE coupon_code = ? AND user_id = ?
    `);
    const insertRedemption = db.prepare('INSERT INTO redemptions VALUES (?, ?, ?, ?, ?)');
    const insertUse = db.prepare('INSERT INTO coupon_uses VALUES (?, ?)');

    function getCoupon(code: string) {
      const coupon = findCoupon.get(code) as CouponRow | undefined;
      if (!coupon) {
        throw new ApiError(404, 'COUPON_NOT_FOUND', `Cupom ${code} não encontrado.`);
      }
      return coupon;
    }

    return {
      close: () => db.close(),

      create(input: NewCoupon, expiresAt: number) {
        const { code, type, value, totalLimit, perUserLimit } = input;
        if (!insertCoupon.run(code, type, value, expiresAt, totalLimit, perUserLimit).changes) {
          throw new ApiError(409, 'COUPON_EXISTS', 'Já existe um cupom com esse código.');
        }
        return { ...input, expiresAt: new Date(expiresAt).toISOString(), totalUses: 0 };
      },

      get(code: string) {
        const coupon = getCoupon(code);
        return {
          code: coupon.code,
          type: coupon.type,
          value: coupon.value,
          expiresAt: new Date(coupon.expires_at).toISOString(),
          totalLimit: coupon.total_limit,
          perUserLimit: coupon.per_user_limit,
          totalUses: countTotal.get(code)!.uses as number,
        };
      },

      redeem({ userId, subtotalCents, codes }: RedeemRequest) {
        // Adquire o bloqueio de escrita antes de consultar os limites.
        db.exec('BEGIN IMMEDIATE');
        try {
          const redeemedAt = now();
          const coupons = codes.map(getCoupon);
          const percentages = coupons.filter((coupon) => coupon.type === 'percentage');
          if (percentages.length > 1) {
            throw new ApiError(422, 'PERCENTAGE_COMBINATION', 'Use no máximo um cupom percentual por resgate.');
          }

          for (const coupon of coupons) {
            const { code } = coupon;
            if (coupon.expires_at <= redeemedAt) {
              throw new ApiError(422, 'COUPON_EXPIRED', `Cupom ${code} expirado.`);
            }
            if ((countTotal.get(code)!.uses as number) >= coupon.total_limit) {
              throw new ApiError(409, 'TOTAL_LIMIT_REACHED', `Limite total do cupom ${code} atingido.`);
            }
            if ((countByUser.get(code, userId)!.uses as number) >= coupon.per_user_limit) {
              throw new ApiError(409, 'USER_LIMIT_REACHED', `Limite por usuário do cupom ${code} atingido.`);
            }
          }

          const percentage = percentages[0]?.value ?? 0;
          const percentageDiscount = Number(BigInt(subtotalCents) * BigInt(percentage) / 100n);
          let totalCents = subtotalCents - percentageDiscount;
          for (const coupon of coupons) {
            if (coupon.type === 'fixed') {
              totalCents -= Math.min(coupon.value, totalCents);
            }
          }

          const id = randomUUID();
          const discountCents = subtotalCents - totalCents;
          insertRedemption.run(id, userId, redeemedAt, subtotalCents, discountCents);
          for (const code of codes) {
            insertUse.run(id, code);
          }
          db.exec('COMMIT');
          return { id, userId, codes, subtotalCents, discountCents, totalCents };
        } catch (error) {
          if (db.isTransaction) {
            db.exec('ROLLBACK');
          }
          throw error;
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
