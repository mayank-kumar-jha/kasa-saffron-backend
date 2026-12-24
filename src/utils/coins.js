// Croquetta coins: settings, balances and awarding.
// Settings live in AdminSetting; the coin history lives in CoinTransaction.
import { z } from 'zod';
import prisma from '../config/db.js';

const SETTINGS_KEY = 'coin_settings';

export const DEFAULT_COIN_SETTINGS = {
  enabled: false,
  coinsPerOrder: 10,
  minOrderToEarn: 0, // euros, including IVA
  coinsPerReward: 100,
  rewardSize: '500g',
  eligibleProductIds: [], // empty = every active flavour
  allowFreeOnlyOrder: false,
};

export const coinSettingsSchema = z.object({
  enabled: z.boolean(),
  coinsPerOrder: z.number().int().min(1).max(100000),
  minOrderToEarn: z.number().min(0).max(100000),
  coinsPerReward: z.number().int().min(1).max(1000000),
  rewardSize: z.enum(['500g', '1kg']),
  eligibleProductIds: z.array(z.string()).max(500),
  allowFreeOnlyOrder: z.boolean(),
});

// Orders in these states have really been paid for (or are being fulfilled).
const PAID_STATUSES = ['PAID', 'PROCESSING', 'PREPARING', 'SHIPPED', 'DELIVERED'];
const VOID_STATUSES = ['CANCELLED', 'REFUNDED'];

let storeReady = false;

/** False until the CoinTransaction table has been created in the database. */
export const isCoinStoreReady = async () => {
  if (storeReady) return true;
  try {
    await prisma.coinTransaction.findFirst({ select: { id: true } });
    storeReady = true;
  } catch {
    storeReady = false;
  }
  return storeReady;
};

// The same table as prisma/migrations/20261224000000_add_coin_transactions. Deploys
// don't change the database, so it can also be created from the admin panel.
// Every statement is safe to repeat and nothing existing is altered.
const CREATE_STORE = [
  `CREATE TABLE IF NOT EXISTS "CoinTransaction" (
     "id" TEXT NOT NULL,
     "userId" TEXT NOT NULL,
     "orderId" TEXT,
     "type" TEXT NOT NULL,
     "coins" INTEGER NOT NULL,
     "note" TEXT,
     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "CoinTransaction_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "CoinTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
     CONSTRAINT "CoinTransaction_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE
   )`,
  'CREATE INDEX IF NOT EXISTS "CoinTransaction_userId_idx" ON "CoinTransaction"("userId")',
  'CREATE UNIQUE INDEX IF NOT EXISTS "CoinTransaction_orderId_type_key" ON "CoinTransaction"("orderId", "type")',
  // Keeps the table private on hosts that expose a public database API
  'ALTER TABLE "CoinTransaction" ENABLE ROW LEVEL SECURITY',
];

/** Create the coin table if it is missing. Returns whether it is usable. */
export const setUpCoinStore = async () => {
  if (await isCoinStoreReady()) return true;
  try {
    await prisma.$transaction(async (tx) => {
      // Two saves at once must not both try to create it
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('coin_store_setup'))`;
      for (const statement of CREATE_STORE) await tx.$executeRawUnsafe(statement);
    }, { maxWait: 10000, timeout: 20000 });
  } catch (err) {
    console.error('Could not create the coin table:', err);
  }
  return isCoinStoreReady();
};

export const getCoinSettings = async () => {
  const row = await prisma.adminSetting.findUnique({ where: { key: SETTINGS_KEY } });
  if (!row) return { ...DEFAULT_COIN_SETTINGS };
  try {
    return { ...DEFAULT_COIN_SETTINGS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_COIN_SETTINGS };
  }
};

export const saveCoinSettings = async (settings) => {
  const value = JSON.stringify(settings);
  await prisma.adminSetting.upsert({
    where: { key: SETTINGS_KEY },
    update: { value },
    create: { key: SETTINGS_KEY, value },
  });
  return settings;
};

/** Settings as customers see them: never "enabled" without somewhere to store coins. */
export const getLiveCoinSettings = async () => {
  const settings = await getCoinSettings();
  return { ...settings, enabled: settings.enabled && (await isCoinStoreReady()) };
};

/**
 * Coins from refunded or cancelled orders are not counted, and coins spent on an
 * order only count once that order is paid, so an abandoned checkout costs nothing.
 */
export const summariseCoins = (rows) => {
  let earned = 0;
  let spent = 0;
  let adjusted = 0;
  for (const row of rows) {
    const status = row.order?.status;
    if (row.type === 'EARN' && !VOID_STATUSES.includes(status)) earned += row.coins;
    if (row.type === 'REDEEM' && PAID_STATUSES.includes(status)) spent -= row.coins;
    if (row.type === 'ADJUST') adjusted += row.coins;
  }
  return { earned, spent, adjusted, balance: Math.max(0, earned + adjusted - spent) };
};

export const coinRowSelect = { type: true, coins: true, order: { select: { status: true } } };

export const getCoinBalance = async (userId, db = prisma) => {
  const rows = await db.coinTransaction.findMany({ where: { userId }, select: coinRowSelect });
  return summariseCoins(rows).balance;
};

/**
 * Give the coins for a paid order. Safe to call more than once for the same order,
 * and never throws: a coin problem must not break payment confirmation.
 */
export const awardCoinsForOrder = async (order) => {
  try {
    const settings = await getLiveCoinSettings();
    if (!settings.enabled) return;
    if (order.totalAmount <= 0 || order.totalAmount + 0.001 < settings.minOrderToEarn) return;
    await prisma.coinTransaction.createMany({
      data: [{ userId: order.userId, orderId: order.id, type: 'EARN', coins: settings.coinsPerOrder }],
      skipDuplicates: true,
    });
  } catch (err) {
    console.error(`Could not award coins for order ${order.id}:`, err);
  }
};

export const getCoinsEarnedForOrder = async (orderId) => {
  if (!(await isCoinStoreReady())) return 0;
  const row = await prisma.coinTransaction.findUnique({
    where: { orderId_type: { orderId, type: 'EARN' } },
  });
  return row?.coins || 0;
};
