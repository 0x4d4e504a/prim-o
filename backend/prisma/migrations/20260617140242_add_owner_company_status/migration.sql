-- CreateEnum
CREATE TYPE "CompanyStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- Recreate the enum instead of ADD VALUE, which is not allowed in a transaction
-- on PostgreSQL versions before 12.
ALTER TYPE "Role" RENAME TO "Role_old";
CREATE TYPE "Role" AS ENUM ('ADMIN', 'OWNER', 'MANAGER', 'EMPLOYEE');

ALTER TABLE "User"
  ALTER COLUMN "role" TYPE "Role"
  USING ("role"::text::"Role");

DROP TYPE "Role_old";

-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "status" "CompanyStatus" NOT NULL DEFAULT 'PENDING';

-- AlterTable
ALTER TABLE "CompanyInviteCode" ADD COLUMN     "role" "Role" NOT NULL DEFAULT 'EMPLOYEE';

-- UpdateData
UPDATE "Company" SET "status" = 'APPROVED';