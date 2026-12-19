#!/usr/bin/env node
/**
 * Development entry point: the API, the web UI, and a standalone worker.
 *
 * The worker runs in its own process on purpose. `tsx watch` restarts the API
 * on every file save, and a "Find new jobs" search executing in that process
 * would die with it; the worker is not watched, so a running search keeps
 * going while you edit. The database lease (`automation/workerLease.ts`)
 * elects one worker, so the API's in-process copy simply waits.
 *
 * The worker runs the code from when it started: restart `pnpm dev` (or just
 * the worker) to give it your latest changes.
 */
import { spawn } from 'node:child_process';

// The worker goes first: it should hold the worker lease before the API boots.
const commands = [
  ['worker', ['--filter', '@ja/server', 'worker']],
  ['server', ['--filter', '@ja/server', 'dev']],
  ['web', ['--filter', '@ja/web', 'dev']],
];

const children = commands.map(([name, args]) => {
  const child = spawn('pnpm', args, { stdio: 'inherit' });
  child.on('error', (error) => console.error(`[dev] could not start ${name}:`, error));
  return child;
});

let stopping = false;
const stop = (signal) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill(signal);
};

// Ctrl-C already reaches the children through the terminal's process group;
// this covers a signal sent to this script alone and lets one exiting child
// take the rest down with it.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
for (const child of children) {
  child.on('exit', (code) => {
    if (stopping) return;
    stop('SIGTERM');
    process.exitCode = code ?? 0;
  });
}
