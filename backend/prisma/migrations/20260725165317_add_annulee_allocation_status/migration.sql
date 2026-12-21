-- Recreate the enum instead of ADD VALUE, which is not allowed in a transaction
-- on PostgreSQL versions before 12.
ALTER TABLE "Allocation"
  ALTER COLUMN "status" DROP DEFAULT;

ALTER TYPE "AllocationStatus" RENAME TO "AllocationStatus_old";
CREATE TYPE "AllocationStatus" AS ENUM ('A_DISTRIBUER', 'DISTRIBUEE', 'ANNULEE');

ALTER TABLE "Allocation"
  ALTER COLUMN "status" TYPE "AllocationStatus"
  USING ("status"::text::"AllocationStatus");

ALTER TABLE "Allocation"
  ALTER COLUMN "status" SET DEFAULT 'A_DISTRIBUER';

DROP TYPE "AllocationStatus_old";
