const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Order = require('../models/Order');
const Settlement = require('../models/Settlement');
const C2CSettings = require('../models/C2CSettings');
const C2CAuditLog = require('../models/C2CAuditLog');
const { HttpError } = require('./helpers');
const { calculateSellerPayable } = require('./codFinance');

async function createSellerSettlement(sellerId, actorId = null) {
  const seller = await User.findById(sellerId).select('settings.seller');
  if (!seller) throw new HttpError(404, 'Seller not found.');
  const payout = seller.settings?.seller || {};
  const payoutConfigured = payout.payoutMethod === 'bank_transfer'
    ? Boolean(payout.bankName && payout.bankAccountTitle && (payout.iban || payout.bankAccountNumber))
    : ['jazzcash', 'easypaisa'].includes(payout.payoutMethod)
      && Boolean(payout.walletAccountTitle && payout.walletNumber);
  if (!payoutConfigured) throw new HttpError(409, 'Seller must save valid payout details before a settlement can be generated.');
  const settings = await C2CSettings.findOneAndUpdate(
    { key: 'global' },
    { $setOnInsert: { key: 'global' } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  const settlement = await mongoose.connection.transaction(async (session) => {
    const eligible = await Order.find({
      paymentMethod: 'cod',
      status: 'delivered',
      paymentStatus: 'reconciled',
      'items.type': 'c2c',
      'items.seller': seller._id,
      settlementLinks: { $not: { $elemMatch: { seller: seller._id } } }
    }).sort({ 'paymentCollection.verifiedAt': 1 }).session(session);
    const lines = eligible.map((order) => {
      const sellerItems = order.items.filter((item) => String(item.seller) === String(seller._id) && item.type === 'c2c');
      const grossAmount = Number(sellerItems.reduce((sum, item) => sum + item.price * item.qty, 0).toFixed(2));
      const commissionAmount = Number(sellerItems.reduce((sum, item) => sum + item.commissionAmount, 0).toFixed(2));
      return {
        order: order._id,
        grossAmount,
        commissionAmount,
        payableAmount: calculateSellerPayable(grossAmount, commissionAmount)
      };
    }).filter((line) => line.payableAmount > 0);
    if (!lines.length) throw new HttpError(409, 'This seller has no reconciled, delivered C2C COD orders awaiting settlement.');
    const grossAmount = Number(lines.reduce((sum, line) => sum + line.grossAmount, 0).toFixed(2));
    const commissionAmount = Number(lines.reduce((sum, line) => sum + line.commissionAmount, 0).toFixed(2));
    const payableAmount = calculateSellerPayable(grossAmount, commissionAmount);
    if (payableAmount < settings.minimumPayout) {
      throw new HttpError(409, `Seller payable is below the configured Rs. ${settings.minimumPayout.toFixed(2)} minimum payout.`);
    }
    const [created] = await Settlement.create([{
      settlementNumber: `C2C-SET-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      seller: seller._id,
      orders: lines,
      grossAmount,
      commissionAmount,
      payableAmount,
      payoutMethod: payout.payoutMethod,
      payoutDetails: {
        bankName: payout.bankName || '',
        bankAccountTitle: payout.bankAccountTitle || '',
        bankAccountNumber: payout.bankAccountNumber || '',
        iban: payout.iban || '',
        walletAccountTitle: payout.walletAccountTitle || '',
        walletNumber: payout.walletNumber || ''
      }
    }], { session });
    for (const line of lines) {
      const claim = await Order.updateOne(
        {
          _id: line.order,
          settlementLinks: { $not: { $elemMatch: { seller: seller._id } } }
        },
        { $push: { settlementLinks: { seller: seller._id, settlement: created._id } } },
        { session }
      );
      if (claim.modifiedCount !== 1) {
        throw new HttpError(409, 'An order was claimed by another settlement. Refresh and retry.');
      }
    }
    await C2CAuditLog.create([{
      eventId: crypto.randomUUID(),
      actor: actorId,
      action: 'settlement_created',
      entityType: 'Settlement',
      entityId: String(created._id),
      details: { seller: seller._id, orderCount: lines.length, payableAmount }
    }], { session });
    return created;
  });
  return settlement;
}

module.exports = { createSellerSettlement };
