import { readFileSync, writeFileSync } from 'node:fs';

// Fake scanner for the local runner's tests (never a real scan). Behaviour is chosen by
// --fake-<name>=<value> arguments; every other argument is echoed back.
const flags = new Map();
const args = [];
for (const arg of process.argv.slice(2)) {
  const match = /^--fake-([a-z]+)=(.*)$/su.exec(arg);
  if (match) flags.set(match[1], match[2]);
  else args.push(arg);
}
const exit = Number(flags.get('exit') ?? '0');
// --fake-pidfile=<path>: record this process's ID, so a test can check it was killed.
if (flags.has('pidfile')) writeFileSync(flags.get('pidfile'), String(process.pid));

// Answer version commands (`--version`, `version`) when a version was given.
if (flags.has('version') && (args.includes('--version') || args.includes('version'))) {
  process.stdout.write(flags.get('version') ?? '');
  process.exit(0);
}

switch (flags.get('mode') ?? 'echo') {
  case 'echo':
    process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), env: process.env }));
    process.exitCode = exit;
    break;
  case 'version':
    process.stdout.write(flags.get('version') ?? '');
    process.exitCode = exit;
    break;
  case 'file':
    // Print a prepared scanner report, as if this were the scanner.
    process.stdout.write(readFileSync(flags.get('file') ?? '', 'utf8'));
    process.exitCode = exit;
    break;
  case 'stderr':
    process.stderr.write(`${'x'.repeat(Number(flags.get('bytes') ?? '100'))}END`);
    process.exitCode = exit;
    break;
  case 'sleep':
    setInterval(() => {}, 1000);
    break;
  case 'flood': {
    const chunk = Buffer.alloc(64 * 1024, 97);
    const pump = () => {
      while (process.stdout.write(chunk)) {
        // keep writing until the pipe is full
      }
      process.stdout.once('drain', pump);
    };
    pump();
    break;
  }
  case 'split-utf8': {
    // A three-character string whose second character is cut between two writes.
    const bytes = Buffer.from([0xe6, 0x97, 0xa5, 0xe6, 0x9c, 0xac, 0xe8, 0xaa, 0x9e]);
    process.stdout.write(bytes.subarray(0, 4));
    setTimeout(() => process.stdout.write(bytes.subarray(4)), 50);
    break;
  }
  default:
    process.exitCode = 99;
}
