const express = require('express');
const BusinessAd = require('../models/BusinessAd');
const Ad = require('../models/Ad');
const Product = require('../models/Product');
const Submission = require('../models/Submission');
const User = require('../models/User');
const AdAnalyticsEvent = require('../models/AdAnalyticsEvent');
const { PACKAGES } = require('../config/packages');
const { requireAuth, requireRole } = require('../middleware/auth');
const { sanitizeAdInput } = require('../utils/adFields');
const {
  asyncHandler, HttpError, cleanText, escapeRegex, clampInt, isObjectId, parseDate
} = require('../utils/helpers');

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
// Commission is recognized only when a C2C order is marked delivered.
router.get('/c2c-commissions', requireOwner, asyncHandler(async (req, res) => {
  const orders = await require('../models/Order').find({
    status: 'delivered', c2cCommissionTotal: { $gt: 0 }
  }).sort({ commissionRecognizedAt: -1 }).limit(1000)
    .populate('buyer', 'name email')
    .populate('items.seller', 'name email companyName');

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
    policy: { rate: 2, payer: 'seller', timing: 'completed_order_delivery' },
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

/* ---------------- Form submissions and users ---------------- */

router.get('/submissions', asyncHandler(async (req, res) => {
  const q = req.query.type ? { type: String(req.query.type) } : {};
  res.json({ submissions: await Submission.find(q).sort({ createdAt: -1 }).limit(500) });
}));

router.get('/users', asyncHandler(async (req, res) => {
  res.json({ users: await User.find().sort({ createdAt: -1 }).limit(500) });
}));

module.exports = router;
