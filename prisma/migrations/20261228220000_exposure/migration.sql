-- How much of a claim or a node the server shows (src/lib/exposure.ts). A level, not a yes or no:
-- another one is added with ALTER TYPE "Exposure" ADD VALUE, and whatever is not PUBLIC is withheld.
CREATE TYPE "Exposure" AS ENUM ('PUBLIC', 'PRIVATE');
ALTER TABLE "Claim" ADD COLUMN "exposure" "Exposure" NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE "Node" ADD COLUMN "exposure" "Exposure" NOT NULL DEFAULT 'PUBLIC';
-- Every read asks which ones are withheld. They are few.
CREATE INDEX "Claim_withheld_idx" ON "Claim"("id") WHERE "exposure" <> 'PUBLIC';
CREATE INDEX "Node_withheld_idx" ON "Node"("id") WHERE "exposure" <> 'PUBLIC';
