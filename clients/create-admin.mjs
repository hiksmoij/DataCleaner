import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { wrangler } from "./wrangler-cli.mjs";

const options = { capture: true };
const cli = ["d1", "execute", "DB", "--remote", "--json", "--config", "wrangler.production.json", "--command"];
const existing = JSON.parse(wrangler([...cli, "SELECT id FROM accounts WHERE role = 'admin' LIMIT 1"], options));
if (existing.some(({ results }) => results?.length)) throw new Error("The portal already has an administrator.");

const login = "administrator";
const code = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(code).digest("hex");
const privateFolder = new URL("../.private/", import.meta.url);
const access = new URL("datacleaner-admin-access.txt", privateFolder);
await mkdir(privateFolder, { recursive: true, mode: 0o700 });
await writeFile(access, "Identyfikator: " + login + "\nKod dostępu: " + code + "\n",
  { mode: 0o600, flag: "wx" });

const statement = "INSERT INTO accounts (id, login, code_hash, role) SELECT '" +
  randomUUID() + "', '" + login + "', '" + hash + "', 'admin' " +
  "WHERE NOT EXISTS (SELECT id FROM accounts WHERE role = 'admin') RETURNING id";
const result = JSON.parse(wrangler([...cli, statement], options));
if (!result.some(({ results }) => results?.length)) {
  throw new Error("Administrator creation did not complete. Check the existing account state.");
}
console.log("Administrator created. Access details are in " + fileURLToPath(access));
