#!/usr/bin/env node
import { buildProgram } from './program.js';
import { createScanHandler } from './scan.js';

await buildProgram({ scan: createScanHandler() }).parseAsync(process.argv);
