const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const BusinessAd = require('../models/BusinessAd');
const Ad = require('../models/Ad');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const WalletTransaction = require('../models/WalletTransaction');
const Settlement = require('../models/Settlement');
const C2CSettings = require('../models/C2CSettings');
const C2CAuditLog = require('../models/C2CAuditLog');
const CourierEvent = require('../models/CourierEvent');
const Submission = require('../models/Submission');
const AdAnalyticsEvent = require('../models/AdAnalyticsEvent');
const { PACKAGES } = require('../config/packages');
const { requireAuth, requireRole } = require('../middleware/auth');
const { sanitizeAdInput } = require('../utils/adFields');
const {
  asyncHandler, HttpError, cleanText, cleanUrl, escapeRegex, clampInt, isObjectId, parseDate
} = require('../utils/helpers');
const { calculateSellerPayable } = require('../utils/codFinance');
const { recognizeC2CCommission, reverseOrderFinancials } = require('../utils/codLedger');
const { dispatch, notifyBuyer, notifySellers } = require('../utils/orderNotifications');
const { createSellerSettlement } = require('../utils/codSettlements');
const { restoreOrderStock } = require('../utils/orderInventory');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

function requireOwner(req, res, next) {
  const ownerEmail = String(process.env.OWNER_EMAIL || 'majid@msukasha.com').trim().toLowerCase();
  if (String(req.user.email || '').trim().toLowerCase() !== ownerEmail) {
    return res.status(403).json({ error: 'Ad management is restricted to the site owner.' });
  }
  next();
}

async function findAd(id) {
  if (!isObjectId(id)) throw new HttpError(404, 'Advertisement not found.');
  const ad = await BusinessAd.findById(id);
  if (!ad) throw new HttpError(404, 'Advertisement not found.');
  return ad;
}

async function getC2CSettings(session) {
  let query = C2CSettings.findOneAndUpdate(
    { key: 'global' },
    { $setOnInsert: { key: 'global' } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  if (session) query = query.session(session);
  return query;
}

function isC2CCodOrder(order) {
  return order.paymentMethod === 'cod' && order.items.some((item) => item.type === 'c2c');
}

async function writeCodAudit(session, req, action, entityType, entityId, details) {
  await C2CAuditLog.create([{
    eventId: crypto.randomUUID(),
    actor: req.user._id,
    action,
    entityType,
    entityId: String(entityId),
    details
  }], { session });
}

/* ---------------- C2C COD collection and settlements ---------------- */
router.get('/cod/dashboard', requireOwner, asyncHandler(async (req, res) => {
  const codQuery = { paymentMethod: 'cod', 'items.type': 'c2c' };
  const [orders, settlements, commissionRows, sellerPayableRows, settings] = await Promise.all([
    Order.find(codQuery).select('status paymentStatus paymentCollection subtotal total').limit(10000).lean(),
    Settlement.find({}).select('status payableAmount').limit(10000).lean(),
    WalletTransaction.find({
      type: { $in: ['platform_commission_deduction', 'commission_reversal'] },
      status: 'posted'
    }).select('amount').lean(),
    WalletTransaction.find({
      type: { $in: ['cod_order_credit', 'platform_commission_deduction', 'return_adjustment', 'commission_reversal'] },
      status: 'posted'
    }).select('amount').lean(),
    getC2CSettings()
  ]);
  const count = (predicate) => orders.filter(predicate).length;
  const collectionTotal = orders.reduce((sum, order) => (
    ['reconciled', 'settled'].includes(order.paymentStatus) ? sum + Number(order.paymentCollection?.amount || 0) : sum
  ), 0);
  res.json({
    stats: {
      totalCodOrders: orders.length,
      pendingCodOrders: count((order) => order.status === 'pending'),
      shippedOrders: count((order) => ['shipped', 'out_for_delivery'].includes(order.status)),
      deliveredOrders: count((order) => order.status === 'delivered'),
      returnedOrders: count((order) => order.status === 'returned'),
      totalCodCollection: Number(collectionTotal.toFixed(2)),
      totalPlatformCommission: Number((-commissionRows.reduce((sum, row) => sum + Number(row.amount), 0)).toFixed(2)),
      totalSellerPayable: Number(sellerPayableRows.reduce((sum, row) => sum + Number(row.amount), 0).toFixed(2)),
      pendingSettlements: Number(settlements.filter((item) => ['pending', 'approved'].includes(item.status))
        .reduce((sum, item) => sum + item.payableAmount, 0).toFixed(2)),
      completedSettlements: settlements.filter((item) => item.status === 'paid').length
    },
    settings
  });
}));

router.get('/cod/orders', requireOwner, asyncHandler(async (req, res) => {
  const query = { paymentMethod: 'cod', 'items.type': 'c2c' };
  if (req.query.status) {
    const status = String(req.query.status);
    if (!['pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled'].includes(status)) {
      throw new HttpError(400, 'Invalid order status filter.');
    }
    query.status = status;
  }
  if (req.query.paymentStatus) {
    const paymentStatus = String(req.query.paymentStatus);
    if (!['pending', 'collected', 'reconciled', 'settled', 'failed', 'refunded'].includes(paymentStatus)) {
      throw new HttpError(400, 'Invalid payment status filter.');
    }
    query.paymentStatus = paymentStatus;
  }
  if (req.query.seller) {
    if (!isObjectId(String(req.query.seller))) throw new HttpError(400, 'Invalid seller ID.');
    query['items.seller'] = String(req.query.seller);
  }
  if (req.query.from || req.query.to) {
    query.createdAt = {};
    if (req.query.from) query.createdAt.$gte = parseDate(req.query.from);
    if (req.query.to) {
      const end = parseDate(req.query.to);
      end.setHours(23, 59, 59, 999);
      query.createdAt.$lte = end;
    }
  }
  const orders = await Order.find(query).sort({ createdAt: -1 }).limit(500)
    .populate('buyer', 'name email phone')
    .populate('items.seller', 'name email companyName')
    .lean();
  res.json({ orders });
}));

router.patch('/cod/orders/:id/status', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Order not found.');
  const status = String(req.body && req.body.status || '');
  if (!['confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled'].includes(status)) {
    throw new HttpError(400, 'Invalid C2C order status.');
  }
  const order = await Order.findById(req.params.id);
  if (!order || !isC2CCodOrder(order)) throw new HttpError(404, 'C2C COD order not found.');
  await mongoose.connection.transaction(async (session) => {
    const current = await Order.findById(order._id).session(session);
    if (!current || !isC2CCodOrder(current)) throw new HttpError(404, 'C2C COD order not found.');
    if (current.status === 'cancelled' || current.status === 'returned') {
      throw new HttpError(409, 'This order can no longer be updated.');
    }
    if (current.status === 'delivered' && !['delivered', 'returned'].includes(status)) {
      throw new HttpError(409, 'A delivered order can only be moved to Returned.');
    }
    if (status === 'returned' && current.status !== 'delivered') {
      throw new HttpError(409, 'Only a delivered order can be marked Returned.');
    }
    if (status === 'returned') await reverseOrderFinancials(current, req.user._id, session);
    if (status === 'cancelled') await restoreOrderStock(current, session);
    const previousStatus = current.status;
    current.status = status;
    if (status === 'cancelled' && current.paymentStatus === 'pending') current.paymentStatus = 'failed';
    await current.save({ session });
    await writeCodAudit(session, req, 'order_status_changed', 'Order', current._id, { from: previousStatus, to: status });
  });
  const updatedOrder = await Order.findById(order._id);
  notifyBuyer(updatedOrder, `Order ${updatedOrder.orderNumber} status: ${status.replaceAll('_', ' ')}.`)
    .catch((error) => console.error('Buyer COD notification lookup failed:', error.message));
  res.json({ order: updatedOrder });
}));

router.patch('/cod/orders/:id/reconcile', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Order not found.');
  const source = String(req.body && req.body.source || 'manual');
  if (!['manual', 'courier'].includes(source)) throw new HttpError(400, 'Collection source must be manual or courier.');
  const reference = cleanText(req.body && req.body.reference, 200);
  const proofUrl = req.body && req.body.proofUrl ? cleanUrl(req.body.proofUrl) : '';
  if (!reference && !proofUrl) throw new HttpError(400, 'Record the courier/bank transaction reference or payment proof URL.');
  const collectedAmount = Number(req.body && req.body.collectedAmount);
  if (!Number.isFinite(collectedAmount) || collectedAmount < 0) throw new HttpError(400, 'Enter a valid collected amount.');

  await mongoose.connection.transaction(async (session) => {
    const order = await Order.findById(req.params.id).session(session);
    if (!order || !isC2CCodOrder(order)) throw new HttpError(404, 'C2C COD order not found.');
    if (order.status !== 'delivered') throw new HttpError(409, 'Confirm successful delivery before reconciling collection.');
    if (order.paymentStatus === 'reconciled' || order.paymentStatus === 'settled') {
      throw new HttpError(409, 'This order collection has already been reconciled.');
    }
    if (order.status === 'returned' || order.status === 'cancelled') throw new HttpError(409, 'Returned or cancelled orders cannot be reconciled.');
    const expectedMin = Number(order.subtotal);
    const expectedMax = Number(order.total);
    if (collectedAmount < expectedMin || collectedAmount > expectedMax) {
      throw new HttpError(400, `Collected amount must be between Rs. ${expectedMin.toFixed(2)} and Rs. ${expectedMax.toFixed(2)}.`);
    }

    const settings = await getC2CSettings(session);
    order.paymentCollection = {
      amount: Number(collectedAmount.toFixed(2)),
      source,
      reference,
      proofUrl,
      verifiedBy: req.user._id,
      verifiedAt: new Date()
    };
    order.paymentStatus = 'reconciled';
    await recognizeC2CCommission(order, settings.commissionRate, req.user._id, session);
    await order.save({ session });
    await writeCodAudit(session, req, 'cod_collection_reconciled', 'Order', order._id, {
      amount: order.paymentCollection.amount,
      source,
      reference,
      commission: order.c2cCommissionTotal
    });
  });
  const reconciledOrder = await Order.findById(req.params.id);
  const commissionRate = reconciledOrder.items.find((item) => item.type === 'c2c')?.commissionRate ?? 2;
  notifySellers(reconciledOrder, `Collection for C2C COD order ${reconciledOrder.orderNumber} was reconciled. The ${commissionRate}% platform commission has been recorded.`)
    .catch((error) => console.error('Seller reconciliation notification lookup failed:', error.message));
  notifyBuyer(reconciledOrder, `Payment collection for order ${reconciledOrder.orderNumber} was verified.`)
    .catch((error) => console.error('Buyer reconciliation notification lookup failed:', error.message));
  res.json({ order: reconciledOrder });
}));

router.get('/cod/settlements', requireOwner, asyncHandler(async (req, res) => {
  const query = {};
  if (req.query.status) {
    if (!['pending', 'approved', 'paid', 'cancelled'].includes(String(req.query.status))) {
      throw new HttpError(400, 'Invalid settlement status.');
    }
    query.status = String(req.query.status);
  }
  const settlements = await Settlement.find(query).sort({ createdAt: -1 }).limit(500)
    .populate('seller', 'name email')
    .populate('orders.order', 'orderNumber status paymentStatus createdAt')
    .lean();
  res.json({ settlements });
}));

router.post('/cod/settlements', requireOwner, asyncHandler(async (req, res) => {
  const sellerId = String(req.body && req.body.sellerId || '');
  if (!isObjectId(sellerId)) throw new HttpError(400, 'A valid seller ID is required.');
  const settlement = await createSellerSettlement(sellerId, req.user._id);
  res.status(201).json({ settlement });
}));

router.patch('/cod/settlements/:id/approve', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Settlement not found.');
  const settlement = await mongoose.connection.transaction(async (session) => {
    const current = await Settlement.findOne({ _id: req.params.id, status: 'pending' }).session(session);
    if (!current) throw new HttpError(409, 'Only a pending settlement can be approved.');
    current.status = 'approved';
    current.approvedBy = req.user._id;
    current.approvedAt = new Date();
    await current.save({ session });
    await writeCodAudit(session, req, 'settlement_approved', 'Settlement', current._id, { payableAmount: current.payableAmount });
    return current;
  });
  const seller = await User.findById(settlement.seller).select('phone').lean();
  if (seller) dispatch(seller.phone, `Settlement ${settlement.settlementNumber} was approved for Rs. ${settlement.payableAmount.toFixed(2)} and is awaiting payment.`);
  res.json({ settlement });
}));

router.patch('/cod/settlements/:id/pay', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Settlement not found.');
  const paymentReference = cleanText(req.body && req.body.paymentReference, 200);
  const proofUrl = req.body && req.body.proofUrl ? cleanUrl(req.body.proofUrl) : '';
  if (!paymentReference && !proofUrl) throw new HttpError(400, 'Record the actual payment transaction reference or payment proof URL.');
  await mongoose.connection.transaction(async (session) => {
    const settlement = await Settlement.findOne({ _id: req.params.id, status: 'approved' }).session(session);
    if (!settlement) throw new HttpError(409, 'Approve the settlement before recording payment.');
    settlement.status = 'paid';
    settlement.paymentReference = paymentReference;
    settlement.proofUrl = proofUrl;
    settlement.paidBy = req.user._id;
    settlement.paidAt = new Date();
    await settlement.save({ session });
    await WalletTransaction.create([{
      transactionId: `${settlement.settlementNumber}-PAID`,
      seller: settlement.seller,
      orders: settlement.orders.map((line) => line.order),
      settlement: settlement._id,
      amount: -settlement.payableAmount,
      type: 'seller_settlement',
      description: `Seller payout ${paymentReference || 'with payment proof'} for ${settlement.settlementNumber}`,
      createdBy: req.user._id
    }], { session });
    await writeCodAudit(session, req, 'settlement_paid', 'Settlement', settlement._id, {
      amount: settlement.payableAmount,
      paymentReference,
      proofUrl
    });
    const orderIds = settlement.orders.map((line) => line.order);
    const orders = await Order.find({ _id: { $in: orderIds } }).session(session);
    for (const order of orders) {
      order.items.forEach((item) => {
        if (item.type === 'c2c' && String(item.seller) === String(settlement.seller)) item.commissionStatus = 'settled';
      });
      await order.save({ session });
    }
    for (const order of orders) {
      const sellers = [...new Set(order.items.filter((item) => item.type === 'c2c' && item.seller).map((item) => String(item.seller)))];
      const linkedSettlements = await Settlement.find({
        _id: { $in: order.settlementLinks.map((link) => link.settlement) }
      }).select('seller status').session(session);
      const allSellerSharesPaid = sellers.length > 0 && sellers.every((sellerId) => {
        const link = order.settlementLinks.find((entry) => String(entry.seller) === sellerId);
        const statement = link && linkedSettlements.find((entry) => String(entry._id) === String(link.settlement));
        return statement && statement.status === 'paid';
      });
      if (allSellerSharesPaid) {
        order.paymentStatus = 'settled';
        await order.save({ session });
      }
    }
  });
  const paidSettlement = await Settlement.findById(req.params.id);
  const paidSeller = await User.findById(paidSettlement.seller).select('phone').lean();
  if (paidSeller) dispatch(paidSeller.phone, `Settlement ${paidSettlement.settlementNumber} was marked paid. Amount: Rs. ${paidSettlement.payableAmount.toFixed(2)}.`);
  res.json({ settlement: paidSettlement });
}));

router.get('/cod/settings', requireOwner, asyncHandler(async (req, res) => {
  res.json({ settings: await getC2CSettings() });
}));

router.put('/cod/settings', requireOwner, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const update = {};
  if (body.commissionRate !== undefined) {
    const rate = Number(body.commissionRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new HttpError(400, 'Commission must be between 0 and 100 percent.');
    update.commissionRate = rate;
  }
  if (body.minimumPayout !== undefined) {
    const minimum = Number(body.minimumPayout);
    if (!Number.isFinite(minimum) || minimum < 0) throw new HttpError(400, 'Minimum payout must be zero or a positive amount.');
    update.minimumPayout = Number(minimum.toFixed(2));
  }
  if (body.settlementSchedule !== undefined) {
    if (!['weekly', 'biweekly', 'monthly'].includes(body.settlementSchedule)) throw new HttpError(400, 'Invalid seller settlement schedule.');
    update.settlementSchedule = body.settlementSchedule;
  }
  if (body.courierMode !== undefined) {
    if (!['platform_owned', 'seller_owned', 'hybrid'].includes(body.courierMode)) throw new HttpError(400, 'Invalid courier ownership mode.');
    update.courierMode = body.courierMode;
  }
  if (body.courierProvider !== undefined) {
    if (!['', 'leopards', 'postex', 'trax', 'other'].includes(body.courierProvider)) throw new HttpError(400, 'Invalid courier provider.');
    update.courierProvider = body.courierProvider;
  }
  const settings = await mongoose.connection.transaction(async (session) => {
    const current = await getC2CSettings(session);
    const previous = {
      commissionRate: current.commissionRate,
      minimumPayout: current.minimumPayout,
      courierMode: current.courierMode,
      courierProvider: current.courierProvider,
      settlementSchedule: current.settlementSchedule
    };
    current.set({ ...update, updatedBy: req.user._id });
    await current.save({ session });
    const next = {
      commissionRate: current.commissionRate,
      minimumPayout: current.minimumPayout,
      courierMode: current.courierMode,
      courierProvider: current.courierProvider,
      settlementSchedule: current.settlementSchedule
    };
    await writeCodAudit(session, req, 'cod_settings_updated', 'C2CSettings', current._id, { previous, next });
    return current;
  });
  res.json({ settings });
}));

router.get('/cod/audit', requireOwner, asyncHandler(async (req, res) => {
  const [entries, courierEvents] = await Promise.all([
    C2CAuditLog.find({}).sort({ createdAt: -1 }).limit(200).populate('actor', 'name email').lean(),
    CourierEvent.find({}).sort({ createdAt: -1 }).limit(200).populate('order', 'orderNumber').lean()
  ]);
  const audit = [
    ...entries,
    ...courierEvents.map((event) => ({
      eventId: `${event.provider}:${event.eventId}`,
      actor: null,
      action: `courier_${event.eventType}`,
      entityType: 'Order',
      entityId: event.order?.orderNumber || String(event.order?._id || ''),
      details: { provider: event.provider, eventId: event.eventId },
      createdAt: event.createdAt
    }))
  ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200);
  res.json({ entries: audit });
}));

router.post('/cod/sellers/:id/adjustments', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Seller not found.');
  const amount = Number(req.body && req.body.amount);
  const description = cleanText(req.body && req.body.description, 500);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000000000) throw new HttpError(400, 'Adjustment amount must be a non-zero valid amount.');
  if (!description) throw new HttpError(400, 'Describe the reason for this adjustment.');
  const seller = await User.findById(req.params.id);
  if (!seller) throw new HttpError(404, 'Seller not found.');
  const transaction = await mongoose.connection.transaction(async (session) => {
    const [created] = await WalletTransaction.create([{
      transactionId: `ADJ-${crypto.randomUUID()}`,
      seller: seller._id,
      amount: Number(amount.toFixed(2)),
      type: 'admin_adjustment',
      description,
      createdBy: req.user._id
    }], { session });
    await writeCodAudit(session, req, 'wallet_adjustment_created', 'WalletTransaction', created._id, {
      seller: seller._id,
      amount: created.amount,
      description
    });
    return created;
  });
  res.status(201).json({ transaction });
}));

/* --------------- Business ads (admin_ads.html) --------------- */

router.get('/business-ads/:id/analytics', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  const days = clampInt(req.query.days, 1, 365, 30);
  const since = new Date(Date.now() - days * 86400000);
  const events = await AdAnalyticsEvent.aggregate([
    { $match: { ad: ad._id, createdAt: { $gte: since } } },
    { $group: {
      _id: {
        kind: '$kind',
        day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }
      },
      count: { $sum: 1 }
    } },
    { $sort: { '_id.day': 1 } }
  ]);

  const byDay = {};
  events.forEach((event) => {
    const day = event._id.day;
    byDay[day] ||= { date: day, impressions: 0, clicks: 0 };
    byDay[day][event._id.kind === 'click' ? 'clicks' : 'impressions'] = event.count;
  });
  const series = Object.values(byDay);
  const impressions = ad.impressions || 0;
  const clicks = ad.clicks || 0;
  res.json({
    adId: String(ad._id),
    title: ad.title,
    windowDays: days,
    impressions,
    clicks,
    ctr: impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0,
    series
  });
}));

router.get('/business-ads/:id/documentation', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  const events = await AdAnalyticsEvent.find({ ad: ad._id })
    .sort({ createdAt: -1 }).limit(100).lean();
  const impressions = ad.impressions || 0;
  const clicks = ad.clicks || 0;

  res.json({
    documentType: 'MSUKASHA Advertisement Complete Record',
    generatedAt: new Date().toISOString(),
    advertisement: {
      id: String(ad._id),
      title: ad.title,
      description: ad.description,
      advertiser: {
        name: ad.advertiserName,
        businessName: ad.businessName,
        email: ad.email,
        phone: ad.phone,
        userId: ad.user ? String(ad.user) : null
      },
      creative: { imageUrl: ad.imageUrl, targetUrl: ad.targetUrl },
      package: ad.package,
      amount: ad.amount,
      durationDays: ad.duration,
      status: ad.status,
      rejectionReason: ad.rejectionReason,
      schedule: { startDate: ad.startDate, endDate: ad.endDate },
      payment: ad.payment,
      paymentStatus: ad.paymentStatus,
      moderation: { approvedBy: ad.approvedBy ? String(ad.approvedBy) : null, approvedAt: ad.approvedAt },
      priority: ad.priority,
      createdAt: ad.createdAt,
      updatedAt: ad.updatedAt
    },
    analytics: {
      impressions,
      clicks,
      ctr: impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0,
      eventCount: events.length,
      recentEvents: events.map((event) => ({
        kind: event.kind,
        occurredAt: event.createdAt,
        referrer: event.referrer,
        userAgent: event.userAgent
      }))
    },
    access: {
      ownerOnly: true,
      allowedRoles: ['admin'],
      publicCreativeFields: ['title', 'description', 'targetUrl', 'imageUrl', 'businessName', 'package', 'startDate', 'endDate', 'priority']
    }
  });
}));

// GET /api/admin/business-ads?status=pending&paymentStatus=...&q=...
router.get('/business-ads', requireOwner, asyncHandler(async (req, res) => {
  const q = {};
  const now = new Date();
  const status = String(req.query.status || '');
  if (['pending', 'approved', 'rejected'].includes(status)) q.status = status;
  else if (status === 'expired') Object.assign(q, { status: 'approved', endDate: { $lt: now } });
  else if (status === 'scheduled') Object.assign(q, { status: 'approved', startDate: { $gt: now } });

  const pay = String(req.query.paymentStatus || '');
  if (['unpaid', 'pending_verification', 'paid', 'rejected'].includes(pay)) q.paymentStatus = pay;
  if (PACKAGES[String(req.query.package || '')]) q.package = String(req.query.package);
  if (req.query.q) {
    const rx = new RegExp(escapeRegex(String(req.query.q).slice(0, 80)), 'i');
    q.$or = [{ title: rx }, { businessName: rx }, { email: rx }];
  }
  const ads = await BusinessAd.find(q).sort({ createdAt: -1 }).limit(500);
  res.json({ ads });
}));

// PATCH /api/admin/business-ads/:id/approve
router.patch('/business-ads/:id/approve', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  if (ad.status === 'approved') throw new HttpError(409, 'This advertisement is already approved.');

  const requirePayment = process.env.REQUIRE_PAYMENT_FOR_APPROVAL !== 'false';
  if (requirePayment && ad.paymentStatus === 'unpaid') {
    throw new HttpError(400, 'Payment has not been submitted for this advertisement yet.');
  }
  if (requirePayment && ad.paymentStatus === 'rejected') {
    throw new HttpError(400, 'The payment for this advertisement was rejected.');
  }

  // Campaign clock starts only when an administrator approves the advertisement.
  // Duration and priority are authoritative package settings, not browser input.
  const approvedAt = new Date();
  const packageConfig = PACKAGES[ad.package] || {};
  const duration = clampInt(packageConfig.duration, 1, 365, ad.duration);
  const end = new Date(approvedAt.getTime() + duration * 86400000);

  ad.set({
    status: 'approved', startDate: approvedAt, endDate: end, duration,
    priority: Number.isFinite(packageConfig.priority) ? packageConfig.priority : 0,
    approvedBy: req.user._id, approvedAt, rejectionReason: ''
  });
  // Approving after a submitted payment means the admin verified it.
  if (ad.paymentStatus === 'pending_verification') ad.paymentStatus = 'paid';
  await ad.save();
  res.json({ message: 'Advertisement approved.', ad });
}));

// PATCH /api/admin/business-ads/:id/reject
router.patch('/business-ads/:id/reject', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  ad.status = 'rejected';
  ad.rejectionReason = cleanText(req.body && req.body.reason, 500);
  await ad.save();
  res.json({ message: 'Advertisement rejected.', ad });
}));

// PATCH /api/admin/business-ads/:id/payment   { status: "paid" | "rejected", note }
router.patch('/business-ads/:id/payment', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  const status = String(req.body && req.body.status || '');
  if (!['paid', 'rejected'].includes(status)) throw new HttpError(400, 'Status must be "paid" or "rejected".');
  ad.paymentStatus = status;
  if (req.body.note) ad.payment.note = cleanText(req.body.note, 500);
  await ad.save();
  res.json({ message: 'Payment status updated.', ad });
}));

// PUT /api/admin/business-ads/:id   (edit details / status / dates)
router.put('/business-ads/:id', requireOwner, asyncHandler(async (req, res) => {
  const ad = await findAd(req.params.id);
  const b = req.body || {};
  const update = sanitizeAdInput(b, { partial: true });

  if (b.status !== undefined) {
    if (!['pending', 'approved', 'rejected', 'expired'].includes(b.status)) throw new HttpError(400, 'Invalid status.');
    update.status = b.status;
  }
  if (b.paymentStatus !== undefined) {
    if (!['unpaid', 'pending_verification', 'paid', 'rejected'].includes(b.paymentStatus)) throw new HttpError(400, 'Invalid payment status.');
    update.paymentStatus = b.paymentStatus;
  }
  if (b.startDate !== undefined) update.startDate = parseDate(b.startDate);
  if (b.endDate !== undefined) update.endDate = parseDate(b.endDate);
  if (b.duration !== undefined) update.duration = clampInt(b.duration, 1, 365, ad.duration);
  if (b.amount !== undefined) {
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, 'Invalid amount.');
    update.amount = amount;
  }
  if (update.package) update.priority = PACKAGES[update.package].priority;

  ad.set(update);
  await ad.save();
  res.json({ ad });
}));

/* ---------------- C2C product commission ledger ---------------- */
// Commission is recognized after delivery and collection reconciliation.
router.get('/c2c-commissions', requireOwner, asyncHandler(async (req, res) => {
  const [orders, settings] = await Promise.all([Order.find({
    status: 'delivered',
    paymentMethod: 'cod',
    paymentStatus: { $in: ['reconciled', 'settled'] },
    c2cCommissionTotal: { $gt: 0 }
  }).sort({ commissionRecognizedAt: -1 }).limit(1000)
    .populate('buyer', 'name email')
    .populate('items.seller', 'name email companyName'), getC2CSettings()]);

  const entries = [];
  let totalCommission = 0;
  let totalC2CSales = 0;
  orders.forEach((order) => {
    order.items.filter((item) => item.type === 'c2c' && item.commissionAmount > 0).forEach((item) => {
      const saleAmount = Number((item.price * item.qty).toFixed(2));
      totalC2CSales += saleAmount;
      totalCommission += item.commissionAmount;
      entries.push({
        orderId: String(order._id), orderNumber: order.orderNumber,
        completedAt: order.commissionRecognizedAt,
        product: item.name, quantity: item.qty, saleAmount,
        rate: item.commissionRate, commission: item.commissionAmount,
        sellerNetAmount: item.sellerNetAmount,
        seller: item.seller ? { name: item.seller.name, email: item.seller.email } : null,
        buyer: order.buyer ? { name: order.buyer.name, email: order.buyer.email } : null
      });
    });
  });
  res.json({
    policy: { rate: settings.commissionRate, basis: 'product_price', payer: 'seller', timing: 'delivered_and_collection_reconciled' },
    totalC2CSales: Number(totalC2CSales.toFixed(2)),
    totalCommission: Number(totalCommission.toFixed(2)),
    completedC2CItems: entries.length,
    entries
  });
}));

/* ---------------- C2C classified ads ---------------- */

// GET /api/admin/products?moderationStatus=pending
router.get('/products', requireOwner, asyncHandler(async (req, res) => {
  const q = {};
  const status = String(req.query.moderationStatus || '');
  if (status === 'approved') q.moderationStatus = { $in: ['approved', null] };
  else if (['pending', 'rejected'].includes(status)) q.moderationStatus = status;
  const products = await Product.find(q).sort({ createdAt: -1 }).limit(500)
    .populate('seller', 'name email companyName city');
  res.json({ products });
}));

['approve', 'reject'].forEach((action) => {
  router.patch(`/products/:id/${action}`, requireOwner, asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(404, 'Product not found.');
    const product = await Product.findById(req.params.id);
    if (!product) throw new HttpError(404, 'Product not found.');
    product.moderationStatus = action === 'approve' ? 'approved' : 'rejected';
    product.moderationNote = action === 'reject'
      ? cleanText(req.body && req.body.reason, 500)
      : '';
    await product.save();
    res.json({ product });
  }));
});

router.get('/ads', asyncHandler(async (req, res) => {
  const q = ['pending', 'approved', 'rejected'].includes(req.query.status) ? { status: req.query.status } : {};
  res.json({ ads: await Ad.find(q).sort({ createdAt: -1 }).limit(500) });
}));

['approve', 'reject'].forEach((action) => {
  router.patch(`/ads/:id/${action}`, asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(404, 'Ad not found.');
    const ad = await Ad.findById(req.params.id);
    if (!ad) throw new HttpError(404, 'Ad not found.');
    ad.status = action === 'approve' ? 'approved' : 'rejected';
    ad.rejectionReason = action === 'reject' ? cleanText(req.body && req.body.reason, 500) : '';
    await ad.save();
    res.json({ ad });
  }));
});

/* ---------------- Partnership applications ---------------- */
// Owner-only: complete partnership enquiry register with search and status management.
router.get('/partnerships', requireOwner, asyncHandler(async (req, res) => {
  const q = { type: 'partner' };
  const status = String(req.query.status || '');
  if (['new', 'in_progress', 'approved', 'rejected', 'done'].includes(status)) q.status = status;
  if (req.query.q) {
    const rx = new RegExp(escapeRegex(String(req.query.q).slice(0, 100)), 'i');
    q.$or = [{ name: rx }, { email: rx }, { phone: rx }, { 'data.company': rx }, { 'data.contact': rx }, { 'data.type': rx }];
  }
  const [submissions, counts] = await Promise.all([
    Submission.find(q).sort({ createdAt: -1 }).limit(1000)
      .populate('user', 'name email role')
      .populate('reviewedBy', 'name email')
      .lean(),
    Submission.aggregate([
      { $match: { type: 'partner' } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ])
  ]);
  const totals = { all: 0, new: 0, in_progress: 0, approved: 0, rejected: 0, done: 0 };
  counts.forEach((row) => { totals[row._id] = row.count; totals.all += row.count; });
  res.json({ submissions, totals });
}));

router.patch('/partnerships/:id', requireOwner, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Partnership application not found.');
  const submission = await Submission.findOne({ _id: req.params.id, type: 'partner' });
  if (!submission) throw new HttpError(404, 'Partnership application not found.');
  const b = req.body || {};
  if (b.status !== undefined) {
    if (!['new', 'in_progress', 'approved', 'rejected', 'done'].includes(String(b.status))) {
      throw new HttpError(400, 'Invalid partnership status.');
    }
    submission.status = String(b.status);
    submission.reviewedBy = req.user._id;
    submission.reviewedAt = new Date();
  }
  if (b.adminNotes !== undefined) submission.adminNotes = cleanText(b.adminNotes, 2000);
  await submission.save();
  await submission.populate('reviewedBy', 'name email');
  res.json({ submission });
}));

/* ---------------- Form submissions and users ---------------- */

router.get('/submissions', asyncHandler(async (req, res) => {
  if (String(req.query.type || '') === 'partner') {
    const ownerEmail = String(process.env.OWNER_EMAIL || 'majid@msukasha.com').trim().toLowerCase();
    if (String(req.user.email || '').trim().toLowerCase() !== ownerEmail) {
      throw new HttpError(403, 'Partnership records are restricted to the site owner.');
    }
  }
  const q = req.query.type ? { type: String(req.query.type) } : { type: { $ne: 'partner' } };
  res.json({ submissions: await Submission.find(q).sort({ createdAt: -1 }).limit(500) });
}));

router.get('/users', asyncHandler(async (req, res) => {
  res.json({ users: await User.find().sort({ createdAt: -1 }).limit(500) });
}));

module.exports = router;

