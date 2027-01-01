const test = require('node:test');
const assert = require('node:assert/strict');
const { isScheduleDue } = require('../src/utils/settlementSchedule');

test('supports weekly, biweekly and monthly scheduled statement runs', () => {
  assert.equal(isScheduleDue('weekly', new Date('2027-01-04T09:00:00Z')), true);
  assert.equal(isScheduleDue('biweekly', new Date('2026-01-05T09:00:00Z')), true);
  assert.equal(isScheduleDue('biweekly', new Date('2026-01-12T09:00:00Z')), false);
  assert.equal(isScheduleDue('biweekly', new Date('2026-01-19T09:00:00Z')), true);
  assert.equal(isScheduleDue('monthly', new Date('2027-01-04T09:00:00Z')), true);
  assert.equal(isScheduleDue('monthly', new Date('2027-01-11T09:00:00Z')), false);
});
