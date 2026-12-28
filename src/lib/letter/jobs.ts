// Runs the work on letter files (files.ts) in a process of its own, with a limit on its time and
// its memory: a file that hangs or fills it takes nobody else's page down.

import { fork } from 'child_process';
import * as files from './files';
import { FileProblem } from './files';

const TIME_MS = 30_000;
const MEMORY_MB = 512;
const AT_ONCE = 3;

type Work = Pick<typeof files, 'readUpload' | 'pagePictures' | 'writeLetter' | 'signPdf'>;
interface Reply { done?: unknown; problem?: string; error?: string }

let running = 0;
const waiting: (() => void)[] = [];
async function turn(): Promise<void> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
}
function nextTurn(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

async function inOwnProcess(name: string, args: unknown[]): Promise<unknown> {
  await turn();
  try {
    return await new Promise((resolve, reject) => {
      const child = fork(__filename, [], {
        serialization: 'advanced',
        execArgv: [`--max-old-space-size=${MEMORY_MB}`, ...(__filename.endsWith('.ts') ? ['-r', 'ts-node/register/transpile-only'] : [])],
        // It needs no key and no password.
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const late = setTimeout(() => child.kill('SIGKILL'), TIME_MS);
      child.on('message', ({ done, problem, error }: Reply) => {
        clearTimeout(late);
        child.kill();
        if (problem) reject(new FileProblem(problem));
        else if (error) {
          console.error(`${name}:`, error);
          reject(new Error('Could not work on this letter')); // the reply to a caller names no file of ours
        }
        else resolve(done);
      });
      child.on('error', reject);
      // After an answer this changes nothing. Stopped by a limit, it was the file; anything else is ours.
      child.on('exit', (code, signal) => {
        clearTimeout(late);
        reject(signal ? new FileProblem('unreadable') : new Error(`${name} stopped with code ${code}`));
      });
      child.send({ name, args });
    });
  } finally {
    nextTurn();
  }
}

const job = <K extends keyof Work>(name: K) =>
  ((...args: unknown[]) => inOwnProcess(name, args)) as unknown as Work[K];

export const readUpload = job('readUpload');
export const pagePictures = job('pagePictures');
export const writeLetter = job('writeLetter');
export const signPdf = job('signPdf');

if (require.main === module) {
  process.on('message', async ({ name, args }: { name: keyof Work; args: unknown[] }) => {
    let reply: Reply;
    try {
      reply = { done: await (files[name] as (...a: unknown[]) => Promise<unknown>)(...args) };
    } catch (error: any) {
      reply = error instanceof FileProblem ? { problem: error.message } : { error: String(error?.stack || error) };
    }
    process.send!(reply);
  });
}
