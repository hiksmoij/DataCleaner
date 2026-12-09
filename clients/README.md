# DataCleaner customer portal

The portal has its own origin and receives account and license data. The public browser tool runs independently on GitHub Pages. The portal uses Cloudflare Workers and D1.

[Open the customer portal](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/)

Administrators issue an individual access code, set the validity date, revoke a license, or rotate a customer's access code. Rotation ends that customer's sessions. A customer with an active license can download a confirmation. The server checks the role, session expiry, and current license for every protected request. A revocation applies to existing sessions on their next protected request.

Customers with an active license can open the browser cleaner from their account. The cleaner requests a license check before each new import. This request has no file name or contents, and the browser processes and exports the admitted file locally. Opening a new file requires an internet connection to check the license.

## Test locally

Use Node.js 24 and run these commands from the repository root.

```sh
npm ci --prefix browser
npm ci --prefix clients
npm --prefix browser exec -- playwright install chromium
npm test --prefix clients
```

Tests create an isolated local D1 database and generate synthetic accounts in memory. Set `DATACLEANER_URL` to also exercise the public tool after revoking the customer license.

## Deploy and activate the administrator

Install dependencies in `browser` and `clients`, then sign in to a single Cloudflare Workers Free account with `npm exec -- wrangler login` from `clients`. In that directory, run `npm run deploy`. The command bundles the licensed browser cleaner. The script checks billing, uses the account's existing `workers.dev` subdomain or configures one, reuses the portal database when present, deploys the Worker, and applies the D1 migrations. A local production configuration records the database binding.

Run `npm run admin` once to create the administrator. It writes the login details to the repository's ignored `.private/datacleaner-admin-access.txt` file. The database stores access-code hashes and hashes of short-lived session tokens. The browser receives a secure, HTTP-only session cookie.
