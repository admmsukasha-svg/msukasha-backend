const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  action: { type: String, required: true, maxlength: 80 },
  entityType: { type: String, required: true, maxlength: 60 },
  entityId: { type: String, required: true, maxlength: 100 },
  details: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });

schema.index({ entityType: 1, entityId: 1, createdAt: -1 });
module.exports = mongoose.models.C2CAuditLog || mongoose.model('C2CAuditLog', schema);
