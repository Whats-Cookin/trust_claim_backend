-- Who submitted each credential. Replace and replace-by-subject are allowed only
-- for the account that submitted the credential being replaced.
CREATE TABLE "credential_submitters" (
    "credential_id" TEXT PRIMARY KEY,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "credential_submitters_user_id_idx" ON "credential_submitters"("user_id");
