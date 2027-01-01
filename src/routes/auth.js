const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler, HttpError, cleanText, isEmail } = require('../utils/helpers');

const router = express.Router();

function signToken(user) {
  return jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d'
  });
}

// Google Identity Services: the browser sends an ID token; the server verifies it.
// Client ID is public. Never expose the OAuth client secret in frontend code.
const DEFAULT_GOOGLE_CLIENT_ID = '743112573280-gbhuha9giaa30aqib73k62ei7fj03fpm.apps.googleusercontent.com';

function googleClientId() {
  return process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
}

function facebookAppId() {
  return process.env.FACEBOOK_APP_ID || '';
}

function facebookAppSecret() {
  return process.env.FACEBOOK_APP_SECRET || '';
}

function xClientId() {
  return process.env.X_CLIENT_ID || '';
}

function xClientSecret() {
  return process.env.X_CLIENT_SECRET || '';
}

function xRedirectUri() {
  return process.env.X_REDIRECT_URI || '';
}

// POST /api/auth/google
router.post('/auth/google', asyncHandler(async (req, res) => {
  const clientId = googleClientId();
  const idToken = typeof (req.body && req.body.idToken) === 'string' ? req.body.idToken : '';
  if (!idToken) throw new HttpError(400, 'Google credential is required.');

  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({ idToken, audience: clientId });
  const payload = ticket.getPayload();
  if (!payload || !payload.email || payload.email_verified !== true) {
    throw new HttpError(401, 'Google account could not be verified.');
  }

  const email = cleanText(payload.email, 254).toLowerCase();
  let user = await User.findOne({ $or: [{ googleId: payload.sub }, { email }] }).select('+googleId');
  if (!user) {
    const name = cleanText(payload.name, 120) || email;
    const nameParts = name.split(/\s+/);
    user = await User.create({
      name,
      firstName: nameParts.shift() || '',
      lastName: nameParts.join(' ') || '',
      email,
      googleId: payload.sub,
      role: 'buyer',
      accountType: 'buyer'
    });
  } else if (!user.googleId) {
    user.googleId = payload.sub;
    await user.save();
  }
  if (!user.isActive) throw new HttpError(403, 'This account is disabled.');

  res.json({ token: signToken(user), user });
}));

// GET /api/google-client-id
router.get('/google-client-id', (req, res) => {
  res.json({ clientId: googleClientId() });
});

// GET /api/facebook-app-id
router.get('/facebook-app-id', (req, res) => {
  const appId = facebookAppId();
  res.json(appId ? { appId } : { appId: null });
});

// POST /api/auth/facebook
router.post('/auth/facebook', asyncHandler(async (req, res) => {
  const accessToken = typeof (req.body && req.body.accessToken) === 'string' ? req.body.accessToken : '';
  const appId = facebookAppId();
  const appSecret = facebookAppSecret();
  if (!accessToken) throw new HttpError(400, 'Facebook access token is required.');
  if (!appId || !appSecret) throw new HttpError(503, 'Facebook login is not configured.');

  const debugParams = new URLSearchParams({
    input_token: accessToken,
    access_token: `${appId}|${appSecret}`
  });
  const debugResponse = await fetch(`https://graph.facebook.com/debug_token?${debugParams}`);
  const debugData = await debugResponse.json();
  const debug = debugData && debugData.data;
  if (!debugResponse.ok || !debug || !debug.is_valid || String(debug.app_id) !== appId) {
    throw new HttpError(401, 'Facebook account could not be verified.');
  }

  const profileParams = new URLSearchParams({ fields: 'id,name,email', access_token: accessToken });
  const profileResponse = await fetch(`https://graph.facebook.com/me?${profileParams}`);
  const profile = await profileResponse.json();
  if (!profileResponse.ok || !profile || !profile.id) {
    throw new HttpError(401, 'Facebook profile could not be verified.');
  }
  if (String(profile.id) !== String(debug.user_id)) {
    throw new HttpError(401, 'Facebook profile did not match the access token.');
  }
  if (!profile.email) {
    throw new HttpError(400, 'Facebook did not provide an email address. Add or verify an email on your Facebook account.');
  }

  const email = cleanText(profile.email, 254).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Facebook returned an invalid email address.');

  let user = await User.findOne({ $or: [{ facebookId: profile.id }, { email }] }).select('+facebookId');
  if (!user) {
    const name = cleanText(profile.name, 120) || email;
    const nameParts = name.split(/\s+/);
    user = await User.create({
      name,
      firstName: nameParts.shift() || '',
      lastName: nameParts.join(' ') || '',
      email,
      facebookId: profile.id,
      role: 'buyer',
      accountType: 'buyer'
    });
  } else if (!user.facebookId) {
    user.facebookId = profile.id;
    await user.save();
  }
  if (!user.isActive) throw new HttpError(403, 'This account is disabled.');

  res.json({ token: signToken(user), user });
}));

// GET /api/x-client-id
router.get('/x-client-id', (req, res) => {
  res.json({ clientId: xClientId(), redirectUri: xRedirectUri() });
});

// POST /api/auth/x
router.post('/auth/x', asyncHandler(async (req, res) => {
  const { code, codeVerifier, redirectUri } = req.body || {};
  const clientId = xClientId();
  const configuredRedirectUri = xRedirectUri();
  if (!clientId || !configuredRedirectUri) throw new HttpError(503, 'X login is not configured.');
  if (typeof code !== 'string' || !code || typeof codeVerifier !== 'string' || !codeVerifier) {
    throw new HttpError(400, 'X authorization code and verifier are required.');
  }
  if (redirectUri !== configuredRedirectUri) throw new HttpError(400, 'X redirect URI did not match the configured callback.');

  const tokenParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: configuredRedirectUri,
    code_verifier: codeVerifier
  });
  const tokenHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (xClientSecret()) {
    tokenHeaders.Authorization = `Basic ${Buffer.from(`${clientId}:${xClientSecret()}`).toString('base64')}`;
  } else {
    tokenParams.set('client_id', clientId);
  }

  const tokenResponse = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: tokenHeaders,
    body: tokenParams
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new HttpError(401, 'X authorization could not be completed. Please try signing in again.');
  }

  const profileResponse = await fetch('https://api.x.com/2/users/me?user.fields=name,username', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` }
  });
  const profileData = await profileResponse.json();
  const profile = profileData && profileData.data;
  if (!profileResponse.ok || !profile || !profile.id) {
    throw new HttpError(401, 'X profile could not be verified.');
  }

  const xId = String(profile.id);
  const user = await User.findOne({ xId }).select('+xId');
  if (user) {
    if (!user.isActive) throw new HttpError(403, 'This account is disabled.');
    return res.json({ token: signToken(user), user });
  }

  const registrationToken = jwt.sign({
    purpose: 'x-registration',
    xId,
    name: cleanText(profile.name, 120),
    username: cleanText(profile.username, 60)
  }, process.env.JWT_SECRET, { expiresIn: '10m' });
  res.json({ requiresEmail: true, registrationToken });
}));

// POST /api/auth/x/register
router.post('/auth/x/register', asyncHandler(async (req, res) => {
  const registrationToken = typeof (req.body && req.body.registrationToken) === 'string'
    ? req.body.registrationToken : '';
  const email = cleanText(req.body && req.body.email, 254).toLowerCase();
  if (!registrationToken) throw new HttpError(400, 'X registration token is required.');
  if (!isEmail(email)) throw new HttpError(400, 'A valid email address is required.');

  let claims;
  try {
    claims = jwt.verify(registrationToken, process.env.JWT_SECRET);
  } catch (_) {
    throw new HttpError(401, 'X sign-in expired. Please start again.');
  }
  if (!claims || claims.purpose !== 'x-registration' || !claims.xId) {
    throw new HttpError(401, 'X registration could not be verified.');
  }
  if (await User.exists({ email })) {
    throw new HttpError(409, 'This email is already registered. Sign in with that account instead.');
  }

  const name = cleanText(claims.name, 120) || cleanText(claims.username, 60) || email;
  const nameParts = name.split(/\s+/);
  const user = await User.create({
    name,
    firstName: nameParts.shift() || '',
    lastName: nameParts.join(' ') || '',
    email,
    xId: String(claims.xId),
    role: 'buyer',
    accountType: 'buyer'
  });
  res.status(201).json({ token: signToken(user), user });
}));

// POST /api/register
router.post('/register', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const email = cleanText(b.email, 254).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';

  if (!isEmail(email)) throw new HttpError(400, 'A valid email address is required.');
  if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be 8 to 128 characters.');

  const firstName = cleanText(b.firstName, 60);
  const lastName = cleanText(b.lastName, 60);
  const name = cleanText(b.name, 120) || `${firstName} ${lastName}`.trim();
  if (!name) throw new HttpError(400, 'Your name is required.');

  // Clients can only choose buyer or seller. Admin is assigned with scripts/make-admin.js.
  const wantsSeller = [b.role, b.accountType].some((v) => String(v || '').toLowerCase() === 'seller');
  const role = wantsSeller ? 'seller' : 'buyer';

  if (await User.exists({ email })) throw new HttpError(409, 'This email is already registered.');

  const user = await User.create({
    name, firstName, lastName, email,
    passwordHash: await bcrypt.hash(password, 12),
    phone: cleanText(b.phone, 30),
    city: cleanText(b.city, 80),
    companyName: cleanText(b.companyName, 160),
    role, accountType: role
  });

  res.status(201).json({ token: signToken(user), user });
}));

// POST /api/login
router.post('/login', asyncHandler(async (req, res) => {
  const email = cleanText(req.body && req.body.email, 254).toLowerCase();
  const password = typeof (req.body && req.body.password) === 'string' ? req.body.password : '';

  const user = await User.findOne({ email }).select('+passwordHash');
  const ok = user && user.isActive && user.passwordHash && (await bcrypt.compare(password, user.passwordHash));
  if (!ok) throw new HttpError(401, 'Incorrect email or password.');

  res.json({ token: signToken(user), user });
}));

// GET /api/profile
router.get('/profile', requireAuth, (req, res) => res.json({ user: req.user }));

// PUT /api/profile
router.put('/profile', requireAuth, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const u = req.user;
  if (b.name !== undefined) u.name = cleanText(b.name, 120) || u.name;
  if (b.phone !== undefined) u.phone = cleanText(b.phone, 30);
  if (b.city !== undefined) u.city = cleanText(b.city, 80);
  if (b.companyName !== undefined) u.companyName = cleanText(b.companyName, 160);
  if (b.profile && typeof b.profile === 'object') {
    if (b.profile.about !== undefined) u.profile.about = cleanText(b.profile.about, 1000);
    if (b.profile.address !== undefined) u.profile.address = cleanText(b.profile.address, 300);
  }
  // Settings are strictly role-scoped. Clients cannot change their role or another role's settings.
  if (b.settings && typeof b.settings === 'object') {
    if (!u.settings) u.settings = {};
    if (u.role === 'buyer' && b.settings.buyer && typeof b.settings.buyer === 'object') {
      if (!u.settings.buyer) u.settings.buyer = {};
      for (const key of ['emailNotifications', 'orderUpdates', 'messageNotifications']) {
        if (b.settings.buyer[key] !== undefined) u.settings.buyer[key] = Boolean(b.settings.buyer[key]);
      }
    }
    if (['seller', 'buyer'].includes(u.role) && b.settings.seller && typeof b.settings.seller === 'object') {
      if (!u.settings.seller) u.settings.seller = {};
      const seller = b.settings.seller;
      const method = seller.payoutMethod === undefined ? u.settings.seller.payoutMethod : String(seller.payoutMethod);
      if (!['', 'bank_transfer', 'jazzcash', 'easypaisa'].includes(method)) throw new HttpError(400, 'Invalid seller payout method.');
      if (seller.iban !== undefined) {
        const iban = cleanText(seller.iban, 34).replace(/\s/g, '').toUpperCase();
        if (iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) throw new HttpError(400, 'Enter a valid IBAN.');
        u.settings.seller.iban = iban;
      }
      u.settings.seller.payoutMethod = method;
      for (const [key, max] of Object.entries({ bankName: 100, bankAccountTitle: 120, bankAccountNumber: 80, iban: 34, walletAccountTitle: 120, walletNumber: 30 })) {
        if (key !== 'iban' && seller[key] !== undefined) u.settings.seller[key] = cleanText(seller[key], max);
      }
      if (method !== 'bank_transfer') {
        u.settings.seller.bankName = '';
        u.settings.seller.bankAccountTitle = '';
        u.settings.seller.bankAccountNumber = '';
        u.settings.seller.iban = '';
      }
      if (!['jazzcash', 'easypaisa'].includes(method)) {
        u.settings.seller.walletAccountTitle = '';
        u.settings.seller.walletNumber = '';
      }
      const payout = u.settings.seller;
      if (method === 'bank_transfer' && (!payout.bankName || !payout.bankAccountTitle || (!payout.iban && !payout.bankAccountNumber))) {
        throw new HttpError(400, 'Bank payout details need a bank name, account holder, and IBAN or account number.');
      }
      if (['jazzcash', 'easypaisa'].includes(method) && (!payout.walletAccountTitle || !payout.walletNumber)) {
        throw new HttpError(400, 'Mobile wallet payout details need an account holder and wallet number.');
      }
    }
  }
  await u.save();
  res.json({ user: u });
}));

// PUT /api/password
router.put('/password', requireAuth, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    throw new HttpError(400, 'New password must be 8 to 128 characters.');
  }
  const user = await User.findById(req.user._id).select('+passwordHash');
  if (!(await bcrypt.compare(String(currentPassword || ''), user.passwordHash))) {
    throw new HttpError(401, 'Current password is incorrect.');
  }
  user.passwordHash = await bcrypt.hash(newPassword, 12);
  await user.save();
  res.json({ message: 'Password updated.' });
}));

module.exports = router;
