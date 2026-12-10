const byId = (id) => document.getElementById(id);
const labels = {
  active: "Aktywna",
  expired: "Wygasła",
  revoked: "Cofnięta",
  unassigned: "Brak przypisanej licencji",
};
const dateFormat = new Intl.DateTimeFormat("pl-PL", { dateStyle: "medium", timeStyle: "short" });
const productTitles = { datacleaner: "DataCleaner", "invoice-extractor": "Invoice Extractor", suite: "Zestaw narzędzi" };
const activityLabels = {
  created: "Utworzono konto", grant: "Przyznano dostęp", revoke: "Cofnięto dostęp",
  rotated: "Wydano nowy kod", suspended: "Zawieszono konto", resumed: "Przywrócono konto",
};
const billingStates = { open: "Oczekuje na płatność", paid: "Opłacono", expired: "Sesja wygasła", ended: "Zakończono", refunded: "Zwrócono płatność" };
let accounts = [];
let page = 1;
let filter = "";

function describe({ status, expiresAt }) {
  const term = expiresAt ? " do " + dateFormat.format(expiresAt) :
    status === "active" ? " · bezterminowo" : "";
  return labels[status] + term;
}

async function request(path, method = "GET", data, raw = false) {
  const response = await fetch("./api/" + path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || "Serwer jest chwilowo niedostępny.");
    error.status = response.status;
    throw error;
  }
  return raw ? response : response.json();
}

function hideCode() {
  byId("one-time-code").textContent = "";
  byId("new-code").hidden = true;
}

function showCode(code) {
  byId("one-time-code").textContent = code;
  byId("new-code").hidden = false;
}

function selectedAccount() {
  return accounts.find(({ id }) => id === byId("account-select").value);
}

function showEntries(id, entries) {
  byId(id).replaceChildren(...entries.map((text) => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
}

function describeProduct(product) {
  if (!product?.active) return "Brak dostępu";
  const term = product.expiresAt === null ? "bezterminowo" : "do " + dateFormat.format(product.expiresAt);
  const source = { manual: "przyznano ręcznie", "existing-license": "licencja DataCleaner",
    "stripe-test": "Stripe Sandbox", "stripe-live": "subskrypcja Stripe" };
  return "Aktywny " + term + " · " + (source[product.source] || "licencja");
}

function describePayment(payment) {
  const money = new Intl.NumberFormat("pl-PL", { style: "currency", currency: payment.currency.toUpperCase() });
  const amount = payment.amount / (10 ** money.resolvedOptions().maximumFractionDigits);
  const description = [payment.plan === "suite" ? "Zestaw narzędzi" : "Invoice Extractor", money.format(amount)];
  const recentPayment = { failed: "Ostatnia płatność nieudana", refunded: "Ostatnia płatność zwrócona", disputed: "Spór o ostatnią płatność" };
  description.push(payment.state !== "ended" && recentPayment[payment.paymentStatus] || billingStates[payment.state]);
  if (payment.cancellationScheduled) {
    description.push(payment.cancellationAt ? "Koniec " + dateFormat.format(payment.cancellationAt) : "Koniec po opłaconym okresie");
  }
  return description.join(" · ");
}

async function loadCustomer() {
  const account = selectedAccount();
  byId("customer-detail").hidden = true;
  if (!account) return;
  const detail = await request("admin/customer?" + new URLSearchParams({ accountId: account.id }));
  if (selectedAccount()?.id !== detail.id) return;
  showEntries("customer-products", ["datacleaner", "invoice-extractor"].map((id) =>
    productTitles[id] + " · " + describeProduct(detail.products[id])));
  showEntries("customer-billing", detail.billing.length ? detail.billing.map(describePayment) : ["Brak rozliczeń Stripe dla tego konta."]);
  showEntries("customer-activity", detail.activity.length ? detail.activity.map((item) => {
    const fields = [activityLabels[item.action] || item.action, productTitles[item.product], dateFormat.format(item.at), item.actor];
    return fields.filter(Boolean).join(" · ");
  }) : ["Brak zdarzeń w historii."]);
  byId("customer-detail").hidden = false;
}

function updateSelection() {
  const account = selectedAccount();
  byId("selected-license").textContent = account ? describe(account.license) : "Wybierz konto klienta.";
  byId("customer-account-state").textContent = !account ? "" : account.suspended ? "Konto zawieszone" : "Konto aktywne";
  byId("customer-suspend").disabled = !account;
  byId("customer-suspend").textContent = account?.suspended ? "Przywróć konto" : "Zawieś konto";
  byId("expiry").disabled = !account;
  byId("assign").querySelector("button[type=submit]").disabled = !account;
  byId("revoke").disabled = !account || account.license.status !== "active";
  byId("rotate").disabled = !account;
  const grant = account?.grants?.[byId("grant-product").value];
  byId("grant-state").textContent = grant ? describe(grant) : labels.unassigned;
  byId("grant-product").disabled = !account;
  byId("grant-expiry").disabled = !account;
  byId("product-access").querySelector("button[type=submit]").disabled = !account;
  byId("grant-revoke").disabled = grant?.status !== "active";
}

async function loadAccounts(preselect = byId("account-select").value) {
  const params = new URLSearchParams({ q: filter, page: String(page) });
  const listing = await request("admin/accounts?" + params);
  accounts = listing.accounts;
  const pages = Math.max(1, Math.ceil(listing.total / listing.pageSize));
  byId("customer-results").textContent = listing.total ?
    "Znaleziono " + listing.total + " · strona " + page + " z " + pages : "Brak kont pasujących do wyszukiwania.";
  byId("customer-prev").disabled = page <= 1;
  byId("customer-next").disabled = page >= pages;
  const select = byId("account-select");
  select.replaceChildren(...accounts.map(({ id, login, suspended }) => new Option(login + (suspended ? " · zawieszone" : ""), id)));
  if (accounts.some(({ id }) => id === preselect)) select.value = preselect;
  select.disabled = accounts.length === 0;
  if (select.value !== preselect) {
    byId("expiry").value = "";
    byId("grant-expiry").value = "";
  }
  updateSelection();
  await loadCustomer();
}

function showLogin() {
  hideCode();
  filter = "";
  page = 1;
  byId("customer-query").value = "";
  byId("signed-in").hidden = true;
  byId("sign-in").hidden = false;
}

async function refresh() {
  const account = await request("account");
  byId("account-login").textContent = account.login + (account.role === "admin" ? " · administrator" : "");
  byId("sign-in").hidden = true;
  byId("signed-in").hidden = false;
  byId("admin").hidden = account.role !== "admin";
  byId("client").hidden = account.role !== "client";
  if (account.role === "admin") {
    await loadAccounts();
  } else {
    byId("license-state").textContent = describe(account.license);
    byId("open-cleaner").hidden = account.license.status !== "active";
    byId("download").disabled = account.license.status !== "active";
  }
}

let handling = false;
async function perform(action) {
  if (handling) return;
  handling = true;
  byId("error").textContent = "";
  byId("notice").textContent = "";
  try {
    await action();
  } catch (error) {
    if (error.status === 401) showLogin();
    byId("error").textContent = error.message;
  } finally {
    handling = false;
  }
}

byId("sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  form.elements.code.value = "";
  perform(async () => {
    await request("login", "POST", { login: data.login.trim().toLowerCase(), code: data.code.trim() });
    form.reset();
    await refresh();
  });
});
byId("sign-out").addEventListener("click", () => perform(async () => {
  await request("logout", "POST");
  showLogin();
}));
byId("hide-code").addEventListener("click", hideCode);
byId("account-select").addEventListener("change", () => {
  byId("expiry").value = "";
  byId("grant-expiry").value = "";
  updateSelection();
  const selected = selectedAccount()?.id;
  loadCustomer().catch((error) => {
    if (selectedAccount()?.id === selected) byId("error").textContent = error.message;
  });
});
byId("grant-product").addEventListener("change", updateSelection);
byId("customer-search").addEventListener("submit", (event) => {
  event.preventDefault();
  perform(async () => {
    filter = byId("customer-query").value.trim();
    page = 1;
    await loadAccounts();
  });
});
for (const [direction, offset] of [["prev", -1], ["next", 1]]) {
  byId("customer-" + direction).addEventListener("click", () => perform(async () => {
    page += offset;
    await loadAccounts();
  }));
}
byId("customer-suspend").addEventListener("click", () => perform(async () => {
  const customer = selectedAccount();
  if (!customer) return;
  const suspended = !customer.suspended;
  if (suspended && !window.confirm("Zawiesić konto " + customer.login +
      "? Aktywne sesje zostaną zakończone. Ustawienia odnowień znajdziesz w Stripe.")) return;
  await request("admin/customer-status", "PUT", { accountId: customer.id, suspended });
  await loadAccounts(customer.id);
  byId("notice").textContent = suspended ? "Konto zostało zawieszone." : "Konto zostało przywrócone.";
}));

byId("create-account").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const login = form.elements.login.value.trim().toLowerCase();
  perform(async () => {
    hideCode();
    const created = await request("admin/accounts", "POST", { login });
    showCode(created.code);
    form.reset();
    filter = login;
    page = 1;
    byId("customer-query").value = login;
    await loadAccounts(created.id);
    byId("notice").textContent = "Utworzono konto klienta.";
  });
});

byId("assign").addEventListener("submit", (event) => {
  event.preventDefault();
  const accountId = selectedAccount()?.id;
  const expiresAt = new Date(byId("expiry").value).getTime();
  perform(async () => {
    await request("admin/license", "PUT", { accountId, expiresAt });
    await loadAccounts(accountId);
    byId("notice").textContent = "Zapisano licencję.";
  });
});

byId("revoke").addEventListener("click", () => perform(async () => {
  const accountId = selectedAccount()?.id;
  await request("admin/license", "DELETE", { accountId });
  await loadAccounts(accountId);
  byId("notice").textContent = "Cofnięto licencję.";
}));

byId("product-access").addEventListener("submit", (event) => {
  event.preventDefault();
  const accountId = selectedAccount()?.id;
  const product = byId("grant-product").value;
  const value = byId("grant-expiry").value;
  const expiresAt = value ? new Date(value).getTime() : null;
  perform(async () => {
    await request("admin/product-access", "PUT", { accountId, product, expiresAt });
    await loadAccounts(accountId);
    byId("notice").textContent = "Przyznano dostęp do produktu.";
  });
});

byId("grant-revoke").addEventListener("click", () => perform(async () => {
  const accountId = selectedAccount()?.id;
  const product = byId("grant-product").value;
  await request("admin/product-access", "DELETE", { accountId, product });
  await loadAccounts(accountId);
  byId("notice").textContent = "Cofnięto dostęp do produktu.";
}));

byId("rotate").addEventListener("click", () => perform(async () => {
  hideCode();
  const { code } = await request("admin/rotate", "POST", { accountId: selectedAccount()?.id });
  showCode(code);
  await loadCustomer();
  byId("notice").textContent = "Wydano nowy kod dostępu.";
}));

byId("download").addEventListener("click", () => perform(async () => {
  let response;
  try {
    response = await request("license/download", "GET", undefined, true);
  } catch (error) {
    if (error.status === 403) await refresh();
    throw error;
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = "licencja-datacleaner.txt";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));

request("products").then(({ environment }) => { byId("sandbox-banner").hidden = environment !== "sandbox"; }).catch(() => undefined);
refresh().catch((error) => {
  showLogin();
  if (error.status !== 401) byId("error").textContent = error.message;
});
