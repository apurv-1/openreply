import { prisma } from "@/lib/db/client";

/**
 * Sign-up is closed: only an account that already exists can sign in.
 *
 * openreply runs for one owner. The magic-link provider would otherwise create
 * an account, and a workspace, for any email typed on /login. Returning false
 * here stops that before the link is sent and again when a link is used, so no
 * new user row is ever written.
 */
export async function canSignIn(email: string | null | undefined): Promise<boolean> {
  const address = email?.trim();
  if (!address) return false;
  const user = await prisma.user.findFirst({
    where: { email: { equals: address, mode: "insensitive" } },
    select: { id: true },
  });
  return user !== null;
}
