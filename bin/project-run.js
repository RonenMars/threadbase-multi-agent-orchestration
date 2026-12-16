#!/usr/bin/env node
// `project-run` (contract §3a). Runs the TypeScript sources in this process through tsx's require hook.
require("tsx/cjs");
require("../src/generic/cli.ts").main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
