import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

// Fake Docker CLI for the Docker runner's unit tests (no daemon, no containers). Supports the
// three calls the runner makes: `create` (records the arguments, prints an ID), `start --attach`
// (acts out the container's command, driven by --fake-* arguments like the fake scanner), and
// `rm --force` (marks the container removed, which ends a sleeping or flooding "container").
// The first argument is --state=<directory> for the records.
const [stateArg, verb, ...rest] = process.argv.slice(2);
const state = (stateArg ?? '').replace(/^--state=/u, '');
const record = (id) => join(state, `${id}.json`);
const removedMarker = (id) => join(state, `${id}.removed`);

function fakeFlags(command) {
  const flags = new Map();
  for (const arg of command) {
    const match = /^--fake-([a-z]+)=(.*)$/su.exec(arg);
    if (match) flags.set(match[1], match[2]);
  }
  return flags;
}

function untilRemoved(id, onTick) {
  setInterval(() => {
    if (existsSync(removedMarker(id))) process.exit(137);
    onTick?.();
  }, 20);
}

switch (verb) {
  case 'create': {
    const image = rest.findIndex((arg) => arg.startsWith('fake-image'));
    const command = image === -1 ? [] : rest.slice(image + 1);
    const nameIndex = rest.indexOf('--name');
    const name = nameIndex === -1 ? '' : rest[nameIndex + 1];
    if (fakeFlags(command).get('create') === 'fail') {
      process.stderr.write('Error response from daemon: fake create failure');
      process.exit(125);
    }
    const id = randomBytes(32).toString('hex');
    writeFileSync(
      record(id),
      JSON.stringify({ id, name, image: rest[image] ?? '', createArgs: rest, command }),
    );
    process.stdout.write(`${id}\n`);
    break;
  }
  case 'start': {
    const id = rest.at(-1) ?? '';
    const { command, createArgs, image } = JSON.parse(readFileSync(record(id), 'utf8'));
    writeFileSync(join(state, `${id}.started`), '');
    const flags = fakeFlags(command);
    const exit = Number(flags.get('exit') ?? '0');
    const done = (code) => {
      // Like --rm: a container that exits is removed. Exit once stdout is flushed.
      writeFileSync(removedMarker(id), 'exited');
      process.exitCode = code;
    };
    // An image tagged `print-<text>` answers version commands with <text>.
    const isVersionCommand = command[1] === '--version' || command[1] === 'version';
    if (isVersionCommand && image.startsWith('fake-image:print-')) {
      process.stdout.write(`${image.slice('fake-image:print-'.length)}
`);
      done(0);
      break;
    }
    switch (flags.get('mode') ?? 'echo') {
      case 'echo':
        process.stdout.write(JSON.stringify({ command, createArgs, clientEnv: process.env }));
        done(exit);
        break;
      case 'version':
        process.stdout.write(flags.get('version') ?? '');
        done(exit);
        break;
      case 'stderr':
        process.stderr.write(`${'x'.repeat(Number(flags.get('bytes') ?? '100'))}END`);
        done(exit);
        break;
      case 'sleep':
        untilRemoved(id);
        break;
      case 'flood': {
        const chunk = Buffer.alloc(64 * 1024, 97);
        untilRemoved(id, () => {
          process.stdout.write(chunk);
        });
        break;
      }
      default:
        done(99);
    }
    break;
  }
  case 'rm': {
    const target = rest.at(-1) ?? '';
    appendFileSync(join(state, 'rm.log'), `${target}\n`);
    for (const file of readdirSync(state).filter((name) => name.endsWith('.json'))) {
      const { id, name } = JSON.parse(readFileSync(join(state, file), 'utf8'));
      if (id === target || name === target) writeFileSync(removedMarker(id), 'removed');
    }
    break;
  }
  default:
    process.stderr.write(`fake docker: unsupported command ${String(verb)}`);
    process.exit(2);
}
