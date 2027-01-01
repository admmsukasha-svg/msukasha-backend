const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOrderQuantity,
  resolvePaymentMethod,
  normalizeOrderItems,
  validateProductAvailability
} = require('../src/utils/orderValidation');

const productId = '507f1f77bcf86cd799439011';

test('accepts positive whole-number quantities and rejects invalid values', () => {
  assert.equal(parseOrderQuantity('12'), 12);
  for (const value of ['', 0, -1, 1.5, true, '10000', 'invalid']) {
    assert.throws(() => parseOrderQuantity(value), (error) => error.status === 400);
  }
});

test('allows COD for C2C only and defaults B2B to a non-COD method', () => {
  assert.equal(resolvePaymentMethod('c2c', 'cash-on-delivery'), 'cod');
  assert.equal(resolvePaymentMethod('c2c'), 'cod');
  assert.equal(resolvePaymentMethod('b2b'), 'bank_transfer');
  assert.throws(() => resolvePaymentMethod('b2b', 'cod'), (error) => error.status === 400);
});

test('combines duplicate product entries and rejects client-only catalog IDs', () => {
  assert.deepEqual(normalizeOrderItems([
    { productId, qty: 2 },
    { id: productId, quantity: '3' }
  ]), [{ productId, qty: 5 }]);
  assert.throws(() => normalizeOrderItems([{ productId: 'p1', qty: 1 }]), (error) => error.status === 400);
});

test('enforces active stock and B2B minimum order quantity', () => {
  const b2b = { status: 'active', moderationStatus: 'approved', type: 'b2b', moq: 10, stock: 25 };
  assert.doesNotThrow(() => validateProductAvailability(b2b, 10));
  assert.throws(() => validateProductAvailability(b2b, 9), (error) => error.status === 400);
  assert.throws(() => validateProductAvailability(b2b, 26), (error) => error.status === 409);

  const c2c = { status: 'active', moderationStatus: 'approved', type: 'c2c', stock: 0 };
  assert.throws(() => validateProductAvailability(c2c, 1), (error) => error.status === 409);
});
