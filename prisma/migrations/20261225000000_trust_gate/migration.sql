-- A claim that arrived with too little trust behind it to be shown publicly.
-- It keeps its id (partner apps reference it), but feeds and subject listings
-- skip it, and the graph pipeline does not process it, until it is released.
CREATE TABLE "claim_holds" (
    "claim_id" INTEGER PRIMARY KEY,
    "reason" TEXT NOT NULL,
    "client_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A domain a user proved they control (DNS TXT record or a file on the site).
CREATE TABLE "user_domain_proofs" (
    "id" SERIAL PRIMARY KEY,
    "user_id" INTEGER NOT NULL,
    "domain" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "method" TEXT,
    "verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "user_domain_proofs_user_domain_key" ON "user_domain_proofs"("user_id", "domain");
CREATE INDEX "user_domain_proofs_domain_idx" ON "user_domain_proofs"("domain");
