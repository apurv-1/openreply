-- CreateEnum
CREATE TYPE "Platform" AS ENUM ('INSTAGRAM', 'YOUTUBE');

-- CreateEnum
CREATE TYPE "YouTubeReplyStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "platform" "Platform" NOT NULL DEFAULT 'INSTAGRAM',
ADD COLUMN     "youtubeChannelId" TEXT,
ALTER COLUMN "instagramAccountId" DROP NOT NULL,
ALTER COLUMN "dmMessage" DROP NOT NULL;

-- CreateTable
CREATE TABLE "YouTubeChannel" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "tokenError" TEXT,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "YouTubeChannel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "YouTubeReplyLog" (
    "id" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "authorChannelId" TEXT,
    "authorName" TEXT,
    "commentText" TEXT NOT NULL,
    "matchedKeyword" TEXT,
    "replyText" TEXT NOT NULL,
    "replyId" TEXT,
    "status" "YouTubeReplyStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "YouTubeReplyLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "YouTubeChannel_channelId_key" ON "YouTubeChannel"("channelId");

-- CreateIndex
CREATE INDEX "YouTubeChannel_workspaceId_idx" ON "YouTubeChannel"("workspaceId");

-- CreateIndex
CREATE INDEX "YouTubeReplyLog_automationId_status_idx" ON "YouTubeReplyLog"("automationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "YouTubeReplyLog_automationId_commentId_key" ON "YouTubeReplyLog"("automationId", "commentId");

-- CreateIndex
CREATE INDEX "Automation_youtubeChannelId_idx" ON "Automation"("youtubeChannelId");

-- AddForeignKey
ALTER TABLE "YouTubeChannel" ADD CONSTRAINT "YouTubeChannel_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_youtubeChannelId_fkey" FOREIGN KEY ("youtubeChannelId") REFERENCES "YouTubeChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YouTubeReplyLog" ADD CONSTRAINT "YouTubeReplyLog_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One target per platform. Every existing row gets INSTAGRAM from the default
-- and already has an account and a DM, so the constraint holds on existing
-- data. Prisma does not model or diff CHECK constraints, so later migrations
-- leave it alone.
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_platform_target_check" CHECK (
  ("platform" = 'INSTAGRAM' AND "instagramAccountId" IS NOT NULL AND "youtubeChannelId" IS NULL AND "dmMessage" IS NOT NULL)
  OR
  ("platform" = 'YOUTUBE' AND "youtubeChannelId" IS NOT NULL AND "instagramAccountId" IS NULL)
);
