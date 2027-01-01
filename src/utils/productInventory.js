const { clampInt } = require('./helpers');

function initialProductStock(type, stock) {
  if (stock !== undefined) return clampInt(stock, 0, 100000000, 0);
  return type === 'c2c' ? 1 : 0;
}

module.exports = { initialProductStock };
