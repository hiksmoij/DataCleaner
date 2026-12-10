import { access, readFile, writeFile } from "node:fs/promises";
import { wrangler } from "./wrangler-cli.mjs";

const sandbox = process.argv[2] === "--sandbox";
if (process.argv[2] && !sandbox) throw new Error("Use --sandbox for the separate test deployment.");
const name = sandbox ? "datacleaner-sandbox" : "datacleaner-clients";
const config = sandbox ? "wrangler.sandbox.json" : "wrangler.production.json";
const configUrl = new URL(config, import.meta.url);
const deployment = JSON.parse(await readFile(new URL("./wrangler.jsonc", import.meta.url), "utf8"));
deployment.vars = { PORTAL_ENVIRONMENT: "public" };
if (sandbox) {
  const suitePrice = process.env.DATACLEANER_SANDBOX_SUITE_PRICE;
  if (!/^price_[A-Za-z0-9]+$/u.test(suitePrice ?? "")) throw new Error("Set DATACLEANER_SANDBOX_SUITE_PRICE to the Sandbox price ID.");
  deployment.name = name;
  deployment.vars = { PORTAL_ENVIRONMENT: "sandbox", BILLING_MODE: "sandbox", STRIPE_TEST_SUITE_PRICE: suitePrice };
  deployment.d1_databases[0].database_name = name;
  deployment.ratelimits[0].namespace_id = "718382";
}

await access(new URL("./public/invoice/workspace/app.js", import.meta.url)).catch(() => {
  throw new Error("Stage the tested Invoice Extractor build from its repository before deploying the portal.");
});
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

let previousBindings = [];
try {
  const previous = JSON.parse(await readFile(configUrl, "utf8"));
  previousBindings = previous.d1_databases ?? [];
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const databases = JSON.parse(wrangler(["d1", "list", "--json"], { capture: true, accountId }));
for (const binding of deployment.d1_databases) {
  const saved = previousBindings.find((candidate) =>
    candidate.binding === binding.binding && candidate.database_name === binding.database_name);
  const existing = databases.find((database) => database.name === binding.database_name);
  if (saved?.database_id && saved.database_id !== existing?.uuid) {
    throw new Error("The existing D1 database does not match the saved " + name + " binding.");
  }
  if (existing?.uuid) {
    binding.database_id = existing.uuid;
    console.log("Reusing the existing " + binding.database_name + " database.");
  }
}
await writeFile(configUrl, JSON.stringify(deployment, null, 2) + "\n");

const migrations = ["d1", "migrations", "apply", "DB", "--remote", "--config", config];
const existingDatabase = deployment.d1_databases.some(({ binding, database_id }) => binding === "DB" && database_id);
if (existingDatabase) wrangler(migrations, { accountId });
wrangler(["deploy", "--config", config], { accountId });
if (!existingDatabase) wrangler(migrations, { accountId });

const url = "https://" + name + "." + domain.subdomain + ".workers.dev/";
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
