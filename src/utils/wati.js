const cleanPhone = (phone) => String(phone || '').replace(/[^\d]/g, '');

async function sendWatiSessionMessage(phone, message) {
  const apiKey = process.env.WATI_API_KEY;
  const baseUrl = (process.env.WATI_BASE_URL || 'https://live-mt-server.wati.io/api/ext/v3').replace(/\/$/, '');
  const recipient = cleanPhone(phone);

  if (!apiKey || !recipient) {
    return { sent: false, reason: 'WATI is not configured' };
  }

  const url = `${baseUrl}/sendSessionMessage/${encodeURIComponent(recipient)}?messageText=${encodeURIComponent(String(message || '').slice(0, 4096))}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`
    }
  });
  const text = await response.text();

  if (!response.ok) {
    console.error('WATI notification failed:', response.status, text.slice(0, 500));
    return { sent: false, reason: `WATI returned ${response.status}` };
  }

  return { sent: true };
}

module.exports = { sendWatiSessionMessage };
