const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const PACK_PRICES_CENTS = {
  STARTER_STACK: 99,
  CLUB_BAG: 249,
  GRANDMASTER_CHEST: 499,
  ROYAL_VAULT: 999,
  SOVEREIGN_TREASURY: 1999
};

function getDb(game) {
  const isLudo = game === "ludo";
  const appName = isLudo ? "ludo" : "checkers";
  const saRaw = isLudo
    ? process.env.LUDO_FIREBASE_SERVICE_ACCOUNT_JSON
    : process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!saRaw) {
    throw new Error(`Missing service account env var for ${appName}`);
  }
  const existing = getApps().find((a) => a.name === appName);
  const app = existing || initializeApp({ credential: cert(JSON.parse(saRaw)) }, appName);
  const dbId = isLudo
    ? (process.env.LUDO_FIRESTORE_DB || "ai-studio-android-royallud-b4f42c45-062b-4e38-88e4-5cea4c9b712b")
    : (process.env.CHECKERS_FIRESTORE_DB || "ai-studio-android-crownche-0ff4d1ec-2699-417d-b5fb-0dd7cd0b190e");
  return getFirestore(app, dbId);
}

async function getPayPalToken(baseUrl) {
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString("base64");
  const res = await fetch(`${baseUrl}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials"
  });
  if (!res.ok) throw new Error("PayPal auth failed");
  const data = await res.json();
  return data.access_token;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Method Not Allowed" };
  try {
    const body = JSON.parse(event.body || "{}");
    const game = String(body.game || "checkers").toLowerCase() === "ludo" ? "ludo" : "checkers";
    const { orderId, userId, packId, paypalOrderId, paymentTxId } = body;
    if (!orderId || !userId || !packId) {
      return { statusCode: 400, body: JSON.stringify({ verified: false, message: "Missing order details." }) };
    }

    const expectedCents = PACK_PRICES_CENTS[packId];
    if (!expectedCents) {
      return { statusCode: 400, body: JSON.stringify({ verified: false, message: "Unknown coin pack." }) };
    }

    const db = getDb(game);
    const orderRef = db.collection("users").document(userId).collection("coinOrders").document(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      return { statusCode: 404, body: JSON.stringify({ verified: false, message: "Order not found." }) };
    }
    const currentStatus = orderSnap.get("status");
    if (currentStatus === "CONFIRMED" || currentStatus === "CREDITED") {
      return { statusCode: 200, body: JSON.stringify({ verified: true, status: currentStatus, message: "Payment already confirmed!" }) };
    }

    const envMode = (process.env.PAYPAL_ENV || "live").toLowerCase();
    const baseUrl = envMode === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
    const token = await getPayPalToken(baseUrl);

    let capture = null;
    if (paypalOrderId) {
      const capRes = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
      });
      const capData = await capRes.json();
      capture = capData?.purchase_units?.[0]?.payments?.captures?.[0];
      if (!capture) {
        const getRes = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const getData = await getRes.json();
        capture = getData?.purchase_units?.[0]?.payments?.captures?.[0];
      }
    } else if (paymentTxId) {
      const txRes = await fetch(`${baseUrl}/v2/payments/captures/${encodeURIComponent(paymentTxId.trim())}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (txRes.ok) capture = await txRes.json();
    }

    if (!capture || capture.status !== "COMPLETED") {
      return { statusCode: 200, body: JSON.stringify({ verified: false, status: "PENDING_PAYMENT", message: "Payment not completed yet." }) };
    }

    const paidCents = Math.round(parseFloat(capture.amount?.value || "0") * 100);
    if (capture.amount?.currency_code !== "USD" || paidCents < expectedCents) {
      return { statusCode: 400, body: JSON.stringify({ verified: false, status: "PENDING_PAYMENT", message: "Amount mismatch." }) };
    }

    const usedRef = db.collection("usedPayPalTransactions").document(capture.id);
    await db.runTransaction(async (tx) => {
      const usedSnap = await tx.get(usedRef);
      if (usedSnap.exists && usedSnap.get("orderId") !== orderId) {
        throw new Error("Transaction ID already used for another order.");
      }
      tx.set(usedRef, { orderId, userId, packId, game, createdAt: FieldValue.serverTimestamp() });
      tx.update(orderRef, { status: "CONFIRMED", paymentTxId: capture.id, updatedAt: FieldValue.serverTimestamp() });
    });

    const gameLabel = game === "ludo" ? "3D Ludo" : "3D Checkers";
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verified: true, status: "CONFIRMED", message: `Payment confirmed! Coins are ready in ${gameLabel}.` })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ verified: false, status: "PENDING_PAYMENT", message: err.message }) };
  }
};
