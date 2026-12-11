// Compiles src/ to dist/ for the published package, since Node does not strip
// types from files under node_modules, and copies every other file (pages, styles,
// logos, scripts) beside the code that reads it. A checkout runs src/ directly.
import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
rmSync(`${root}/dist`, { recursive: true, force: true });
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
cpSync(`${root}/src`, `${root}/dist`, { recursive: true, filter: (src) => !src.endsWith(".ts") });
