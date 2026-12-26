-- Service keys for the write API (/api/v1), the saved answers that make its
-- requests safe to repeat, and other apps' ids for our records.
--
-- Additive only: three new tables, one new enum, and foreign keys FROM the new
-- tables. No existing table, column or index changes. Every foreign key
-- cascades, so deleting a client, project, invoice or organization works
-- exactly as before.

-- CreateEnum
CREATE TYPE "ExternalRefType" AS ENUM ('CLIENT', 'PROJECT', 'INVOICE');

-- CreateTable
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "scopes" TEXT[],
    "createdById" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "organizationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiIdempotencyKey" (
    "id" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "bodyHash" TEXT NOT NULL,
    "statusCode" INTEGER,
    "answer" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiIdempotencyKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalRef" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "type" "ExternalRefType" NOT NULL,
    "externalId" TEXT NOT NULL,
    "clientId" TEXT,
    "projectId" TEXT,
    "invoiceId" TEXT,
    "organizationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalRef_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ApiKey_hash_key" ON "ApiKey"("hash");

-- CreateIndex
CREATE INDEX "ApiKey_organizationId_idx" ON "ApiKey"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ApiIdempotencyKey_apiKeyId_key_key" ON "ApiIdempotencyKey"("apiKeyId", "key");

-- CreateIndex
CREATE INDEX "ExternalRef_clientId_idx" ON "ExternalRef"("clientId");

-- CreateIndex
CREATE INDEX "ExternalRef_projectId_idx" ON "ExternalRef"("projectId");

-- CreateIndex
CREATE INDEX "ExternalRef_invoiceId_idx" ON "ExternalRef"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalRef_organizationId_source_type_externalId_key" ON "ExternalRef"("organizationId", "source", "type", "externalId");

-- AddForeignKey
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApiIdempotencyKey" ADD CONSTRAINT "ApiIdempotencyKey_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "ApiKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRef" ADD CONSTRAINT "ExternalRef_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRef" ADD CONSTRAINT "ExternalRef_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRef" ADD CONSTRAINT "ExternalRef_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRef" ADD CONSTRAINT "ExternalRef_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- An external reference points at exactly one record, the kind `type` names.
-- (Prisma can't express CHECK constraints; `migrate diff` ignores this one.)
ALTER TABLE "ExternalRef" ADD CONSTRAINT "ExternalRef_target_check" CHECK (
    ("type" = 'CLIENT' AND "clientId" IS NOT NULL AND "projectId" IS NULL AND "invoiceId" IS NULL)
    OR ("type" = 'PROJECT' AND "projectId" IS NOT NULL AND "clientId" IS NULL AND "invoiceId" IS NULL)
    OR ("type" = 'INVOICE' AND "invoiceId" IS NOT NULL AND "clientId" IS NULL AND "projectId" IS NULL)
);

-- Supabase can serve tables in "public" through its data API. These tables
-- hold key hashes and saved answers, so turn row level security on with no
-- policies: the data API's roles (anon, authenticated) get no rows. Prisma is
-- not affected as long as DATABASE_URL and DIRECT_DATABASE_URL use the same
-- database user, as .env.example has them: that user runs this migration, so
-- it owns the tables, and an owner bypasses row level security unless FORCE is
-- set. An app user that isn't the owner needs BYPASSRLS or a policy here;
-- without one only the write API and its settings page fail.
ALTER TABLE "ApiKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ApiIdempotencyKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ExternalRef" ENABLE ROW LEVEL SECURITY;
