-- A request link opens one view (src/views): its page, its words and the claim it saves.
-- Null: the older testimonial links at /t/, which stay as they are.
ALTER TABLE "testimonial_requests" ADD COLUMN "view" TEXT;
-- sha256 of the key that brings the person who asked back to their answers. No account needed.
ALTER TABLE "testimonial_requests" ADD COLUMN "owner_key_hash" TEXT;

-- The claims that came back on a request link. One link can bring many.
CREATE TABLE "request_answers" (
    "claim_id" INTEGER PRIMARY KEY,
    "request_id" INTEGER NOT NULL REFERENCES "testimonial_requests"("id") ON DELETE CASCADE,
    -- Set on a claim the signer added later: the answer it adds to.
    "adds_to" INTEGER,
    -- sha256 of the key the signer's own device holds. It lets them add to it or take it down.
    "signer_key_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "request_answers_request_id_idx" ON "request_answers"("request_id");
CREATE INDEX "request_answers_adds_to_idx" ON "request_answers"("adds_to");
-- One answer for one key: the same send tried again finds the answer already saved.
CREATE UNIQUE INDEX "request_answers_one_per_key" ON "request_answers"("signer_key_hash") WHERE "adds_to" IS NULL;
