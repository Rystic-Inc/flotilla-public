#!/usr/bin/env node
import { existsSync } from "node:fs";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(
    `flotilla needs Node.js 22.18 or newer (you have ${process.versions.node}).\n` +
      `Update Node at https://nodejs.org (or run \`nvm install 22\`) and try again.\n`,
  );
  process.exit(1);
}
// A checkout runs its TypeScript; the published package carries only dist/.
const fromSource = existsSync(new URL("../src/cli.ts", import.meta.url));
await import(fromSource ? "../src/cli.ts" : "../dist/cli.js");
