const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Product = require('../models/Product');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler, HttpError, cleanText, isObjectId } = require('../utils/helpers');
const { normalizeOrderItems, validateProductAvailability } = require('../utils/orderValidation');

const router = express.Router();
const METHODS = ['cod', 'jazzcash', 'easypaisa', 'bank_transfer', 'card'];
const STATUSES = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
const C2C_COMMISSION_RATE = 2;

const newOrderNumber = () => 'MS-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();

// POST /api/orders
router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const requestedItems = normalizeOrderItems(b.items);

  const ship = b.shippingAddress || b.shipping || {};
  const shipping = {
    name: cleanText(ship.name || req.user.name, 120),
    phone: cleanText(ship.phone || req.user.phone, 30),
    city: cleanText(ship.city || req.user.city, 80),
    address: cleanText(ship.address, 300)
  };
  if (!shipping.name || !shipping.phone || !shipping.address) {
    throw new HttpError(400, 'Name, phone and delivery address are required.');
  }

  let method = String(b.paymentMethod || 'cod').toLowerCase().replace(/[\s-]/g, '_');
  if (method === 'cash_on_delivery') method = 'cod';
  if (!METHODS.includes(method)) throw new HttpError(400, 'Unsupported payment method.');

  const order = await mongoose.connection.transaction(async (session) => {
    const items = [];
    for (const requested of requestedItems) {
      const doc = await Product.findOne({
        _id: requested.productId,
        status: 'active',
        moderationStatus: { $in: ['approved', null] }
      }).session(session);
      if (!doc) throw new HttpError(409, 'A selected listing is no longer available.');
      validateProductAvailability(doc, requested.qty);
      if (items.length && items[0].type !== doc.type) {
        throw new HttpError(400, 'B2B and C2C products must be placed in separate orders.');
      }

      const reserved = await Product.findOneAndUpdate({
        _id: doc._id,
        status: 'active',
        moderationStatus: { $in: ['approved', null] },
        stock: { $gte: requested.qty }
      }, { $inc: { stock: -requested.qty } }, { new: true, session });
      if (!reserved) throw new HttpError(409, 'A selected listing no longer has enough stock.');

      const isC2C = doc.type === 'c2c';
      items.push({
        product: doc._id, productKey: String(doc._id), seller: doc.seller, type: doc.type,
        name: doc.name, price: doc.price, qty: requested.qty,
        commissionRate: isC2C ? C2C_COMMISSION_RATE : 0,
        commissionStatus: isC2C ? 'pending_completion' : 'not_applicable'
      });
    }

    const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    const shippingFee = 0;
    const [createdOrder] = await Order.create([{
      orderNumber: newOrderNumber(),
      buyer: req.user._id,
      items, shipping,
      paymentMethod: method,
      subtotal, shippingFee, total: subtotal + shippingFee,
      note: cleanText(b.note, 1000)
    }], { session });
    return createdOrder;
  });
  res.status(201).json({ order, orderId: String(order._id), orderNumber: order.orderNumber });
}));

// GET /api/orders/my
router.get('/my', requireAuth, asyncHandler(async (req, res) => {
  const orders = await Order.find({ buyer: req.user._id }).sort({ createdAt: -1 }).limit(200);
  res.json({ orders });
}));

// GET /api/orders/seller  (only the seller's own line items are shown)
router.get('/seller', requireAuth, asyncHandler(async (req, res) => {
  const docs = await Order.find({ 'items.seller': req.user._id }).sort({ createdAt: -1 }).limit(200);
  const orders = docs.map((d) => {
    const o = d.toJSON();
    o.items = o.items.filter((i) => String(i.seller) === String(req.user._id));
    o.total = o.items.reduce((s, i) => s + i.price * i.qty, 0);
    return o;
  });
  res.json({ orders });
}));

// PATCH /api/orders/:id/status  (seller of an item in the order, or admin)
router.patch('/:id/status', requireAuth, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new HttpError(404, 'Order not found.');
  const status = String(req.body && req.body.status || '');
  if (!STATUSES.includes(status)) throw new HttpError(400, 'Invalid order status.');

  const order = await Order.findById(req.params.id);
  if (!order) throw new HttpError(404, 'Order not found.');
  const isSeller = order.items.some((i) => i.seller && String(i.seller) === String(req.user._id));
  if (!isSeller && req.user.role !== 'admin') throw new HttpError(403, 'You cannot update this order.');
  if (order.status === 'delivered' && status !== 'delivered') {
    throw new HttpError(409, 'A completed order cannot be moved back to an earlier status.');
  }
  if (order.status === 'cancelled' && status !== 'cancelled') {
    throw new HttpError(409, 'A cancelled order cannot be reopened.');
  }

  order.status = status;
  if (status === 'delivered' && !order.commissionRecognizedAt) {
    let commissionTotal = 0;
    order.items.forEach((item) => {
      if (item.type === 'c2c' && item.seller) {
        const lineTotal = Number((item.price * item.qty).toFixed(2));
        item.commissionRate = C2C_COMMISSION_RATE;
        item.commissionAmount = Number((lineTotal * C2C_COMMISSION_RATE / 100).toFixed(2));
        item.sellerNetAmount = Number((lineTotal - item.commissionAmount).toFixed(2));
        item.commissionStatus = 'due';
        commissionTotal += item.commissionAmount;
      }
    });
    order.c2cCommissionTotal = Number(commissionTotal.toFixed(2));
    order.commissionRecognizedAt = new Date();
  }
  await order.save();
  res.json({ order });
}));

module.exports = router;
