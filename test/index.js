// Node resolves "node --test test/" as a directory entry point. When the
// runner discovers files itself, leave the individual suites to it.
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');

if (resolve(process.argv[1]) === __dirname) {
  for (const file of readdirSync(__dirname).filter(name => name.endsWith('.test.mjs'))) {
    test(file, () => import('./' + file));
  }
}
