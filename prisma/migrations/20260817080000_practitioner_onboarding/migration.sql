-- CreateEnum
CREATE TYPE "PractitionerApplicationState" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AuditActorClass" AS ENUM ('DEV', 'STAFF');

-- CreateEnum
CREATE TYPE "AuditOutcome" AS ENUM ('SERVED', 'REFUSED');

-- AlterTable: join codes are backfilled without assigning any users to organizations.
ALTER TABLE "organizations" ADD COLUMN "join_code" TEXT;
UPDATE "organizations"
SET "join_code" = replace(gen_random_uuid()::text, '-', '')
WHERE "join_code" IS NULL;
ALTER TABLE "organizations" ALTER COLUMN "join_code" SET NOT NULL;
CREATE UNIQUE INDEX "organizations_join_code_key" ON "organizations"("join_code");

-- CreateTable
CREATE TABLE "practitioner_applications" (
    "id" TEXT NOT NULL,
    "applicant_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "job_title" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "affiliation_evidence" TEXT NOT NULL,
    "state" "PractitionerApplicationState" NOT NULL DEFAULT 'PENDING',
    "deciding_developer_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "practitioner_applications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "practitioner_applications_email_state_idx" ON "practitioner_applications"("email", "state");
CREATE INDEX "practitioner_applications_organization_id_state_created_at_idx" ON "practitioner_applications"("organization_id", "state", "created_at" DESC);
CREATE INDEX "practitioner_applications_deciding_developer_id_idx" ON "practitioner_applications"("deciding_developer_id");
CREATE UNIQUE INDEX "practitioner_applications_pending_email_key" ON "practitioner_applications" (lower("email")) WHERE "state" = 'PENDING';

ALTER TABLE "practitioner_applications" ADD CONSTRAINT "practitioner_applications_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "practitioner_applications" ADD CONSTRAINT "practitioner_applications_deciding_developer_id_fkey" FOREIGN KEY ("deciding_developer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "staff_accounts" ADD COLUMN "application_id" TEXT;
CREATE UNIQUE INDEX "staff_accounts_application_id_key" ON "staff_accounts"("application_id");
ALTER TABLE "staff_accounts" ADD CONSTRAINT "staff_accounts_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "practitioner_applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable: intentionally no details/content column.
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_class" "AuditActorClass" NOT NULL,
    "actor_organization_id" TEXT,
    "action" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "subject_ids" TEXT[] NOT NULL,
    "export_format" TEXT,
    "subject_count" INTEGER NOT NULL DEFAULT 0,
    "outcome" "AuditOutcome" NOT NULL,
    "ip_address" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at" DESC);
CREATE INDEX "audit_logs_actor_id_created_at_idx" ON "audit_logs"("actor_id", "created_at" DESC);
CREATE INDEX "audit_logs_actor_organization_id_created_at_idx" ON "audit_logs"("actor_organization_id", "created_at" DESC);
CREATE INDEX "audit_logs_subject_ids_gin_idx" ON "audit_logs" USING GIN ("subject_ids");
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_organization_id_fkey" FOREIGN KEY ("actor_organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION reject_audit_log_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs rows are immutable' USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_immutable
BEFORE UPDATE OR DELETE ON "audit_logs"
FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();

REVOKE UPDATE, DELETE ON "audit_logs" FROM PUBLIC;