const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  key: { type: String, default: 'global', unique: true },
  commissionRate: { type: Number, default: 2, min: 0, max: 100 },
  commissionBasis: { type: String, enum: ['product_price'], default: 'product_price' },
  includeShipping: { type: Boolean, default: false },
  settlementSchedule: { type: String, enum: ['weekly', 'biweekly', 'monthly'], default: 'weekly' },
  minimumPayout: { type: Number, default: 0, min: 0 },
  courierMode: { type: String, enum: ['platform_owned', 'seller_owned', 'hybrid'], default: 'platform_owned' },
  courierProvider: { type: String, enum: ['', 'leopards', 'postex', 'trax', 'other'], default: '' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

module.exports = mongoose.models.C2CSettings || mongoose.model('C2CSettings', schema);
