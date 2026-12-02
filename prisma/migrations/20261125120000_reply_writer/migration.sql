-- AlterEnum
ALTER TYPE "YouTubeReplyStatus" ADD VALUE 'SKIPPED';

-- CreateEnum
CREATE TYPE "InstagramReplyStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "replyContext" TEXT;

-- CreateTable
CREATE TABLE "InstagramReplyLog" (
    "id" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "commenterId" TEXT NOT NULL,
    "commenterName" TEXT,
    "commentText" TEXT NOT NULL,
    "replyText" TEXT,
    "replyId" TEXT,
    "status" "InstagramReplyStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstagramReplyLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InstagramReplyLog_automationId_status_idx" ON "InstagramReplyLog"("automationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "InstagramReplyLog_automationId_commentId_key" ON "InstagramReplyLog"("automationId", "commentId");

-- AddForeignKey
ALTER TABLE "InstagramReplyLog" ADD CONSTRAINT "InstagramReplyLog_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
