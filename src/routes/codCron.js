const crypto = require('crypto');
const express = require('express');
const Order = require('../models/Order');
const C2CSettings = require('../models/C2CSettings');
const { asyncHandler, HttpError } = require('../utils/helpers');
const { createSellerSettlement } = require('../utils/codSettlements');
const { isScheduleDue } = require('../utils/settlementSchedule');
const { dispatch } = require('../utils/orderNotifications');

const router = express.Router();

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!secret || !supplied) return false;
  const expectedBuffer = Buffer.from(secret);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

router.get('/weekly-settlements', asyncHandler(async (req, res) => {
  if (!authorized(req)) throw new HttpError(401, 'Invalid scheduled task authorization.');
  const settings = await C2CSettings.findOne({ key: 'global' }).lean();
  if (settings && !isScheduleDue(settings.settlementSchedule)) {
    return res.json({ created: 0, skipped: 0, message: 'This is not a scheduled settlement run for the configured payout cycle.' });
  }
  const sellers = await Order.aggregate([
    { $match: { paymentMethod: 'cod', status: 'delivered', paymentStatus: 'reconciled', 'items.type': 'c2c' } },
    { $unwind: '$items' },
    { $match: { 'items.type': 'c2c', 'items.seller': { $ne: null } } },
    { $group: { _id: '$items.seller' } }
  ]);
  const created = [];
  const skipped = [];
  for (const row of sellers) {
    try {
      const settlement = await createSellerSettlement(row._id);
      created.push(settlement.settlementNumber);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        skipped.push({ sellerId: String(row._id), reason: error.message });
      } else {
        throw error;
      }
    }
  }
  if (created.length) {
    dispatch(process.env.ADMIN_NOTIFICATION_PHONE, `${created.length} C2C COD seller settlement statement(s) require admin review.`);
  }
  res.json({ created: created.length, skipped: skipped.length, settlementNumbers: created, skippedSellers: skipped });
}));

module.exports = router;
