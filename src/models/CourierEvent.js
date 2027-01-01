const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  provider: { type: String, required: true },
  eventId: { type: String, required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
  payloadHash: { type: String, required: true },
  eventType: { type: String, required: true, maxlength: 60 },
  processedAt: { type: Date, default: Date.now }
}, { timestamps: true });

schema.index({ provider: 1, eventId: 1 }, { unique: true });
module.exports = mongoose.models.CourierEvent || mongoose.model('CourierEvent', schema);
