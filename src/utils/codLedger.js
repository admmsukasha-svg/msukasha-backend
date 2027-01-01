const WalletTransaction = require('../models/WalletTransaction');
const Order = require('../models/Order');
const Settlement = require('../models/Settlement');
async function recognizeC2CCommission(order, rate, actorId, session) {
  const existing = await WalletTransaction.findOne({
    order: order._id,
    type: 'cod_order_credit'
  }).session(session);
  if (existing) return;

  const sellerTotals = new Map();
  order.items.forEach((item) => {
    if (item.type !== 'c2c' || !item.seller) return;
    const sellerId = String(item.seller);
    const current = sellerTotals.get(sellerId) || { seller: item.seller, gross: 0, items: [] };
    current.gross += item.price * item.qty;
    current.items.push(item);
    sellerTotals.set(sellerId, current);
  });

  let orderCommission = 0;
  for (const total of sellerTotals.values()) {
    total.gross = Number(total.gross.toFixed(2));
    const lineCommission = total.items.map((item) => Number((item.price * item.qty * rate / 100).toFixed(2)));
    const commission = Number(lineCommission.reduce((sum, amount) => sum + amount, 0).toFixed(2));
    total.items.forEach((item, index) => {
      item.commissionRate = rate;
      item.commissionAmount = lineCommission[index];
      item.sellerNetAmount = Number((item.price * item.qty - item.commissionAmount).toFixed(2));
      item.commissionStatus = 'due';
    });
    orderCommission += commission;
    await WalletTransaction.create([{
      transactionId: `COD-${order.orderNumber}-${String(total.seller)}-CREDIT`,
      seller: total.seller,
      order: order._id,
      amount: total.gross,
      type: 'cod_order_credit',
      description: `Verified C2C order collection for ${order.orderNumber}`,
      createdBy: actorId
    }, {
      transactionId: `COD-${order.orderNumber}-${String(total.seller)}-FEE`,
      seller: total.seller,
      order: order._id,
      amount: -commission,
      type: 'platform_commission_deduction',
      description: `${rate}% platform commission on C2C product price`,
      createdBy: actorId
    }], { session });
  }
  order.c2cCommissionTotal = Number(orderCommission.toFixed(2));
  order.commissionRecognizedAt = new Date();
}

async function reverseOrderFinancials(order, actorId, session) {
  const credits = await WalletTransaction.find({
    order: order._id,
    type: 'cod_order_credit',
    status: 'posted'
  }).session(session);
  if (credits.length) {
    const commissionEntries = await WalletTransaction.find({
      order: order._id,
      type: 'platform_commission_deduction',
      status: 'posted'
    }).session(session);
    const commissionsBySeller = new Map(commissionEntries.map((entry) => [String(entry.seller), -entry.amount]));
    for (const credit of credits) {
      const commission = commissionsBySeller.get(String(credit.seller)) || 0;
      await WalletTransaction.create([{
        transactionId: `COD-${order.orderNumber}-${String(credit.seller)}-RETURN`,
        seller: credit.seller,
        order: order._id,
        amount: -credit.amount,
        type: 'return_adjustment',
        description: `Seller proceeds reversed for returned order ${order.orderNumber}`,
        createdBy: actorId
      }, {
        transactionId: `COD-${order.orderNumber}-${String(credit.seller)}-FEE-REVERSAL`,
        seller: credit.seller,
        order: order._id,
        amount: commission,
        type: 'commission_reversal',
        description: `Platform commission reversed for returned order ${order.orderNumber}`,
        createdBy: actorId
      }], { session });
    }
  }

  if (order.settlementLinks && order.settlementLinks.length) {
    const settlementIds = order.settlementLinks.map((link) => link.settlement);
    const settlements = await Settlement.find({
      _id: { $in: settlementIds },
      status: { $in: ['pending', 'approved'] }
    }).session(session);
    for (const settlement of settlements) {
      await Settlement.updateOne({ _id: settlement._id }, { $set: { status: 'cancelled' } }, { session });
      await Order.updateMany(
        { 'settlementLinks.settlement': settlement._id },
        { $pull: { settlementLinks: { settlement: settlement._id } } },
        { session }
      );
    }
    order.settlementLinks = order.settlementLinks.filter((link) => !settlements.some((settlement) => String(settlement._id) === String(link.settlement)));
  }
  order.c2cCommissionTotal = 0;
  order.items.forEach((item) => {
    if (item.type === 'c2c') {
      item.commissionAmount = 0;
      item.sellerNetAmount = 0;
      item.commissionStatus = 'reversed';
    }
  });
  if (['collected', 'reconciled', 'settled', 'paid'].includes(order.paymentStatus)) {
    order.paymentStatus = 'refunded';
  } else if (order.paymentMethod === 'cod' && order.paymentStatus === 'pending') {
    order.paymentStatus = 'failed';
  }
}

module.exports = { recognizeC2CCommission, reverseOrderFinancials };
