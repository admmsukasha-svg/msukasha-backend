const mongoose = require('mongoose');
const applyJSON = require('./_json');

const settlementOrderSchema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
  grossAmount: { type: Number, required: true, min: 0 },
  commissionAmount: { type: Number, required: true, min: 0 },
  payableAmount: { type: Number, required: true, min: 0 }
}, { _id: false });

const schema = new mongoose.Schema({
  settlementNumber: { type: String, required: true, unique: true, index: true },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  orders: { type: [settlementOrderSchema], validate: (items) => items.length > 0 },
  grossAmount: { type: Number, required: true, min: 0 },
  commissionAmount: { type: Number, required: true, min: 0 },
  payableAmount: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['pending', 'approved', 'paid', 'cancelled'], default: 'pending', index: true },
  payoutMethod: { type: String, enum: ['bank_transfer', 'jazzcash', 'easypaisa'], default: null },
  payoutDetails: {
    bankName: { type: String, default: '', maxlength: 100 },
    bankAccountTitle: { type: String, default: '', maxlength: 120 },
    bankAccountNumber: { type: String, default: '', maxlength: 80 },
    iban: { type: String, default: '', maxlength: 34 },
    walletAccountTitle: { type: String, default: '', maxlength: 120 },
    walletNumber: { type: String, default: '', maxlength: 30 }
  },
  paymentReference: { type: String, default: '', maxlength: 200 },
  proofUrl: { type: String, default: '', maxlength: 2000 },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedAt: { type: Date, default: null },
  paidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  paidAt: { type: Date, default: null },
  note: { type: String, default: '', maxlength: 500 }
}, { timestamps: true });

applyJSON(schema);
module.exports = mongoose.models.Settlement || mongoose.model('Settlement', schema);
