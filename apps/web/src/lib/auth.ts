import NextAuth from 'next-auth';
import GitHub from 'next-auth/providers/github';
import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { db, users, accounts, sessions, verificationTokens } from '@cortex/db';

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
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
      // GitHub sends `iss` on the callback (RFC 9207); drop this once next-auth's GitHub provider sets it.
      issuer: 'https://github.com/login/oauth',
      checks: ['state'],
      authorization: {
        params: { scope: 'read:user user:email' },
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
  },
});
