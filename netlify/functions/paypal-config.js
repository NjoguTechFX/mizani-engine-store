exports.handler = async () => {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: process.env.PAYPAL_CLIENT_ID || "",
      env: (process.env.PAYPAL_ENV || "live").toLowerCase()
    })
  };
};
