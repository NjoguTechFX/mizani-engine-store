const crypto = require('crypto');

const PACKS = {
  STARTER_STACK: { coins: 1500, cents: 99 },
  CLUB_BAG: { coins: 4000, cents: 249 },
  GRANDMASTER_CHEST: { coins: 9000, cents: 499 },
  ROYAL_VAULT: { coins: 22000, cents: 999 },
  SOVEREIGN_TREASURY: { coins: 50000, cents: 1999 },
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

function respond(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

function getGameFirebaseConfig(game) {
  const isLudo = game === 'ludo';
  const rawJson = isLudo
    ? process.env.LUDO_FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    : process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!rawJson) {
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_JSON environment variable.');
  }

  const sa = JSON.parse(rawJson);
  const projectId = isLudo
    ? (process.env.LUDO_FIREBASE_SERVICE_ACCOUNT_JSON ? sa.project_id : 'gen-lang-client-0993625720')
    : (sa.project_id || 'gen-lang-client-0388110298');

  const databaseId = isLudo
    ? (process.env.LUDO_FIRESTORE_DB || '(default)').trim()
    : (process.env.CHECKERS_FIRESTORE_DB || '(default)').trim();

  return { sa, projectId, databaseId };
}

async function getGoogleAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  ).toString('base64url');

  const signingInput = `${header}.${claims}`;
  const privateKey = String(sa.private_key || '').replace(/\\n/g, '\n');
  const signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(privateKey, 'base64url');
  const assertion = `${signingInput}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Google OAuth failed (${res.status}): ${data.error_description || data.error || 'unknown'}`);
  }
  return data.access_token;
}

function getPaypalBaseUrl() {
  return String(process.env.PAYPAL_ENV || 'live').trim().toLowerCase() === 'sandbox'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com';
}

async function getPaypalAccessToken(paypalBase) {
  const clientId = String(process.env.PAYPAL_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.PAYPAL_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Missing PayPal credentials.');
  }

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(`${paypalBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`PayPal OAuth failed (${res.status})`);
  }
  return data.access_token;
}

async function verifyWithPayPal(txId, expectedCents) {
  const paypalBase = getPaypalBaseUrl();
  const token = await getPaypalAccessToken(paypalBase);
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  let orderRes = await fetch(`${paypalBase}/v2/checkout/orders/${encodeURIComponent(txId)}`, { headers });
  let verifiedTxId = txId;
  let amountObj = null;
  let status = '';

  if (orderRes.ok) {
    let order = await orderRes.json();
    if (order.status === 'APPROVED') {
      const capRes = await fetch(
        `${paypalBase}/v2/checkout/orders/${encodeURIComponent(txId)}/capture`,
        { method: 'POST', headers }
      );
      if (capRes.ok) {
        order = await capRes.json();
      }
    }
    status = order.status || '';
    const unit = (order.purchase_units && order.purchase_units[0]) || {};
    const capture = unit.payments && unit.payments.captures && unit.payments.captures[0];
    if (capture) {
      verifiedTxId = capture.id || order.id || txId;
      amountObj = capture.amount || unit.amount;
      if (capture.status && capture.status !== 'COMPLETED') {
        status = capture.status;
      }
    } else {
      verifiedTxId = order.id || txId;
      amountObj = unit.amount;
    }
  } else if (orderRes.status === 404) {
    const capRes = await fetch(`${paypalBase}/v2/payments/captures/${encodeURIComponent(txId)}`, { headers });
    if (!capRes.ok) {
      return { ok: false, message: 'PayPal transaction not found yet.' };
    }
    const capture = await capRes.json();
    status = capture.status || '';
    verifiedTxId = capture.id || txId;
    amountObj = capture.amount;
  } else {
    return { ok: false, message: `PayPal verification error (HTTP ${orderRes.status}).` };
  }

  if (status !== 'COMPLETED') {
    return { ok: false, message: `PayPal status is ${status || 'PENDING'}, not COMPLETED.` };
  }

  const currency = String((amountObj && amountObj.currency_code) || '').toUpperCase();
  const paidCents = Math.round(Number.parseFloat((amountObj && amountObj.value) || '0') * 100);

  if (currency !== 'USD' || !Number.isFinite(paidCents) || paidCents < expectedCents) {
    return { ok: false, message: 'Paid amount or currency does not match the selected coin pack.' };
  }

  return { ok: true, verifiedTxId };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return respond(405, { verified: false, status: 'METHOD_NOT_ALLOWED', message: 'Use POST.' });
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return respond(400, { verified: false, status: 'INVALID_JSON', message: 'Invalid JSON body.' });
  }

  const query = event.queryStringParameters || {};
  const game = String(body.game || query.game || 'checkers').trim().toLowerCase() === 'ludo' ? 'ludo' : 'checkers';
  const orderId = String(body.orderId || body.order_id || '').trim();
  const userId = String(body.userId || body.uid || body.user_id || '').trim();
  const reqPackId = String(body.packId || body.pack || body.pack_id || '').trim().toUpperCase();
  const txId = String(
    body.paypalOrderId || body.paypal_order_id || body.captureId || body.paymentTxId || body.txId || ''
  ).trim();

  if (!orderId || !userId) {
    return respond(400, {
      verified: false,
      status: 'BAD_REQUEST',
      message: 'Missing orderId or userId.',
    });
  }

  try {
    const { sa, projectId, databaseId } = getGameFirebaseConfig(game);
    const googleToken = await getGoogleAccessToken(sa);
    const docUrl =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/databases/${encodeURIComponent(databaseId)}` +
      `/documents/users/${encodeURIComponent(userId)}/coinOrders/${encodeURIComponent(orderId)}`;

    const docRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${googleToken}` },
    });

    if (docRes.status === 404) {
      return respond(404, {
        verified: false,
        status: 'NOT_FOUND',
        message: 'Order was not found in Firestore.',
      });
    }
    if (!docRes.ok) {
      const errText = await docRes.text();
      throw new Error(`Firestore read failed (${docRes.status}): ${errText}`);
    }

    const doc = await docRes.json();
    const fields = doc.fields || {};
    const currentStatus = (fields.status && fields.status.stringValue) || 'PENDING_PAYMENT';
    const docPackId = String((fields.packId && fields.packId.stringValue) || reqPackId).toUpperCase();
    const docCents = Number((fields.priceUsdCents && fields.priceUsdCents.integerValue) || 0);

    if (currentStatus === 'CONFIRMED' || currentStatus === 'CREDITED') {
      return respond(200, {
        verified: true,
        status: currentStatus,
        game,
        orderId,
        message: 'Payment confirmed!',
      });
    }

    if (!txId) {
      return respond(200, {
        verified: false,
        status: currentStatus,
        game,
        orderId,
        message: 'Waiting for PayPal checkout confirmation.',
      });
    }

    const pack = PACKS[docPackId];
    const expectedCents = pack ? pack.cents : docCents;
    if (!expectedCents || expectedCents <= 0) {
      return respond(400, {
        verified: false,
        status: 'INVALID_PACK',
        message: `Unknown coin pack: ${docPackId}`,
      });
    }

    const ppCheck = await verifyWithPayPal(txId, expectedCents);
    if (!ppCheck.ok) {
      return respond(200, {
        verified: false,
        status: currentStatus,
        game,
        orderId,
        message: ppCheck.message,
      });
    }

    const patchUrl =
      `${docUrl}?updateMask.fieldPaths=status` +
      `&updateMask.fieldPaths=paymentTxId` +
      `&updateMask.fieldPaths=updatedAt`;

    const patchRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${googleToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          status: { stringValue: 'CONFIRMED' },
          paymentTxId: { stringValue: String(ppCheck.verifiedTxId) },
          updatedAt: { timestampValue: new Date().toISOString() },
        },
      }),
    });

    if (!patchRes.ok) {
      const errText = await patchRes.text();
      throw new Error(`Firestore update failed (${patchRes.status}): ${errText}`);
    }

    return respond(200, {
      verified: true,
      status: 'CONFIRMED',
      game,
      orderId,
      paymentTxId: ppCheck.verifiedTxId,
      message: 'Payment confirmed!',
    });
  } catch (err) {
    console.error('verify-payment error:', err);
    return respond(500, {
      verified: false,
      status: 'SERVER_ERROR',
      message: err.message || 'Verification failed.',
    });
  }
};
