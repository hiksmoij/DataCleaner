import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const directory = fileURLToPath(new URL(".", import.meta.url));
const target = new URL("./dist/", import.meta.url);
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
  outfile: "dist/app.js",
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  loader: { ".csv": "text" },
  define: { DATACLEANER_WORKER: JSON.stringify(worker.outputFiles[0].text) },
});

for (const name of ["index.html", "styles.css"]) {
  await copyFile(new URL("static/" + name, import.meta.url), new URL(name, target));
}

const licenses = [];
for (const name of ["fflate", "papaparse", "xlsx"]) {
  const license = await readFile(new URL("node_modules/" + name + "/LICENSE", import.meta.url), "utf8");
  licenses.push(name + "\n\n" + license);
}
await writeFile(new URL("licenses.txt", target), licenses.join("\n\n"));
