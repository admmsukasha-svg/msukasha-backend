function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function calculateCommission(productAmount, rate = 2) {
  const amount = Number(productAmount);
  const commissionRate = Number(rate);
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('Product amount must be a non-negative number.');
  if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 100) {
    throw new RangeError('Commission rate must be between 0 and 100.');
  }
  return roundMoney(amount * commissionRate / 100);
}

function calculateSellerPayable(productAmount, commissionAmount, deductions = 0) {
  const amount = Number(productAmount);
  const commission = Number(commissionAmount);
  const deductionAmount = Number(deductions);
  if (![amount, commission, deductionAmount].every(Number.isFinite)
    || amount < 0 || commission < 0 || deductionAmount < 0
    || commission + deductionAmount > amount) {
    throw new RangeError('Seller payable inputs are invalid.');
  }
  return roundMoney(amount - commission - deductionAmount);
}

module.exports = { roundMoney, calculateCommission, calculateSellerPayable };
