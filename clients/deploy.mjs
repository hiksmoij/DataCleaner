import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { wrangler } from "./wrangler-cli.mjs";

const identity = JSON.parse(wrangler(["whoami", "--json"], { capture: true }));
if (!identity.loggedIn || identity.accounts.length !== 1) {
  throw new Error("Sign in to one Cloudflare account with Wrangler before deploying.");
}
const accountId = identity.accounts[0].id;
const auth = JSON.parse(wrangler(["auth", "token", "--json"], { capture: true }));
const token = auth.token ?? auth.apiToken ?? auth.api_token;
if (!token) throw new Error("Wrangler did not provide account authentication.");

const accountUrl = "https://api.cloudflare.com/client/v4/accounts/" + accountId;
async function cloudflare(path, method = "GET", data, allowMissing = false) {
  const response = await fetch(accountUrl + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404 && allowMissing) return null;
  const result = await response.json();
  if (!response.ok || !result.success) {
    throw new Error("Cloudflare rejected " + method + " " + path + " (HTTP " + response.status + ").");
  }
  return result.result;
}

const subscriptions = await cloudflare("/subscriptions");
const paidService = subscriptions.some(({ price, rate_plan: plan, state }) => {
  const product = [plan?.id, plan?.public_name, ...(plan?.sets ?? [])].join(" ");
  return /workers|d1/u.test(product.toLowerCase()) && !["Cancelled", "Expired", "Failed"].includes(state) &&
    (Number(price) > 0 || /paid|standard|enterprise/iu.test(product));
});
if (paidService) throw new Error("Use a Cloudflare Workers Free account for this deployment.");
console.log("Cloudflare billing checked for Workers and D1.");

let domain = await cloudflare("/workers/subdomain", "GET", undefined, true);
if (!domain?.subdomain) {
  const subdomain = process.env.DATACLEANER_WORKERS_SUBDOMAIN ?? "hiksmoij-datacleaner";
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(subdomain)) {
    throw new Error("Choose a valid workers.dev subdomain.");
  }
  domain = await cloudflare("/workers/subdomain", "PUT", { subdomain });
}

const config = "wrangler.production.json";
try {
  await copyFile(new URL("./wrangler.jsonc", import.meta.url), new URL(config, import.meta.url), constants.COPYFILE_EXCL);
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}

wrangler(["deploy", "--config", config], { accountId });
wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", config], { accountId });

const url = "https://datacleaner-clients." + domain.subdomain + ".workers.dev/";
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  const result = await fetch(url + "api/ready", { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (result?.ok && (await result.json().catch(() => ({}))).ready) {
    console.log("Customer portal ready at " + url);
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
throw new Error("The portal deployment is still waiting for its public route or database.");
