import "server-only";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { nextCookies } from "better-auth/next-js";
import { username } from "better-auth/plugins";
import { ObjectId } from "mongodb";
import { getMongoClient } from "@/db/server/mongo";
import { serverEnv } from "@/lib/env";
import { resetLinkFor, trustedOriginsFor } from "@/server/app-origins";
import { sendMail } from "@/server/mail";
import { resetPasswordMail } from "@/server/mail-templates";
import { ensureUserIndexes } from "@/server/sync/collections";
import { supportSignIn } from "./support-sign-in";

async function createAuth() {
  const env = serverEnv();
  const client = await getMongoClient();
  const db = client.db(env.MONGODB_DB);

  // The Mongo adapter does not create indexes; usernames must be unique across stores. (Skipped when
  // SKIP_RUNTIME_INDEXES=1: `pnpm db:indexes` builds the same ones.)
  if (process.env.SKIP_RUNTIME_INDEXES !== "1") await ensureUserIndexes(db);

  // A pharmacy's mail opens the pharmacy address (nothing to look up while there is none).
  const shopLink = async (user: object, url: string): Promise<string> => {
    const { storeId } = user as { storeId?: string };
    if (!env.PHARMACY_APP_URL || !storeId) return url;
    const store = await db
      .collection<{ _id: string; businessType?: string }>("stores")
      .findOne({ _id: storeId }, { projection: { businessType: 1 } });
    return resetLinkFor(url, store?.businessType, env);
  };

  return betterAuth({
    appName: "Trade Hishab",
    // A person's name and username are changed by the owner (staff screen) and by nobody else:
    // the sign-in service's own "update my profile" is switched off, or anyone could take
    // another person's name on the lock screen and in the audit log.
    disabledPaths: ["/update-user", "/change-email", "/delete-user"],
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    // The pharmacy address, and whatever address the request itself was sent to.
    trustedOrigins: (request) => trustedOriginsFor(request, env),
    database: mongodbAdapter(db, { client }),
    // Accounts are created only by our own onboarding/staff routes (a user belongs to a store).
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 8,
      // "Forgot password": a link by email, valid for an hour. Someone who sets a new password is
      // signed out everywhere. (Staff and older owners have no real email: they ask the owner or
      // the developer, who can set a password for them.)
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        await sendMail({
          to: user.email,
          ...resetPasswordMail(user.name, await shopLink(user, url)),
        });
      },
    },
    user: {
      additionalFields: {
        storeId: { type: "string", required: true, input: false },
        role: {
          type: "string",
          required: true,
          input: false,
          defaultValue: "cashier",
        },
        isActive: {
          type: "boolean",
          required: false,
          input: false,
          defaultValue: true,
        },
      },
    },
    session: {
      // Shop terminals stay signed in for a long time; offline unlock (Phase 6) covers the gaps.
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    // A deactivated person cannot start a new session (existing ones are ended when they are
    // deactivated), so their password stops working at once.
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const user = ObjectId.isValid(session.userId)
              ? await db
                  .collection("user")
                  .findOne({ _id: new ObjectId(session.userId) })
              : null;
            if (user?.isActive === false) return false;
          },
        },
      },
    },
    // Brute-force protection stays on in production. Counters live in the database so they hold
    // across serverless instances. Only the e2e suite opts out, with an explicit variable.
    rateLimit: {
      storage: "database",
      // Support sign-in (an operator's password opens any shop): very few tries.
      customRules: { "/support/sign-in": { window: 60, max: 5 } },
      ...(process.env.E2E_DISABLE_RATE_LIMIT === "1" ? { enabled: false } : {}),
    },
    plugins: [
      username({ minUsernameLength: 3, maxUsernameLength: 30 }),
      supportSignIn(db),
      nextCookies(),
    ],
  });
}

export type Auth = Awaited<ReturnType<typeof createAuth>>;

const g = globalThis as unknown as { __auth?: Promise<Auth> };

export function getAuth(): Promise<Auth> {
  if (!g.__auth) {
    g.__auth = createAuth().catch((error) => {
      g.__auth = undefined;
      throw error;
    });
  }
  return g.__auth;
}
