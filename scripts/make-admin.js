require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../src/models/User');

(async () => {
  const email = (process.argv[2] || process.env.OWNER_EMAIL || '').trim().toLowerCase();
  const password = process.env.OWNER_BOOTSTRAP_PASSWORD || '';
  if (!email || !password) {
    console.error('Usage: OWNER_BOOTSTRAP_PASSWORD=<password> node scripts/make-admin.js <owner-email>');
    process.exit(1);
  }
  if (!process.env.MONGODB_URI) { console.error('MONGODB_URI is required.'); process.exit(1); }
  if (password.length < 8 || password.length > 128) {
    console.error('Password must be 8 to 128 characters.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await User.findOneAndUpdate(
    { email },
    {
      $set: {
        name: 'Majid',
        email,
        passwordHash,
        role: 'admin',
        accountType: 'admin',
        isActive: true
      }
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  console.log(`${email} is active as the site owner.`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
