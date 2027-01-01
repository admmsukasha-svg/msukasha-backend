const { HttpError, isObjectId } = require('./helpers');

function parseOrderQuantity(value) {
  const validNumber = typeof value === 'number' && Number.isSafeInteger(value);
  const validString = typeof value === 'string' && /^\d+$/.test(value.trim());
  const quantity = validNumber || validString ? Number(value) : NaN;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 9999) {
    throw new HttpError(400, 'Quantity must be a whole number between 1 and 9999.');
  }
  return quantity;
}

function resolvePaymentMethod(type, value) {
  const method = value === undefined || value === null || value === ''
    ? (type === 'c2c' ? 'cod' : 'bank_transfer')
    : String(value).toLowerCase().replace(/[\s-]/g, '_');
  const normalized = method === 'cash_on_delivery' ? 'cod' : method;
  if (!['cod', 'jazzcash', 'easypaisa', 'bank_transfer', 'card'].includes(normalized)) {
    throw new HttpError(400, 'Unsupported payment method.');
  }
  if (normalized === 'cod' && type !== 'c2c') {
    throw new HttpError(400, 'Cash on delivery is available for C2C orders only.');
  }
  return normalized;
}

function normalizeOrderItems(items) {
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Your order has no items.');
  if (items.length > 100) throw new HttpError(400, 'An order can contain up to 100 listings.');

  const normalized = new Map();
  for (const item of items) {
    const id = String(item && (item.productId || item.id) || '').trim();
    if (!isObjectId(id)) throw new HttpError(400, 'Only active seller listings can be ordered.');
    const quantity = parseOrderQuantity(item && (item.qty !== undefined ? item.qty : item.quantity));
    const existing = normalized.get(id);
    const combined = quantity + (existing ? existing.qty : 0);
    if (combined > 9999) throw new HttpError(400, 'Combined product quantity cannot exceed 9999.');
    normalized.set(id, { productId: id, qty: combined });
  }
  return Array.from(normalized.values());
}

function validateProductAvailability(product, quantity) {
  if (!product || product.status !== 'active' || !['approved', null, undefined].includes(product.moderationStatus)) {
    throw new HttpError(409, 'A selected listing is no longer available.');
  }
  const stock = Number(product.stock);
  if (!Number.isSafeInteger(stock) || stock < quantity) {
    throw new HttpError(409, 'A selected listing does not have enough stock.');
  }
  if (product.type === 'b2b') {
    const moq = Math.max(1, Number(product.moq) || 1);
    if (quantity < moq) throw new HttpError(400, `B2B orders must meet the minimum order quantity of ${moq}.`);
  }
  if (!['b2b', 'c2c'].includes(product.type)) throw new HttpError(409, 'A selected listing cannot be purchased.');
}

module.exports = { parseOrderQuantity, resolvePaymentMethod, normalizeOrderItems, validateProductAvailability };
