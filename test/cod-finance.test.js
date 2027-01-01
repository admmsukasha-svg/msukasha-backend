const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateCommission, calculateSellerPayable } = require('../src/utils/codFinance');

test('calculates the 2% C2C commission on product value only', () => {
  assert.equal(calculateCommission(5000, 2), 100);
  assert.equal(calculateSellerPayable(5000, 100), 4900);
});

test('rounds commission to cents and rejects invalid commission inputs', () => {
  assert.equal(calculateCommission(10.25, 2), 0.21);
  assert.throws(() => calculateCommission(-1, 2), RangeError);
  assert.throws(() => calculateCommission(100, 101), RangeError);
  assert.throws(() => calculateSellerPayable(100, 101), RangeError);
});
