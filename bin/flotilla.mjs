#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(
    `flotilla needs Node.js 22.18 or newer (you have ${process.versions.node}).\n` +
      `Update Node at https://nodejs.org (or run \`nvm install 22\`) and try again.\n`,
  );
  process.exit(1);
}
await import("../src/cli.ts");
