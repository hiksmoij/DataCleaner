import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const directory = fileURLToPath(new URL(".", import.meta.url));
const licensed = process.argv.includes("--licensed");
const target = new URL(licensed ? "../clients/public/cleaner/" : "./dist/", import.meta.url);
await mkdir(target, { recursive: true });

const worker = await build({
  absWorkingDir: directory,
  entryPoints: ["src/cleaner-worker.js"],
  bundle: true,
  format: "iife",
  minify: true,
  write: false,
  target: "es2022",
});

await build({
  absWorkingDir: directory,
  entryPoints: ["src/app.js"],
  outfile: fileURLToPath(new URL("app.js", target)),
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  loader: { ".csv": "text" },
  define: {
    DATACLEANER_WORKER: JSON.stringify(worker.outputFiles[0].text),
    DATACLEANER_LICENSED: String(licensed),
  },
});

let html = await readFile(new URL("static/index.html", import.meta.url), "utf8");
if (licensed) {
  html = html.replace('data-access="free"', 'data-access="licensed"')
    .replace("connect-src 'none'", "connect-src 'self'");
}
await writeFile(new URL("index.html", target), html);
await copyFile(new URL("static/styles.css", import.meta.url), new URL("styles.css", target));

const licenses = [];
for (const name of ["fflate", "papaparse", "xlsx"]) {
  const license = await readFile(new URL("node_modules/" + name + "/LICENSE", import.meta.url), "utf8");
  licenses.push(name + "\n\n" + license);
}
await writeFile(new URL("licenses.txt", target), licenses.join("\n\n"));
