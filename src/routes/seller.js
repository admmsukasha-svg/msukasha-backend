const express = require('express');
const Product = require('../models/Product');
const Order = require('../models/Order');
const { requireAuth, requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');
const WalletTransaction = require('../models/WalletTransaction');
const Settlement = require('../models/Settlement');
const C2CSettings = require('../models/C2CSettings');
const { calculateCommission } = require('../utils/codFinance');

const router = express.Router();

// GET /api/seller/stats
router.get('/stats', requireAuth, requireRole('seller', 'admin'), asyncHandler(async (req, res) => {
  const me = String(req.user._id);
  const [products, orders] = await Promise.all([
    Product.countDocuments({ seller: req.user._id, status: 'active' }),
    Order.find({ 'items.seller': req.user._id }).select('items status').limit(5000).lean()
  ]);

  const stats = { products, orders: orders.length, pendingOrders: 0, deliveredOrders: 0, revenue: 0 };
  orders.forEach((o) => {
    if (o.status === 'pending') stats.pendingOrders++;
    if (o.status === 'delivered') stats.deliveredOrders++;
    if (o.status !== 'cancelled') {
      stats.revenue += o.items.filter((i) => String(i.seller) === me).reduce((s, i) => s + i.price * i.qty, 0);
    }
  });
  res.json({ stats });
}));

// GET /api/seller/wallet (each user can only see their own C2C wallet)
router.get('/wallet', requireAuth, asyncHandler(async (req, res) => {
  const [transactions, settlements, orders, walletTotals, settlementTotals, settings] = await Promise.all([
    WalletTransaction.find({ seller: req.user._id, status: 'posted' }).sort({ createdAt: -1 }).limit(200)
      .populate('order', 'orderNumber').populate('settlement', 'settlementNumber').lean(),
    Settlement.find({ seller: req.user._id }).select('settlementNumber payableAmount grossAmount commissionAmount status paymentReference proofUrl createdAt approvedAt paidAt').sort({ createdAt: -1 }).limit(200).lean(),
    Order.aggregate([
      { $match: { 'items.seller': req.user._id, 'items.type': 'c2c', paymentMethod: 'cod' } },
      { $unwind: '$items' },
      { $match: { 'items.seller': req.user._id, 'items.type': 'c2c' } },
      { $group: {
        _id: '$_id',
        status: { $first: '$status' },
        paymentStatus: { $first: '$paymentStatus' },
        saleAmount: { $sum: { $multiply: ['$items.price', '$items.qty'] } }
      } }
    ]),
    WalletTransaction.aggregate([
      { $match: { seller: req.user._id, status: 'posted' } },
      { $group: { _id: '$type', amount: { $sum: '$amount' } } }
    ]),
    Settlement.aggregate([
      { $match: { seller: req.user._id } },
      { $group: {
        _id: null,
        pendingAmount: { $sum: { $cond: [{ $in: ['$status', ['pending', 'approved']] }, '$payableAmount', 0] } }
      } }
    ]),
    C2CSettings.findOne({ key: 'global' }).lean()
  ]);
  const totalSales = orders.reduce((sum, order) => (
    order.status === 'delivered' && ['reconciled', 'settled', 'paid'].includes(order.paymentStatus)
      ? sum + order.saleAmount
      : sum
  ), 0);
  const totalCODSales = orders.reduce((sum, order) => (
    !['cancelled', 'returned'].includes(order.status)
      ? sum + order.saleAmount
      : sum
  ), 0);
  const pendingCommission = orders.reduce((sum, order) => (
    order.status === 'delivered' && ['pending', 'collected'].includes(order.paymentStatus)
      ? sum + calculateCommission(order.saleAmount, settings?.commissionRate ?? 2)
      : sum
  ), 0);
  const totalsByType = new Map(walletTotals.map((row) => [row._id, row.amount]));
  const commissions = -(totalsByType.get('platform_commission_deduction') || 0)
    - (totalsByType.get('commission_reversal') || 0);
  const ledgerBalance = walletTotals.reduce((sum, row) => sum + row.amount, 0);
  const pendingSettlement = settlementTotals[0]?.pendingAmount || 0;
  const paidAmount = -(totalsByType.get('seller_settlement') || 0);
  const format = (amount) => Number(amount.toFixed(2));
  res.json({
    stats: {
      totalSales: format(totalSales),
      totalCODSales: format(totalCODSales),
      totalCommission: format(Math.max(0, commissions)),
      pendingCommission: format(pendingCommission),
      availableBalance: format(ledgerBalance - pendingSettlement),
      pendingSettlement: format(pendingSettlement),
      paidAmount: format(paidAmount),
      returnedOrders: orders.filter((order) => order.status === 'returned').length
    },
    payoutDetails: req.user.settings?.seller || {},
    transactions,
    settlements
  });
}));

module.exports = router;
