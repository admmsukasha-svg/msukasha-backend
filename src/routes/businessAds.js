const express = require('express');
const crypto = require('crypto');
const BusinessAd = require('../models/BusinessAd');
const AdAnalyticsEvent = require('../models/AdAnalyticsEvent');
const { PACKAGES } = require('../config/packages');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { sanitizeAdInput } = require('../utils/adFields');
const { asyncHandler, HttpError, cleanText, isObjectId } = require('../utils/helpers');

const router = express.Router();
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Public payment instructions only. Configure real receiving account details in Vercel env.
router.get('/payment-methods', asyncHandler(async (req, res) => {
  const env = process.env;
  res.set('Cache-Control', 'no-store');
  res.json({
    methods: {
      bank_transfer: {
        label: 'Bank Transfer',
        accountTitle: env.BANK_ACCOUNT_TITLE || '',
        bankName: env.BANK_NAME || '',
        accountNumber: env.BANK_ACCOUNT_NUMBER || '',
        iban: env.BANK_IBAN || '',
        configured: !!(env.BANK_ACCOUNT_NUMBER || env.BANK_IBAN)
      },
      jazzcash: {
        label: 'JazzCash',
        accountTitle: env.JAZZCASH_ACCOUNT_TITLE || '',
        accountNumber: env.JAZZCASH_ACCOUNT_NUMBER || '',
        configured: !!env.JAZZCASH_ACCOUNT_NUMBER
      },
      easypaisa: {
        label: 'Easypaisa',
        accountTitle: env.EASYPAISA_ACCOUNT_TITLE || '',
        accountNumber: env.EASYPAISA_ACCOUNT_NUMBER || '',
        configured: !!env.EASYPAISA_ACCOUNT_NUMBER
      }
    }
  });
}));

function validImageContent(buffer, contentType) {
  if (contentType === 'image/jpeg') return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (contentType === 'image/png') return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === 'image/webp') return buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

// Fields visitors may see. Contact details and payment data are never public.
const PUBLIC_FIELDS = 'title description targetUrl imageUrl businessName package startDate endDate priority';

function liveQuery(extra = {}) {
  const now = new Date();
  return { status: 'approved', startDate: { $lte: now }, endDate: { $gte: now }, ...extra };
}

const sameOwner = (ad, user) =>
  !!user && ((ad.user && String(ad.user) === String(user._id)) || ad.email === user.email);

async function loadOwned(req) {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Advertisement not found.');
  const ad = await BusinessAd.findById(req.params.id);
  if (!ad) throw new HttpError(404, 'Advertisement not found.');
  if (!sameOwner(ad, req.user) && req.user.role !== 'admin') {
    throw new HttpError(403, 'This is not your advertisement.');
  }
  return ad;
}

// Trial state is persisted on the authenticated account; it can only be claimed once.
router.post('/trial/activate', requireAuth, asyncHandler(async (req, res) => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const user = await require('../models/User').findOneAndUpdate(
    { _id: req.user._id, 'advertisingTrial.claimed': { $ne: true } },
    { $set: {
      'advertisingTrial.claimed': true,
      'advertisingTrial.activatedAt': now,
      'advertisingTrial.expiresAt': expiresAt,
      'advertisingTrial.adsUsed': 0
    } },
    { new: true }
  );
  if (!user) throw new HttpError(409, 'The Free Trial has already been claimed on this account.');
  res.status(201).json({ trial: trialSummary(user), message: 'Your 7-day Free Trial is active.' });
}));

function trialSummary(user) {
  const t = user.advertisingTrial || {};
  const now = new Date();
  const active = !!(t.claimed && t.activatedAt && t.expiresAt && now < t.expiresAt);
  const used = Number(t.adsUsed) || 0;
  return {
    status: !t.claimed ? 'not_activated' : active ? (used >= 3 ? 'limit_reached' : 'active') : 'expired',
    activatedAt: t.activatedAt || null,
    expiresAt: t.expiresAt || null,
    totalAllowedAds: 3,
    usedAds: used,
    remainingAds: active ? Math.max(0, 3 - used) : 0,
    eligible: !t.claimed,
    active
  };
}

// GET /api/business-ads/trial (account dashboard)
router.get('/trial', requireAuth, asyncHandler(async (req, res) => {
  const user = await require('../models/User').findById(req.user._id);
  res.json({ trial: trialSummary(user) });
}));

// POST /api/business-ads   (advertise.html; logged-in or guest)
router.post('/', optionalAuth, asyncHandler(async (req, res) => {
  const input = sanitizeAdInput(req.body);
  const pkg = PACKAGES[input.package];

  if (input.package === 'trial') {
    if (!req.user) throw new HttpError(401, 'Please log in to use the Free Trial.');
    const User = require('../models/User');
    const now = new Date();
    const claimed = await User.findOneAndUpdate(
      { _id: req.user._id, 'advertisingTrial.claimed': true,
        'advertisingTrial.expiresAt': { $gt: now },
        'advertisingTrial.adsUsed': { $lt: 3 } },
      { $inc: { 'advertisingTrial.adsUsed': 1 } },
      { new: true }
    );
    if (!claimed) {
      const fresh = await User.findById(req.user._id).select('advertisingTrial');
      const state = trialSummary(fresh);
      if (!fresh.advertisingTrial || !fresh.advertisingTrial.claimed) throw new HttpError(403, 'Activate your Free Trial before submitting an advertisement.');
      if (state.status === 'expired') throw new HttpError(403, 'Your Free Trial has expired. Please upgrade to a paid package.');
      throw new HttpError(403, 'Your Free Trial advertisement limit of 3 has been reached. Please upgrade to a paid package.');
    }
    try {
      const ad = await BusinessAd.create({
        ...input, user: req.user._id, status: 'pending',
        paymentStatus: 'paid', amount: 0, duration: 7
      });
      return res.status(201).json({
        message: 'Your trial advertisement was submitted for review.',
        adId: String(ad._id), packageName: pkg.name, amount: 0, duration: 7, ad,
        trial: trialSummary(claimed)
      });
    } catch (error) {
      await User.updateOne({ _id: req.user._id, 'advertisingTrial.adsUsed': { $gt: 0 } }, { $inc: { 'advertisingTrial.adsUsed': -1 } });
      throw error;
    }
  }

  const ad = await BusinessAd.create({
    ...input,
    user: req.user ? req.user._id : undefined, // taken from the token, never from the request body
    status: 'pending',
    paymentStatus: 'unpaid',
    amount: pkg.price,
    duration: pkg.duration
  });

  res.status(201).json({
    message: 'Your advertisement was submitted.',
    adId: String(ad._id),
    packageName: pkg.name,
    amount: ad.amount,
    duration: ad.duration,
    ad
  });
}));

// GET /api/business-ads/active   (homepage)
router.get('/active', asyncHandler(async (req, res) => {
  const ads = await BusinessAd.find(liveQuery()).select(PUBLIC_FIELDS + ' hasUploadedImage').sort({ priority: -1, approvedAt: -1 }).limit(20);
  res.json({ ads: ads.map((ad) => {
    const item = ad.toJSON();
    const id = String(ad._id);
    return {
      ...item,
      id,
      headline: ad.title,
      sub: ad.description,
      tag: ad.businessName,
      link: ad.targetUrl,
      cta: 'Learn more',
      imageUrl: ad.hasUploadedImage ? `/api/business-ads/${id}/image` : ad.imageUrl
    };
  }) });
}));

// PUT /api/business-ads/:id/image (advertiser-owned banner image; max 2 MB)
router.put('/:id/image', requireAuth, express.raw({ type: Array.from(IMAGE_TYPES), limit: '2mb' }), asyncHandler(async (req, res) => {
  const ad = await loadOwned(req);
  if (ad.status !== 'pending') throw new HttpError(409, 'Only pending advertisements can have their image changed.');
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.has(contentType) || !Buffer.isBuffer(req.body) || !validImageContent(req.body, contentType)) {
    throw new HttpError(400, 'Upload a valid JPEG, PNG, or WebP image.');
  }
  ad.uploadedImage = req.body;
  ad.uploadedImageType = contentType;
  ad.hasUploadedImage = true;
  await ad.save();
  res.json({ message: 'Advertisement image uploaded.', imageUrl: `/api/business-ads/${ad.id}/image` });
}));

// GET /api/business-ads/:id/image (public for approved ads; owner/admin for pending ads)
router.get('/:id/image', optionalAuth, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Advertisement image not found.');
  const ad = await BusinessAd.findById(req.params.id).select('+uploadedImage +uploadedImageType');
  if (!ad || !ad.uploadedImage) throw new HttpError(404, 'Advertisement image not found.');
  const privileged = sameOwner(ad, req.user) || (req.user && req.user.role === 'admin');
  const live = ad.status === 'approved' && ad.startDate <= new Date() && ad.endDate >= new Date();
  if (!privileged && !live) throw new HttpError(404, 'Advertisement image not found.');
  res.set('Cache-Control', 'public, max-age=86400');
  res.type(ad.uploadedImageType);
  res.send(ad.uploadedImage);
}));

// GET /api/business-ads/analytics (public summary for live ads; no personal data)
router.get('/analytics', asyncHandler(async (req, res) => {
  const ads = await BusinessAd.find(liveQuery())
    .select('title businessName package impressions clicks')
    .sort({ priority: -1, approvedAt: -1 })
    .limit(50)
    .lean();
  const ids = ads.map((ad) => ad._id);
  const since = new Date(Date.now() - 30 * 86400000);
  const eventRows = ids.length ? await AdAnalyticsEvent.aggregate([
    { $match: { ad: { $in: ids }, createdAt: { $gte: since } } },
    { $group: {
      _id: {
        ad: '$ad',
        kind: '$kind',
        day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }
      },
      count: { $sum: 1 }
    } },
    { $sort: { '_id.day': 1 } }
  ]) : [];

  const seriesByAd = new Map();
  eventRows.forEach((row) => {
    const id = String(row._id.ad);
    if (!seriesByAd.has(id)) seriesByAd.set(id, new Map());
    const byDay = seriesByAd.get(id);
    if (!byDay.has(row._id.day)) byDay.set(row._id.day, { date: row._id.day, impressions: 0, clicks: 0 });
    byDay.get(row._id.day)[row._id.kind === 'click' ? 'clicks' : 'impressions'] = row.count;
  });

  const results = ads.map((ad) => {
    const impressions = Number(ad.impressions) || 0;
    const clicks = Number(ad.clicks) || 0;
    return {
      id: String(ad._id),
      title: ad.title,
      businessName: ad.businessName,
      package: ad.package,
      impressions,
      clicks,
      ctr: impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0,
      last30Days: Array.from((seriesByAd.get(String(ad._id)) || new Map()).values())
    };
  });
  const impressions = results.reduce((sum, ad) => sum + ad.impressions, 0);
  const clicks = results.reduce((sum, ad) => sum + ad.clicks, 0);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    windowDays: 30,
    activeAds: results.length,
    impressions,
    clicks,
    ctr: impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0,
    ads: results
  });
}));

// GET /api/business-ads?package=premium   (public, live ads only)
router.get('/', asyncHandler(async (req, res) => {
  const extra = {};
  if (PACKAGES[String(req.query.package || '')]) extra.package = String(req.query.package);
  const ads = await BusinessAd.find(liveQuery(extra)).select(PUBLIC_FIELDS).sort({ priority: -1, approvedAt: -1 }).limit(50);
  res.json({ ads });
}));

// GET /api/business-ads/my
router.get('/my', requireAuth, asyncHandler(async (req, res) => {
  const ads = await BusinessAd.find({ $or: [{ user: req.user._id }, { email: req.user.email }] })
    .sort({ createdAt: -1 }).limit(200);
  res.json({ ads });
}));

// GET /api/business-ads/:id
router.get('/:id', optionalAuth, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Advertisement not found.');
  const ad = await BusinessAd.findById(req.params.id);
  if (!ad) throw new HttpError(404, 'Advertisement not found.');

  const privileged = sameOwner(ad, req.user) || (req.user && req.user.role === 'admin');
  if (privileged) return res.json(ad);

  const now = new Date();
  const live = ad.status === 'approved' && ad.startDate <= now && ad.endDate >= now;
  if (!live) throw new HttpError(404, 'Advertisement not found.');
  res.json(await BusinessAd.findById(ad._id).select(PUBLIC_FIELDS));
}));

// PUT /api/business-ads/:id   (owner, only while pending)
router.put('/:id', requireAuth, asyncHandler(async (req, res) => {
  const ad = await loadOwned(req);
  if (ad.status !== 'pending') throw new HttpError(409, 'Only pending advertisements can be edited.');

  const input = sanitizeAdInput(req.body, { partial: true });
  if (input.package && input.package !== ad.package) {
    if (input.package === 'trial' || ad.package === 'trial') {
      throw new HttpError(409, 'The Free Trial package cannot be added or changed after an advertisement is submitted.');
    }
    if (ad.paymentStatus !== 'unpaid') throw new HttpError(409, 'The package cannot be changed after payment was submitted.');
    ad.amount = PACKAGES[input.package].price;
    ad.duration = PACKAGES[input.package].duration;
  }
  ad.set(input);
  await ad.save();
  res.json({ ad });
}));

// DELETE /api/business-ads/:id   (owner; approved ads can only be removed by admin)
router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
  const ad = await loadOwned(req);
  if (ad.status === 'approved' && req.user.role !== 'admin') {
    throw new HttpError(409, 'A live advertisement can only be removed by MSUKASHA admin.');
  }
  await ad.deleteOne();
  res.json({ message: 'Advertisement deleted.' });
}));

// POST /api/business-ads/:id/payment   (payment.html)
router.post('/:id/payment', requireAuth, asyncHandler(async (req, res) => {
  const ad = await loadOwned(req);
  const b = req.body || {};

  if (ad.paymentStatus === 'paid') throw new HttpError(409, 'This advertisement is already paid.');
  if (ad.status === 'rejected') throw new HttpError(409, 'This advertisement was rejected.');

  const method = String(b.paymentMethod || '').toLowerCase();
  if (!['bank_transfer', 'jazzcash', 'easypaisa'].includes(method)) {
    throw new HttpError(400, 'Select Bank Transfer, JazzCash, or Easypaisa.');
  }
  const configured = method === 'bank_transfer'
    ? !!(process.env.BANK_ACCOUNT_NUMBER || process.env.BANK_IBAN)
    : method === 'jazzcash'
      ? !!process.env.JAZZCASH_ACCOUNT_NUMBER
      : !!process.env.EASYPAISA_ACCOUNT_NUMBER;
  if (!configured) throw new HttpError(503, 'This payment method is not configured yet. Please contact MSUKASHA support.');

  const transactionId = cleanText(b.transactionId, 80);
  if (!transactionId) throw new HttpError(400, 'Please enter the transaction / reference ID of your transfer.');
  const reused = await BusinessAd.exists({ _id: { $ne: ad._id }, 'payment.transactionId': transactionId });
  if (reused) throw new HttpError(409, 'This transaction ID was already used for another advertisement.');

  ad.payment = {
    method,
    payerName: cleanText(b.payerName, 120),
    payerEmail: cleanText(b.payerEmail, 254).toLowerCase(),
    transactionId,
    note: cleanText(b.paymentNote, 500),
    submittedAt: new Date()
  };
  ad.paymentStatus = 'pending_verification';
  await ad.save();

  res.json({ message: 'Payment submitted for verification.', paymentStatus: ad.paymentStatus, ad });
}));

// POST /api/business-ads/:id/impression  and  /click   (public counters)
['impression', 'click'].forEach((kind) => {
  router.post(`/:id/${kind}`, asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(404, 'Advertisement not found.');
    const field = kind === 'click' ? 'clicks' : 'impressions';
    const ad = await BusinessAd.findOne(liveQuery({ _id: req.params.id })).select('_id');
    if (!ad) throw new HttpError(404, 'Advertisement not found.');

    const sessionKey = crypto.createHash('sha256').update([
      req.ip || '',
      req.get('user-agent') || '',
      req.get('x-session-id') || ''
    ].join('|')).digest('hex').slice(0, 64);
    const windowMs = kind === 'impression' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const recent = await AdAnalyticsEvent.findOne({
      ad: ad._id,
      kind,
      sessionKey,
      createdAt: { $gte: new Date(Date.now() - windowMs) }
    }).select('_id');

    if (!recent) {
      await Promise.all([
        AdAnalyticsEvent.create({
          ad: ad._id,
          kind,
          sessionKey,
          referrer: cleanText(req.get('referer') || '', 500),
          userAgent: cleanText(req.get('user-agent') || '', 300)
        }),
        BusinessAd.updateOne({ _id: ad._id }, { $inc: { [field]: 1 } })
      ]);
      return res.json({ ok: true, counted: true });
    }
    res.json({ ok: true, counted: false });
  }));
});

module.exports = router;
