function isScheduleDue(schedule, now = new Date()) {
  if (schedule === 'weekly') return true;
  if (schedule === 'monthly') return now.getUTCDate() <= 7;
  if (schedule === 'biweekly') {
    const thisMonday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchorMonday = Date.UTC(2026, 0, 5);
    return Math.floor((thisMonday - anchorMonday) / (7 * 86400000)) % 2 === 0;
  }
  return false;
}

module.exports = { isScheduleDue };
