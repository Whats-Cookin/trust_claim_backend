-- A code sent to an email address, for a signer who wants to show they can read mail there.
-- The address and the code are kept only as keyed hashes; rows go after a day.
CREATE TABLE "email_codes" (
    "id" SERIAL PRIMARY KEY,
    -- The answer whose signer asked for the code.
    "claim_id" INTEGER NOT NULL,
    "address_hash" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "email_codes_address_hash_created_at_idx" ON "email_codes"("address_hash", "created_at");
CREATE INDEX "email_codes_claim_id_created_at_idx" ON "email_codes"("claim_id", "created_at");
