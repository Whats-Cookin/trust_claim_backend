-- An email address a sign-in provider (or a confirmation link) proved belongs to
-- the user. One owner per address. OIDC `email_verified` comes from here.
CREATE TABLE "user_email_proofs" (
    "id" SERIAL PRIMARY KEY,
    "user_id" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "verified_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "user_email_proofs_email_key" ON "user_email_proofs"("email");
CREATE INDEX "user_email_proofs_user_id_idx" ON "user_email_proofs"("user_id");

-- The DID a user issues claims as. External DIDs (did:plc from Bluesky sign-in,
-- did:ethr from a wallet signature) carry no key here; custodial did:web DIDs keep
-- an ed25519 key encrypted under LT_CUSTODY_KEY.
CREATE TABLE "user_dids" (
    "user_id" INTEGER PRIMARY KEY,
    "did" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "public_key_multibase" TEXT,
    "encrypted_private_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "user_dids_did_key" ON "user_dids"("did");
