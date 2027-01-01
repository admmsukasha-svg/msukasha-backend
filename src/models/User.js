const mongoose = require('mongoose');
const applyJSON = require('./_json');

const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  firstName: { type: String, default: '', maxlength: 60 },
  lastName: { type: String, default: '', maxlength: 60 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
  passwordHash: { type: String, default: null, select: false },
  googleId: { type: String, default: null, index: true, select: false },
  facebookId: { type: String, default: null, index: true, select: false },
  xId: { type: String, default: null, index: true, select: false },
  phone: { type: String, default: '', maxlength: 30 },
  city: { type: String, default: '', maxlength: 80 },
  companyName: { type: String, default: '', maxlength: 160 },
  role: { type: String, enum: ['buyer', 'seller', 'admin'], default: 'buyer' },
  accountType: { type: String, default: 'buyer' },
  settings: {
    buyer: {
      emailNotifications: { type: Boolean, default: true },
      orderUpdates: { type: Boolean, default: true },
      messageNotifications: { type: Boolean, default: true }
    },
    seller: {
      payoutMethod: { type: String, enum: ['', 'bank_transfer', 'jazzcash', 'easypaisa'], default: '' },
      bankName: { type: String, default: '', maxlength: 100 },
      bankAccountTitle: { type: String, default: '', maxlength: 120 },
      bankAccountNumber: { type: String, default: '', maxlength: 80 },
      iban: { type: String, default: '', maxlength: 34 },
      walletAccountTitle: { type: String, default: '', maxlength: 120 },
      walletNumber: { type: String, default: '', maxlength: 30 }
    }
  },
  profile: {
    about: { type: String, default: '', maxlength: 1000 },
    address: { type: String, default: '', maxlength: 300 },
    joinedAt: { type: Date, default: Date.now }
  },
  advertisingTrial: {
    claimed: { type: Boolean, default: false, index: true },
    activatedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    adsUsed: { type: Number, default: 0, min: 0, max: 3 }
  },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });

applyJSON(schema, ['passwordHash']);
// api.js reads user.uid, so always include it.
schema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = String(ret._id);
    ret.uid = ret.id;
    delete ret._id; delete ret.__v; delete ret.passwordHash; delete ret.googleId; delete ret.facebookId; delete ret.xId;
    return ret;
  }
});

module.exports = mongoose.models.User || mongoose.model('User', schema);
