const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler, HttpError, cleanText, cleanUrl, isObjectId } = require('../utils/helpers');
const { normalizeOrderItems, resolvePaymentMethod, validateProductAvailability } = require('../utils/orderValidation');
const { recognizeC2CCommission, reverseOrderFinancials } = require('../utils/codLedger');
const { restoreOrderStock } = require('../utils/orderInventory');
const { dispatch, notifyBuyer } = require('../utils/orderNotifications');
const C2CAuditLog = require('../models/C2CAuditLog');

const router = express.Router();
const STATUSES = ['pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled'];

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

  let method;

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
      method = resolvePaymentMethod(doc.type, b.paymentMethod);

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
        commissionRate: isC2C ? 2 : 0,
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
  dispatch(req.user.phone, `Your msukasha order ${order.orderNumber} has been placed. Payment status is pending. COD collection, when selected, is confirmed only after delivery and reconciliation.`);
  if (method === 'cod') {
    const sellerIds = [...new Set(order.items.filter((item) => item.seller).map((item) => String(item.seller)))];
    User.find({ _id: { $in: sellerIds } }).select('phone').lean()
      .then((sellers) => sellers.forEach((seller) => dispatch(seller.phone, `New C2C COD order ${order.orderNumber} is waiting for processing.`)))
      .catch((error) => console.error('Seller order notification lookup failed:', error.message));
    dispatch(process.env.ADMIN_NOTIFICATION_PHONE, `New C2C COD order ${order.orderNumber} requires processing.`);
  }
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
  if (order.status === 'delivered' && !['delivered', 'returned'].includes(status)) {
    throw new HttpError(409, 'A delivered order can only be marked returned.');
  }
  if (order.status === 'cancelled' && status !== 'cancelled') {
    throw new HttpError(409, 'A cancelled order cannot be reopened.');
  }

  if (['delivered', 'returned'].includes(status) && req.user.role !== 'admin'
    && order.items.some((item) => item.type === 'c2c')) {
    throw new HttpError(403, 'Only an administrator can confirm C2C delivery or return status.');
  }
  const isAdmin = req.user.role === 'admin';
  if (!isAdmin && status === 'cancelled' && !['pending', 'confirmed'].includes(order.status)) {
    throw new HttpError(409, 'Only pending or confirmed orders can be cancelled by a seller.');
  }

  await mongoose.connection.transaction(async (session) => {
    const current = await Order.findById(order._id).session(session);
    if (!current) throw new HttpError(404, 'Order not found.');
    if (current.status === 'cancelled' || current.status === 'returned') {
      throw new HttpError(409, 'This order can no longer be updated.');
    }
    if (current.status === 'delivered' && !['delivered', 'returned'].includes(status)) {
      throw new HttpError(409, 'A delivered order can only be marked returned.');
    }
    if (!isAdmin && status === 'cancelled' && !['pending', 'confirmed'].includes(current.status)) {
      throw new HttpError(409, 'Only pending or confirmed orders can be cancelled by a seller.');
    }
    if (status === 'returned') await reverseOrderFinancials(current, req.user._id, session);
    if (status === 'cancelled') await restoreOrderStock(current, session);
    const previousStatus = current.status;
    current.status = status;
    if (status === 'cancelled' && current.paymentStatus === 'pending') current.paymentStatus = 'failed';
    if (status === 'shipped' || status === 'out_for_delivery') {
      const shipment = req.body && req.body.shipment || {};
      if (shipment.courier !== undefined) current.shipment.courier = cleanText(shipment.courier, 80);
      if (shipment.trackingNumber !== undefined) current.shipment.trackingNumber = cleanText(shipment.trackingNumber, 120);
      if (shipment.trackingUrl !== undefined) current.shipment.trackingUrl = cleanUrl(shipment.trackingUrl);
    }
    await current.save({ session });
    if (current.items.some((item) => item.type === 'c2c')) {
      await C2CAuditLog.create([{
        eventId: crypto.randomUUID(),
        actor: req.user._id,
        action: 'order_status_changed',
        entityType: 'Order',
        entityId: String(current._id),
        details: { from: previousStatus, to: status }
      }], { session });
    }
  });
  const updatedOrder = await Order.findById(order._id);
  if (['shipped', 'out_for_delivery', 'delivered', 'returned', 'cancelled'].includes(status)) {
    notifyBuyer(updatedOrder, `Order ${updatedOrder.orderNumber} status: ${status.replaceAll('_', ' ')}.`)
      .catch((error) => console.error('Buyer order notification lookup failed:', error.message));
  }
  res.json({ order: updatedOrder });
}));

module.exports = router;
