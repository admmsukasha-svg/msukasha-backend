const mongoose = require('mongoose');
const applyJSON = require('./_json');

const settlementLinkSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  settlement: { type: mongoose.Schema.Types.ObjectId, ref: 'Settlement', required: true }
}, { _id: false });

const itemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  productKey: { type: String, default: '' },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  type: { type: String, enum: ['b2b', 'c2c', ''], default: '' },
  commissionRate: { type: Number, default: 0, min: 0, max: 100 },
  commissionAmount: { type: Number, default: 0, min: 0 },
  sellerNetAmount: { type: Number, default: 0, min: 0 },
  commissionStatus: { type: String, enum: ['not_applicable', 'pending_completion', 'due', 'settled', 'reversed'], default: 'not_applicable' },
  name: { type: String, required: true, maxlength: 200 },
  price: { type: Number, required: true, min: 0 },
  qty: { type: Number, required: true, min: 1, max: 9999 }
}, { _id: false });

const schema = new mongoose.Schema({
  orderNumber: { type: String, unique: true, index: true },
  buyer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  items: { type: [itemSchema], validate: (v) => v.length > 0 },
  shipping: {
    name: { type: String, default: '' },
    phone: { type: String, default: '' },
    city: { type: String, default: '' },
    address: { type: String, default: '' }
  },
  // Card numbers are never collected or stored here. Use a payment gateway for cards.
  paymentMethod: { type: String, enum: ['cod', 'jazzcash', 'easypaisa', 'bank_transfer', 'card'], default: 'cod' },
  paymentStatus: { type: String, enum: ['pending', 'collected', 'reconciled', 'settled', 'paid', 'failed', 'refunded'], default: 'pending', index: true },
  paymentCollection: {
    amount: { type: Number, default: 0, min: 0 },
    source: { type: String, enum: ['', 'manual', 'courier'], default: '' },
    reference: { type: String, default: '', maxlength: 200 },
    proofUrl: { type: String, default: '', maxlength: 2000 },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    verifiedAt: { type: Date, default: null }
  },
  shipment: {
    courier: { type: String, default: '', maxlength: 80 },
    trackingNumber: { type: String, default: '', maxlength: 120 },
    trackingUrl: { type: String, default: '', maxlength: 2000 }
  },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled'],
    default: 'pending',
    index: true
  },
  settlementLinks: { type: [settlementLinkSchema], default: [] },
  subtotal: { type: Number, required: true, min: 0 },
  shippingFee: { type: Number, default: 0, min: 0 },
  total: { type: Number, required: true, min: 0 },
  c2cCommissionTotal: { type: Number, default: 0, min: 0 },
  commissionRecognizedAt: { type: Date, default: null },
  note: { type: String, default: '', maxlength: 1000 }
}, { timestamps: true });

applyJSON(schema);
module.exports = mongoose.models.Order || mongoose.model('Order', schema);
