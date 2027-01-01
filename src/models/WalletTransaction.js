const mongoose = require('mongoose');
const applyJSON = require('./_json');

const schema = new mongoose.Schema({
  transactionId: { type: String, required: true, unique: true, index: true },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
  orders: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
  settlement: { type: mongoose.Schema.Types.ObjectId, ref: 'Settlement', default: null },
  amount: { type: Number, required: true },
  type: {
    type: String,
    enum: [
      'cod_order_credit', 'platform_commission_deduction', 'seller_settlement',
      'refund_adjustment', 'return_adjustment', 'commission_reversal', 'admin_adjustment'
    ],
    required: true
  },
  status: { type: String, enum: ['posted', 'reversed'], default: 'posted', index: true },
  description: { type: String, required: true, maxlength: 500 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

schema.index(
  { order: 1, seller: 1, type: 1 },
  { unique: true, partialFilterExpression: { order: { $type: 'objectId' } } }
);
schema.index(
  { settlement: 1, seller: 1, type: 1 },
  { unique: true, partialFilterExpression: { settlement: { $type: 'objectId' } } }
);
applyJSON(schema);
module.exports = mongoose.models.WalletTransaction || mongoose.model('WalletTransaction', schema);
