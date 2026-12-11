import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { bundleLocalFlotilla } from "../src/fleet.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string> };

let tmp = "";
let installed = "";

// Installs the packed tarball the way npx does, under node_modules, with its
// dependencies linked from this checkout so the test needs no network.
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "flotilla-pkg-"));
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--silent", "--pack-destination", tmp], { cwd: ROOT, encoding: "utf8" })) as { filename: string }[];
  installed = join(tmp, "node_modules", ...PKG.name.split("/"));
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", ["-xzf", join(tmp, packed.filename), "-C", installed, "--strip-components=1"]);
  for (const dep of Object.keys(PKG.dependencies)) {
    const link = join(tmp, "node_modules", ...dep.split("/"));
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", ...dep.split("/")), link, "dir");
  }
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test("the published package runs from node_modules", () => {
  const out = execFileSync(process.execPath, [join(installed, "bin", "flotilla.mjs"), "help"], {
    cwd: tmp,
    env: { ...process.env, HOME: join(tmp, "home"), FLOTILLA_CONFIG: join(tmp, "home", "config.json") },
    encoding: "utf8",
  });
  assert.match(out, /flotilla/);
});

test("the published package ships compiled code and the page, not TypeScript", () => {
  const files = execFileSync("find", [".", "-type", "f"], { cwd: installed, encoding: "utf8" }).split("\n").filter(Boolean);
  assert.ok(files.includes("./dist/cli.js"));
  for (const asset of ["ui/index.html", "ui/tree.html", "ui/style.html", "ui/style.css", "ui/logo/favicon.svg", "cloud-move-box.cjs"]) assert.ok(files.includes(`./dist/${asset}`), asset);
  assert.deepEqual(files.filter((f) => f.endsWith(".ts")), []);
});

test("a boat bundle made from the published package carries its compiled code", () => {
  const bundle = bundleLocalFlotilla(installed);
  assert.ok(bundle);
  const entries = JSON.parse(gunzipSync(Buffer.from(bundle.content, "base64")).toString("utf8")) as Record<string, string>;
  assert.ok("bin/flotilla.mjs" in entries);
  assert.ok("dist/cli.js" in entries);
  const cliOnly = JSON.parse(gunzipSync(Buffer.from(bundleLocalFlotilla(installed, { cliOnly: true })!.content, "base64")).toString("utf8")) as Record<string, string>;
  assert.ok("dist/cli.js" in cliOnly);
  assert.equal(Object.keys(cliOnly).some((k) => k.startsWith("dist/ui/")), false);
});
