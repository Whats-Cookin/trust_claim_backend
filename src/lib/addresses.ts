// The addresses this server gives out for claims, files and accounts, and what one of them is of.
// Nothing here reads the database.

import { getBaseUrl } from './validators';

/** A claim's own address. */
export const claimUri = (id: number): string => `${getBaseUrl()}/claims/${id}`;
/**
 * The person who signed claim `id`, when they gave no identity of their own. It opens the claim and
 * names nobody. A query, not a fragment: the graph pipeline drops fragments, which would make the
 * signer and the claim one node.
 */
export const signerUri = (id: number): string => `${claimUri(id)}?signer`;

/** The number in an address of ours that is made from one: a claim's, its signer's, its pages' and files'. 0 when there is none. */
export function numberIn(uri: string): number {
  const root = `${getBaseUrl()}/`.toLowerCase();
  const path = uri.toLowerCase().startsWith(root) ? uri.slice(root.length) : '';
  return Number(/^(?:[a-z][a-z-]*\/){1,3}(\d{1,9})(?!\w)/i.exec(path)?.[1] ?? 0);
}

/** Where files are served by their number, whatever their address in storage says. */
export const filesUri = (): string => `${getBaseUrl()}/api/images`;
export const fileUri = (imageId: number): string => `${filesUri()}/${imageId}`;

/** An account's page, by its number. */
const ACCOUNT = /^(https?:\/\/[^/]+)\/users?\/(\d+)$/;
export const accountIn = (uri: string): number => Number(uri.startsWith(`${getBaseUrl()}/`) ? ACCOUNT.exec(uri)?.[2] ?? 0 : 0);
/** Every way the account at this address has been written, or none when it is no account's. */
export function accountForms(uri: string): string[] {
  const [, site, id] = ACCOUNT.exec(uri) ?? [];
  if (!id) return [];
  return [`${site}/user/${id}`, `${site}/users/${id}`, `did:web:${new URL(site).host}:u:${id}`, ...(site === getBaseUrl() ? [`user:${id}`, id] : [])];
}
/** How an account is part of the address of a file it uploaded (api/claims.ts, api/video/upload.ts). */
export function accountFolders(uri: string): string[] {
  const id = ACCOUNT.exec(uri)?.[2];
  return id ? [`/images/${uri.replace(/[^a-zA-Z0-9]/g, '_')}/`, `/videos/${id}/`] : [];
}
