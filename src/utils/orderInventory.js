const Product = require('../models/Product');

async function restoreOrderStock(order, session) {
  for (const item of order.items) {
    if (!item.product) continue;
    await Product.updateOne(
      { _id: item.product },
      { $inc: { stock: item.qty } },
      { session }
    );
  }
}

module.exports = { restoreOrderStock };
