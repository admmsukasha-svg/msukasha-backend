const test = require('node:test');
const assert = require('node:assert/strict');
const { initialProductStock } = require('../src/utils/productInventory');

test('new C2C listings get one available unit unless stock was explicitly set', () => {
  assert.equal(initialProductStock('c2c'), 1);
  assert.equal(initialProductStock('c2c', 0), 0);
  assert.equal(initialProductStock('c2c', 4), 4);
});

test('new B2B listings without stock remain unavailable until stock is specified', () => {
  assert.equal(initialProductStock('b2b'), 0);
  assert.equal(initialProductStock('b2b', 12), 12);
});
