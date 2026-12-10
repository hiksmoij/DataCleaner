function isHttpsUrl(value) {
  if (typeof value !== "string" || value.length > 300) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validAmount(amount) {
  return Number.isSafeInteger(amount) && amount >= 200 && amount <= 99_999_999;
}

export function commercialOffer(env) {
  if (env.LIVE_SALES_APPROVED !== "yes" || !/^price_[a-z0-9]+$/iu.test(env.STRIPE_LIVE_SUITE_PRICE ?? "")) return null;
  let offer;
  try { offer = JSON.parse(env.LIVE_OFFER_JSON ?? ""); } catch { return null; }
  if (!offer || typeof offer !== "object") return null;
  const { amount, seller, address, email, terms, privacy, withdrawal, termsVersion } = offer;
  if (!validAmount(amount) ||
      typeof seller !== "string" || !seller.trim() || seller.length > 180 ||
      typeof address !== "string" || !address.trim() || address.length > 240 ||
      typeof email !== "string" || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(email) || email.length > 200 ||
      ![terms, privacy, withdrawal].every(isHttpsUrl) ||
      typeof termsVersion !== "string" || !/^[a-z0-9][a-z0-9._-]{0,47}$/iu.test(termsVersion)) return null;
  const invoice = offer.invoice;
  const invoiceEnabled = /^price_[a-z0-9]+$/iu.test(env.STRIPE_LIVE_INVOICE_PRICE ?? "") && validAmount(invoice?.amount) &&
    (invoice.validityDays === null || (Number.isSafeInteger(invoice.validityDays) && invoice.validityDays >= 1 && invoice.validityDays <= 9999));
  return { amount, currency: "pln", interval: "month", seller, address, email, terms, privacy, withdrawal, termsVersion,
    ...(invoiceEnabled ? { invoice: { amount: invoice.amount, validityDays: invoice.validityDays } } : {}) };
}
