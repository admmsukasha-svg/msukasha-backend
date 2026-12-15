const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  ad: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessAd', required: true, index: true },
  kind: { type: String, enum: ['impression', 'click'], required: true, index: true },
  sessionKey: { type: String, required: true, maxlength: 64 },
  referrer: { type: String, default: '', maxlength: 500 },
  userAgent: { type: String, default: '', maxlength: 300 }
}, { timestamps: true });

schema.index({ ad: 1, kind: 1, sessionKey: 1, createdAt: -1 });
schema.index({ createdAt: -1 });

module.exports = mongoose.models.AdAnalyticsEvent || mongoose.model('AdAnalyticsEvent', schema);
