const User = require('../models/User');
const { sendWatiSessionMessage } = require('./wati');

function dispatch(phone, message) {
  if (!phone) return;
  sendWatiSessionMessage(phone, message).catch((error) => {
    console.error('Order notification could not be sent:', error.message);
  });
}

async function notifyBuyer(order, message) {
  const buyer = await User.findById(order.buyer).select('phone').lean();
  if (buyer) dispatch(buyer.phone, message);
}

async function notifySellers(order, message) {
  const sellerIds = [...new Set(order.items.filter((item) => item.seller).map((item) => String(item.seller)))];
  if (!sellerIds.length) return;
  const sellers = await User.find({ _id: { $in: sellerIds } }).select('phone').lean();
  sellers.forEach((seller) => dispatch(seller.phone, message));
}

module.exports = { dispatch, notifyBuyer, notifySellers };
