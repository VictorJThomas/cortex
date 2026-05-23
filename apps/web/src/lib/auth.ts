import NextAuth from 'next-auth';
import GitHub from 'next-auth/providers/github';
import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { db, users, accounts, sessions, verificationTokens, workspaces, workspaceMembers } from '@cortex/db';
import { eq } from 'drizzle-orm';

export const { handlers, signIn, signOut, auth } = NextAuth({
  adapter: DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  providers: [
    GitHub({
      clientId: process.env.AUTH_GITHUB_ID!,
      clientSecret: process.env.AUTH_GITHUB_SECRET!,
      authorization: {
        params: { scope: 'read:user user:email repo' },
      },
      profile(profile) {
        const email = (profile.email as string | null)
          ?? `${profile.id}+${profile.login}@users.noreply.github.com`;
        return {
          id: profile.id.toString(),
          name: (profile.name as string | null) ?? (profile.login as string),
          email,
          image: profile.avatar_url as string,
        };
      },
    }),
  ],
  session: { strategy: 'database' },
  callbacks: {
    async session({ session, user }) {
      session.user.id = user.id;
      return session;
    },
    async signIn({ user }) {
      if (!user.id) return true;

      const existing = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.ownerId, user.id))
        .limit(1);

      if (existing.length === 0) {
        const slug = `workspace-${user.id.slice(0, 8)}`;
        const [ws] = await db
          .insert(workspaces)
          .values({
            ownerId: user.id,
            name: `${user.name ?? user.email}'s Workspace`,
            slug,
          })
          .returning();

        await db.insert(workspaceMembers).values({
          workspaceId: ws.id,
          userId: user.id,
          role: 'owner',
        });
      }

      return true;
    },
  },
});
