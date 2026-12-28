// The files of private claims. Our storage bucket answers anyone, whatever a file in it is marked
// as, so these stay out of it: in a folder of this server's own that no web server reads
// (LT_PRIVATE_FILES). Their address in the database, closed:<name>, opens nothing.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CLOSED, isClosed } from './shown';

const NAME = /^[0-9a-f]{32}\.[a-z0-9]{2,5}$/;

function folder(): string {
  const at = process.env.LT_PRIVATE_FILES;
  if (!at || !path.isAbsolute(at)) throw new Error('LT_PRIVATE_FILES must be set to a folder for the files of private claims');
  fs.mkdirSync(at, { recursive: true, mode: 0o700 });
  return at;
}

/** Keeps a file, and gives its address in the database. */
export async function keepClosed(file: Buffer, extension: string): Promise<string> {
  const name = `${crypto.randomBytes(16).toString('hex')}.${extension}`;
  await fs.promises.writeFile(path.join(folder(), name), file, { mode: 0o600, flag: 'wx' });
  return `${CLOSED}${name}`;
}

/** Where a closed file is on this server, or null when it is not one of them. */
export function closedFile(url: string): string | null {
  const name = isClosed(url) ? url.slice(CLOSED.length) : '';
  if (!NAME.test(name)) return null;
  const file = path.join(folder(), name);
  return fs.existsSync(file) ? file : null;
}

export async function readClosed(url: string): Promise<Buffer> {
  const file = closedFile(url);
  if (!file) throw new Error('Not a closed file of ours');
  return fs.promises.readFile(file);
}
