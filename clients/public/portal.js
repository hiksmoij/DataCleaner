const byId = (id) => document.getElementById(id);
const labels = {
  active: "Aktywna",
  expired: "Wygasła",
  revoked: "Cofnięta",
  unassigned: "Brak przypisanej licencji",
};
const dateFormat = new Intl.DateTimeFormat("pl-PL", { dateStyle: "medium", timeStyle: "short" });
let accounts = [];

function describe({ status, expiresAt }) {
  const term = expiresAt ? " · ważność: " + dateFormat.format(expiresAt) :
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

function updateSelection() {
  const account = selectedAccount();
  byId("selected-license").textContent = account ? describe(account.license) : "Utwórz konto klienta.";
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
  ({ accounts } = await request("admin/accounts"));
  const select = byId("account-select");
  select.replaceChildren(...accounts.map(({ id, login }) => new Option(login, id)));
  if (accounts.some(({ id }) => id === preselect)) select.value = preselect;
  select.disabled = accounts.length === 0;
  updateSelection();
}

function showLogin() {
  hideCode();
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
byId("account-select").addEventListener("change", updateSelection);
byId("grant-product").addEventListener("change", updateSelection);

byId("create-account").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const login = form.elements.login.value.trim().toLowerCase();
  perform(async () => {
    hideCode();
    const created = await request("admin/accounts", "POST", { login });
    showCode(created.code);
    form.reset();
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

refresh().catch((error) => {
  showLogin();
  if (error.status !== 401) byId("error").textContent = error.message;
});
