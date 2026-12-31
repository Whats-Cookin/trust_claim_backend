// Signing a claim says what the server witnessed, never that the claim is true.
//
// The proof carries a `witness` record (inside the signed bytes): who we saw make
// the claim, how they proved who they are, and when. A custodial user's claim is
// signed with their own did:web key; every other claim is signed with the server
// key, acting as witness.

import crypto from 'crypto';
import { Claim } from '@prisma/client';
import { LinkedClaim, prepareForSigning } from './sign-linked-claim';
import { custodialSigner, serverDid } from './userIdentity';

export type WitnessVia =
  | 'google-oauth' | 'github-oauth' | 'linkedin-oauth' | 'bluesky-oauth'
  | 'password' | 'ethereum-signature' | 'client-key'
  | 'magic-link' // held a single-use link emailed to the actor
  | 'email-code' // typed back a single-use code emailed to an address of theirs
  | 'server-key' // this server says it itself
  | 'none';

export interface Witness {
  witness: string;     // the server DID that saw the request
  actor: string;       // the DID, client, or "anonymous" that made the claim
  via: WitnessVia;     // how the actor proved who they are
  onBehalfOf?: string; // a client key acting for someone it names
  signerOf?: string;   // a claim whose signer's key the actor held when making this one
  evidence?: string[]; // digestMultibase of each file the claim was made with
  unsignedBy?: string; // the author a document names, who did not make this claim
  typedName?: string;  // the name the actor typed; nobody checked it
  exposure?: string;   // set when the signer made it private
  corrects?: string;   // when the version of this claim that this one takes the place of was signed
  at: string;
}

/**
 * How sure the issuer is the issuer:
 *  3 = their own key signed it; 2 = the server saw them sign in;
 *  1 = an app vouched for them with its client key; 0 = nobody proved anything.
 */
export function issuerLevel(via: WitnessVia, ownKey: boolean): 0 | 1 | 2 | 3 {
  if (ownKey) return 3;
  if (via === 'none') return 0;
  if (via === 'client-key') return 1;
  return 2;
}

/** The fields a signature covers, as they are signed: an empty one, and a 0 in stars, score or amt, is left out. */
export function toLinkedClaim(claim: Partial<Claim>): LinkedClaim {
  return {
    subject: claim.subject!,
    claim: claim.claim!,
    object: claim.object || undefined,
    statement: claim.statement || undefined,
    effectiveDate: claim.effectiveDate || undefined,
    sourceURI: claim.sourceURI || undefined,
    howKnown: claim.howKnown || undefined,
    confidence: claim.confidence ?? undefined,
    aspect: claim.aspect || undefined,
    stars: claim.stars || undefined,
    score: claim.score || undefined,
    amt: claim.amt || undefined,
    unit: claim.unit || undefined,
  };
}

function serverKey(): { keyId: string; privateKey: crypto.KeyObject } {
  const pem = (process.env.SERVER_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!pem) throw new Error('SERVER_PRIVATE_KEY not set');
  return {
    keyId: `${process.env.BASE_URL || 'https://linkedtrust.us'}/keys/server-key-1`,
    privateKey: crypto.createPrivateKey(pem),
  };
}

/** Sign `claim` as witnessed. `userId` is the signed-in person, if any. */
export async function signWitnessedClaim(
  claim: Partial<Claim>,
  witness: Omit<Witness, 'witness' | 'at'>,
  userId?: number
): Promise<string> {
  const custodial = userId ? await custodialSigner(userId) : null;
  const signer = custodial ?? serverKey();
  const created = new Date().toISOString();
  const host = new URL(process.env.BASE_URL || 'https://live.linkedtrust.us').host;
  const fullWitness: Witness = { witness: `did:web:${host}`, ...witness, at: created };
  const proof: Record<string, unknown> = {
    type: 'Ed25519Signature2020',
    created,
    verificationMethod: signer.keyId,
    proofPurpose: 'assertionMethod',
    authenticationMethod: witness.via,
    issuer: claim.issuerId || null,
    issuerLevel: issuerLevel(witness.via, claim.issuerId === serverDid()),
    witness: fullWitness,
  };
  if (signer.privateKey.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be ed25519');
  const message = prepareForSigning(toLinkedClaim(claim), proof as any);
  proof.proofValue = crypto.sign(null, Buffer.from(message), signer.privateKey).toString('base64');
  return JSON.stringify(proof);
}
