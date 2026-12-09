import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./node_modules/wrangler/bin/wrangler.js", import.meta.url));
const cwd = fileURLToPath(new URL(".", import.meta.url));

export function wrangler(args, { capture = false, accountId } = {}) {
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit",
  });
}
