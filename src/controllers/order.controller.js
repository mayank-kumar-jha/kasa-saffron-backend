import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import prisma from '../config/db.js';
import Stripe from 'stripe';
import { sendPaymentConfirmationEmail } from '../utils/email.js';
import { awardCoinsForOrder, getCoinBalance, getCoinsEarnedForOrder, getLiveCoinSettings } from '../utils/coins.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Stock, cart and confirmation email for an order that is now paid
const fulfilOrder = async (order) => {
  // Deduct Inventory inside a transaction to prevent race conditions
  await prisma.$transaction(async (tx) => {
    for (const item of order.orderItems) {
      const product = await tx.product.findUnique({ where: { id: item.productId } });
      if (product && product.stock >= item.quantity) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { decrement: item.quantity } },
        });
        await tx.inventoryLog.create({
          data: { productId: item.productId, quantityChanged: -item.quantity, reason: `Order ${order.id} placed` },
        });
      }
    }

    // Clear cart
    await tx.cart.deleteMany({ where: { userId: order.userId } });
  });

  // Send confirmation email — fire-and-forget, do not block the response
  const userToEmail = await prisma.user.findUnique({ where: { id: order.userId } });
  if (userToEmail && userToEmail.email) {
    sendPaymentConfirmationEmail(userToEmail.email, userToEmail.name, order.id, order.totalAmount)
      .catch(err => console.error('Failed to send payment confirmation email:', err));
  }
};

const settlePaidOrder = async (orderId, paymentIntent) => {
  const order = await prisma.order.update({
    where: { id: orderId },
    data: { status: 'PAID' },
    include: { orderItems: true },
  });
  await awardCoinsForOrder(order);

  await prisma.payment.upsert({
    where: { stripePaymentId: paymentIntent.id },
    update: {},
    create: {
      orderId,
      stripePaymentId: paymentIntent.id,
      amount: paymentIntent.amount / 100,
      status: 'SUCCEEDED',
    },
  });

  await fulfilOrder(order);
  return order;
};

// A customer can hold coins on only one unpaid order. Before a new claim, cancel the
// old one's payment so it can't be paid later with coins that have been used again.
const releaseHeldRewards = async (userId) => {
  const held = await prisma.order.findMany({
    where: { userId, status: 'PENDING', coinTransactions: { some: { type: 'REDEEM' } } },
  });
  for (const order of held) {
    if (order.paymentIntentId) {
      const paymentIntent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
      if (paymentIntent.status === 'succeeded') {
        await settlePaidOrder(order.id, paymentIntent);
        continue;
      }
      if (paymentIntent.status !== 'canceled') {
        try {
          await stripe.paymentIntents.cancel(paymentIntent.id);
        } catch {
          throw new ApiError(409, 'Your previous payment is still processing. Please try again in a few minutes.');
        }
      }
    }
    await prisma.order.updateMany({ where: { id: order.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
  }
};

// Check a free-pack request against the admin's rules
const resolveReward = async (productId, hasPaidItems) => {
  const settings = await getLiveCoinSettings();
  if (!settings.enabled) {
    throw new ApiError(400, 'Croquetta coins are not available right now');
  }
  if (!hasPaidItems && !settings.allowFreeOnlyOrder) {
    throw new ApiError(400, 'Add at least one pack to your order to use your coins');
  }
  const product = await prisma.product.findUnique({ where: { id: String(productId) } });
  const eligible = settings.eligibleProductIds.length === 0 || settings.eligibleProductIds.includes(product?.id);
  if (!product || product.deletedAt || product.status !== 'ACTIVE' || !eligible) {
    throw new ApiError(400, 'This flavour can\'t be claimed with coins');
  }
  return { product, size: settings.rewardSize, cost: settings.coinsPerReward };
};

const createCheckoutSession = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { shippingAddressId, billingAddressId, items = [], notes, rewardProductId } = req.body;

  if (!Array.isArray(items) || (items.length === 0 && !rewardProductId)) {
    throw new ApiError(400, 'Cart is empty');
  }

  // Validate items structure
  for (const item of items) {
    if (!item.productId || !item.quantity || item.quantity < 1) {
      throw new ApiError(400, 'Invalid cart item: productId and quantity are required');
    }
    if (!item.size || !['500g', '1kg'].includes(item.size)) {
      throw new ApiError(400, `Invalid size "${item.size}" for product. Must be 500g or 1kg`);
    }
  }

  const reward = rewardProductId ? await resolveReward(rewardProductId, items.length > 0) : null;
  if (reward) await releaseHeldRewards(userId);

  // Handle missing address for Store Pickup
  let addressId = shippingAddressId;
  if (!addressId) {
    const existingAddress = await prisma.address.findFirst({
      where: { userId }
    });
    if (existingAddress) {
      addressId = existingAddress.id;
    } else {
      const newAddress = await prisma.address.create({
        data: {
          userId,
          street: "Gran Via Corts Catalanes 162",
          city: "Barcelona",
          state: "Barcelona",
          zip: "08038",
          country: "Spain",
          isDefault: true
        }
      });
      addressId = newAddress.id;
    }
  }

  let totalAmount = 0;
  const orderItemsList = [];

  for (const item of items) {
    // Strict product lookup — no fallback, no guessing
    const product = await prisma.product.findUnique({
      where: { id: item.productId }
    });

    if (!product) {
      throw new ApiError(404, `Product not found: ${item.productId}`);
    }

    if (product.deletedAt) {
      throw new ApiError(400, `Product is no longer available`);
    }

    if (product.status !== 'ACTIVE') {
      throw new ApiError(400, `Product "${item.productId}" is currently unavailable`);
    }

    // Stock validation intentionally disabled — customers can order even if stock is low
    // if (product.stock < item.quantity) {
    //   throw new ApiError(400, `Not enough stock available. Only ${product.stock} unit(s) left.`);
    // }

    // Determine correct price based on size (server-side, never trust client price)
    const itemPrice = item.size === '500g' ? product.price500g : product.price1kg;

    if (itemPrice <= 0) {
      throw new ApiError(400, `Product price is not configured for size ${item.size}`);
    }

    totalAmount += itemPrice * item.quantity;

    orderItemsList.push({
      productId: product.id,
      quantity: item.quantity,
      price: itemPrice,
      size: item.size, // persist the size chosen by customer
    });
  }

  // Apply 10% VAT
  totalAmount = totalAmount * 1.10;

  let orderNotes = notes;
  if (reward) {
    orderItemsList.push({ productId: reward.product.id, quantity: 1, price: 0, size: reward.size });
    const name = reward.product.name?.en || reward.product.name?.es || 'croquettes';
    orderNotes = `${notes || ''} | FREE with ${reward.cost} coins: ${name} ${reward.size}`;
  }

  const orderData = {
    userId,
    totalAmount,
    shippingAddressId: addressId,
    billingAddressId: billingAddressId || addressId,
    status: 'PENDING',
    notes: orderNotes,
    orderItems: {
      create: orderItemsList
    },
  };

  // Create Order in DB
  const order = !reward
    ? await prisma.order.create({ data: orderData })
    : await prisma.$transaction(async (tx) => {
      // One claim at a time per customer, so the same coins can't be spent twice
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
      const held = await tx.order.count({
        where: { userId, status: 'PENDING', coinTransactions: { some: { type: 'REDEEM' } } },
      });
      if (held) {
        throw new ApiError(409, 'You already have a free pack in another checkout. Please try again.');
      }
      const balance = await getCoinBalance(userId, tx);
      if (balance < reward.cost) {
        throw new ApiError(400, `You need ${reward.cost} coins for a free pack and have ${balance}`);
      }
      return tx.order.create({
        data: { ...orderData, coinTransactions: { create: { userId, type: 'REDEEM', coins: -reward.cost } } },
      });
    });

  // Nothing to charge: the order is only the free pack
  if (totalAmount === 0) {
    const paidOrder = await prisma.order.update({
      where: { id: order.id },
      data: { status: 'PAID' },
      include: { orderItems: true },
    });
    await fulfilOrder(paidOrder);
    return res.status(200).json(new ApiResponse(200, { free: true, orderId: order.id }, 'Free order placed'));
  }

  // Create Stripe Payment Intent
  const paymentIntent = await stripe.paymentIntents.create({
    amount: Math.round(totalAmount * 100), // Stripe takes amount in cents
    currency: 'eur',
    description: `Order ${order.id} for Kasa Saffron`,
    shipping: {
      name: req.user?.name || 'Customer',
      address: {
        line1: 'Gran Via Corts Catalanes 162',
        city: 'Barcelona',
        postal_code: '08038',
        country: 'ES',
      },
    },
    metadata: { orderId: order.id },
  }, {
    idempotencyKey: `pi_${order.id}`
  });

  await prisma.order.update({
    where: { id: order.id },
    data: { paymentIntentId: paymentIntent.id },
  });

  return res.status(200).json(new ApiResponse(200, { clientSecret: paymentIntent.client_secret, orderId: order.id }, 'Checkout session created'));
});


const stripeWebhook = asyncHandler(async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    // req.body must be raw buffer for Stripe Webhook verification.
    // Ensure Express app.use is configured correctly to pass raw body to this route.
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    throw new ApiError(400, `Webhook Error: ${err.message}`);
  }

  if (event.type === 'payment_intent.succeeded') {
    const paymentIntent = event.data.object;
    const orderId = paymentIntent.metadata.orderId;

    const existingOrder = await prisma.order.findUnique({ where: { id: orderId } });
    // Already settled by the confirm endpoint (or an earlier delivery of this event)
    if (existingOrder?.status === 'PENDING') {
      await settlePaidOrder(orderId, paymentIntent);
    }
  }

  return res.status(200).json({ received: true });
});

// Explicit confirmation endpoint to prevent "pending" status if webhooks fail or are unconfigured
const confirmPaymentStatus = asyncHandler(async (req, res) => {
  const { paymentIntentId, orderId } = req.body;
  if (!paymentIntentId || !orderId) {
    throw new ApiError(400, "Missing payment intent or order ID");
  }

  // Verify the order exists and belongs to the authenticated user
  const existingOrder = await prisma.order.findUnique({ where: { id: orderId } });
  if (!existingOrder) {
    throw new ApiError(404, "Order not found");
  }
  if (existingOrder.userId !== req.user.id) {
    throw new ApiError(403, "You do not have permission to confirm this order");
  }

  // Check if already paid
  if (existingOrder.status !== 'PENDING') {
    const coinsEarned = await getCoinsEarnedForOrder(orderId);
    return res.status(200).json(new ApiResponse(200, { ...existingOrder, coinsEarned }, "Order already processed"));
  }

  // Verify directly with Stripe
  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

  if (paymentIntent.status !== 'succeeded') {
    return res.status(400).json(new ApiResponse(400, null, "Payment not succeeded in Stripe"));
  }

  // Verify the paymentIntent actually belongs to this order (prevents cross-order hijacking)
  if (paymentIntent.metadata.orderId !== orderId) {
    throw new ApiError(400, "Payment intent does not match this order");
  }

  const order = await settlePaidOrder(orderId, paymentIntent);
  const coinsEarned = await getCoinsEarnedForOrder(orderId);

  return res.status(200).json(new ApiResponse(200, { ...order, coinsEarned }, "Payment confirmed successfully"));
});

export { createCheckoutSession, stripeWebhook, confirmPaymentStatus };
