const crypto = require('crypto');
const express = require('express');
const Order = require('../models/Order');
const CourierEvent = require('../models/CourierEvent');
const C2CSettings = require('../models/C2CSettings');
const { asyncHandler, HttpError, cleanText } = require('../utils/helpers');
const { reverseOrderFinancials } = require('../utils/codLedger');
const { dispatch, notifyBuyer } = require('../utils/orderNotifications');
const mongoose = require('mongoose');

const router = express.Router();
const PROVIDERS = new Set(['leopards', 'postex', 'trax', 'other']);
const STATUS_MAP = new Set(['shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned']);

function validSignature(rawBody, signature, secret) {
  const provided = String(signature || '').replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f\d]{64}$/.test(provided)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(provided, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

router.post('/:provider', asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  if (!PROVIDERS.has(provider)) throw new HttpError(404, 'Unsupported courier provider.');
  const settings = await C2CSettings.findOne({ key: 'global' }).lean();
  if (!settings || settings.courierProvider !== provider) {
    throw new HttpError(503, 'This courier provider is not configured for webhooks.');
  }
  const secretName = `COURIER_WEBHOOK_SECRET_${provider.toUpperCase()}`;
  const secret = process.env[secretName];
  if (!secret) throw new HttpError(503, 'Courier webhook signing secret is not configured.');
  if (!Buffer.isBuffer(req.rawBody) || !validSignature(req.rawBody, req.headers['x-courier-signature'], secret)) {
    throw new HttpError(401, 'Invalid courier webhook signature.');
  }

  const body = req.body || {};
  const eventId = cleanText(req.headers['x-courier-event-id'] || body.eventId, 200);
  const trackingNumber = cleanText(body.trackingNumber, 120);
  const eventType = cleanText(body.status, 60).toLowerCase().replace(/[\s-]/g, '_');
  if (!eventId || !trackingNumber || !STATUS_MAP.has(eventType)) {
    throw new HttpError(400, 'Courier webhook requires an event ID, tracking number, and supported delivery status.');
  }

  const existing = await CourierEvent.findOne({ provider, eventId });
  if (existing) return res.json({ accepted: true, duplicate: true });
  const order = await Order.findOne({
    paymentMethod: 'cod',
    'items.type': 'c2c',
    'shipment.trackingNumber': trackingNumber
  });
  if (!order) throw new HttpError(404, 'No C2C COD order matches this tracking number.');

  const payloadHash = crypto.createHash('sha256').update(req.rawBody).digest('hex');
  try {
    await mongoose.connection.transaction(async (session) => {
      const current = await Order.findById(order._id).session(session);
      if (!current || current.paymentMethod !== 'cod' || !current.items.some((item) => item.type === 'c2c')) {
        throw new HttpError(404, 'C2C COD order not found.');
      }
      await CourierEvent.create([{
        provider, eventId, order: current._id, payloadHash, eventType
      }], { session });

      if (current.status === 'returned' || current.status === 'cancelled') {
        throw new HttpError(409, 'This order is already closed.');
      }
      if (current.status === 'delivered' && !['delivered', 'returned'].includes(eventType)) {
        throw new HttpError(409, 'A delivered order cannot be moved back to an earlier courier status.');
      }
      if (eventType === 'returned') {
        await reverseOrderFinancials(current, null, session);
        current.status = 'returned';
        if (current.paymentStatus === 'pending') current.paymentStatus = 'failed';
      } else {
        current.status = eventType;
        if (eventType === 'delivered' && body.collected === true
          && !['reconciled', 'settled', 'paid', 'refunded'].includes(current.paymentStatus)) {
          const amount = Number(body.collectedAmount);
          if (!Number.isFinite(amount) || amount < current.subtotal || amount > current.total) {
            throw new HttpError(400, 'Courier collection amount does not match the order.');
          }
          current.paymentStatus = 'collected';
          current.paymentCollection.amount = Number(amount.toFixed(2));
          current.paymentCollection.source = 'courier';
          current.paymentCollection.reference = cleanText(body.collectionReference || eventId, 200);
          current.paymentCollection.verifiedAt = null;
          current.paymentCollection.verifiedBy = null;
        }
      }
      await current.save({ session });
    });
  } catch (error) {
    if (error && error.code === 11000) {
      const duplicate = await CourierEvent.findOne({ provider, eventId });
      if (duplicate) return res.json({ accepted: true, duplicate: true });
    }
    throw error;
  }
  const updatedOrder = await Order.findById(order._id);
  notifyBuyer(updatedOrder, `Courier update for order ${updatedOrder.orderNumber}: ${eventType.replaceAll('_', ' ')}.`)
    .catch((error) => console.error('Buyer courier notification lookup failed:', error.message));
  if (eventType === 'delivered' && !['reconciled', 'settled', 'paid'].includes(updatedOrder.paymentStatus)) {
    dispatch(process.env.ADMIN_NOTIFICATION_PHONE, `Courier reports delivery for C2C COD order ${updatedOrder.orderNumber}. Collection still requires admin reconciliation.`);
  }
  res.json({ accepted: true, duplicate: false, financialStatus: 'admin_reconciliation_required' });
}));

module.exports = router;
