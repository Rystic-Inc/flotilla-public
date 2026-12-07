# flotilla-tree-sandbox

A throwaway sample repo for flotilla's end-to-end tree check.
Its pull requests are made by boats during harness runs; each run opens them
against its own base branch `run/<id>`, cut from the `seed` tag.

Two small parts, each with failing tests:

1. `src/slugify.js`: `slugify(text)` turns "Hello, World!" into "hello-world".
2. `src/wordcount.js`: `wordCount(text)` counts words separated by whitespace.

`npm test` runs both; `npm run test:slugify` and `npm run test:wordcount` run one part each.
No part needs to change `package.json`, so the two parts' pull requests never conflict.
