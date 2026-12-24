import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import prisma from '../config/db.js';
import {
  coinRowSelect,
  coinSettingsSchema,
  getCoinBalance,
  getCoinSettings,
  getLiveCoinSettings,
  isCoinStoreReady,
  saveCoinSettings,
  setUpCoinStore,
  summariseCoins,
} from '../utils/coins.js';

const SETUP_NEEDED = 'Coins are not set up yet. Turn coins on and press Save first.';
const SETUP_FAILED = 'The coin table could not be created in the database. Run prisma/migrations/20261224000000_add_coin_transactions/migration.sql once, then try again.';

const requireStore = async () => {
  if (!(await isCoinStoreReady())) throw new ApiError(409, SETUP_NEEDED);
};

// ─── Customers ───────────────────────────────────────────────────────────────

export const getCoinConfig = asyncHandler(async (req, res) => {
  const settings = await getLiveCoinSettings();
  return res.status(200).json(new ApiResponse(200, settings, 'Coin settings fetched'));
});

export const getMyCoins = asyncHandler(async (req, res) => {
  const settings = await getLiveCoinSettings();
  const balance = settings.enabled ? await getCoinBalance(req.user.id) : 0;
  return res.status(200).json(new ApiResponse(200, { balance }, 'Coin balance fetched'));
});

// ─── Admin ───────────────────────────────────────────────────────────────────

export const getAdminCoinSettings = asyncHandler(async (req, res) => {
  const [settings, ready] = await Promise.all([getCoinSettings(), isCoinStoreReady()]);
  return res.status(200).json(new ApiResponse(200, { settings, ready }, 'Coin settings fetched'));
});

export const updateAdminCoinSettings = asyncHandler(async (req, res) => {
  const parsed = coinSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(400, `${issue.path.join('.')}: ${issue.message}`);
  }
  // Turning coins on for the first time creates their table
  if (parsed.data.enabled && !(await setUpCoinStore())) throw new ApiError(500, SETUP_FAILED);
  const settings = await saveCoinSettings(parsed.data);
  return res.status(200).json(new ApiResponse(200, { settings }, 'Coin settings saved'));
});

export const getCoinCustomers = asyncHandler(async (req, res) => {
  if (!(await isCoinStoreReady())) {
    return res.status(200).json(new ApiResponse(200, [], 'Coins are not set up yet'));
  }
  const users = await prisma.user.findMany({
    where: { deletedAt: null },
    select: { id: true, name: true, email: true, coinTransactions: { select: coinRowSelect } },
    orderBy: { createdAt: 'desc' },
  });
  const customers = users
    .map(({ coinTransactions, ...user }) => ({ ...user, ...summariseCoins(coinTransactions) }))
    .sort((a, b) => b.balance - a.balance);
  return res.status(200).json(new ApiResponse(200, customers, 'Coin balances fetched'));
});

export const adjustCustomerCoins = asyncHandler(async (req, res) => {
  await requireStore();
  const { userId, coins, note } = req.body;
  if (!Number.isInteger(coins) || coins === 0 || Math.abs(coins) > 100000) {
    throw new ApiError(400, 'Coins must be a whole number, not zero, between -100000 and 100000');
  }
  const user = await prisma.user.findUnique({ where: { id: String(userId || '') }, select: { id: true } });
  if (!user) throw new ApiError(404, 'Customer not found');

  const current = await getCoinBalance(user.id);
  if (current + coins < 0) throw new ApiError(400, `This customer only has ${current} coins`);

  await prisma.coinTransaction.create({
    data: { userId: user.id, type: 'ADJUST', coins, note: String(note || '').slice(0, 200) || null },
  });
  return res.status(200).json(new ApiResponse(200, { balance: current + coins }, 'Balance updated'));
});
