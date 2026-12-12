const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMongoUri } = require('../src/config/database');

test('prefers the Vercel Atlas integration URI when both variables exist', () => {
  assert.equal(resolveMongoUri({
    MONGODB_URI_MONGODB_URI: ' mongodb+srv://integration ',
    MONGODB_URI: 'mongodb+srv://standard'
  }), 'mongodb+srv://integration');
});

test('falls back to MONGODB_URI for existing deployments', () => {
  assert.equal(resolveMongoUri({ MONGODB_URI: 'mongodb+srv://standard' }), 'mongodb+srv://standard');
});

test('reports missing MongoDB configuration without exposing credentials', () => {
  assert.throws(
    () => resolveMongoUri({}),
    { message: 'MONGODB_URI_MONGODB_URI or MONGODB_URI is not set.' }
  );
});
