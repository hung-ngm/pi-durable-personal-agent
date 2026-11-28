import { APIError, type BetterAuthOptions } from "better-auth";
import { emailOTP } from "better-auth/plugins/email-otp";

export const AUTH_ROUTES = new Set([
	"/api/auth/email-otp/send-verification-otp",
	"/api/auth/sign-in/email-otp",
	"/api/auth/get-session",
	"/api/auth/sign-out",
	"/api/auth/link-social",
	"/api/auth/callback/google",
	"/api/auth/unlink-account",
]);

export const GOOGLE_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/gmail.compose",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/calendar.freebusy",
	"https://www.googleapis.com/auth/contacts.readonly",
];

export function ownerEmail(env: Env): string | null {
	const configured: unknown = env.OWNER_EMAIL;
	return typeof configured === "string" && configured.trim() !== "" ? configured.trim().toLowerCase() : null;
}

export function isOwnerEmail(env: Env, email: unknown): boolean {
	const owner = ownerEmail(env);
	return owner !== null && typeof email === "string" && email.toLowerCase() === owner;
}

export function authOptions(
	env: Env,
	database: BetterAuthOptions["database"],
	background: (promise: Promise<unknown>) => void,
) {
	return {
		database,
		secret: env.BETTER_AUTH_SECRET,
		baseURL: env.BETTER_AUTH_URL,
		socialProviders: {
			google: {
				clientId: env.GOOGLE_CLIENT_ID,
				clientSecret: env.GOOGLE_CLIENT_SECRET,
				accessType: "offline",
				prompt: "select_account consent",
				disableSignUp: true,
				scope: GOOGLE_SCOPES,
			},
		},
		rateLimit: { enabled: true, storage: "database" },
		account: {
			encryptOAuthTokens: true,
			accountLinking: { allowDifferentEmails: true, allowUnlinkingAll: true },
		},
		advanced: {
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
			backgroundTasks: { handler: background },
		},
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						if (!isOwnerEmail(env, user.email)) throw new APIError("FORBIDDEN");
					},
				},
			},
		},
		plugins: [
			emailOTP({
				expiresIn: 300,
				allowedAttempts: 3,
				storeOTP: "hashed",
				async sendVerificationOTP({ email, otp, type }) {
					if (type !== "sign-in" || !isOwnerEmail(env, email)) return;
					await env.EMAIL.send({
						from: env.EMAIL_FROM,
						to: email,
						subject: `Your sign-in code is ${otp}`,
						text: `Your sign-in code is ${otp}. It expires in 5 minutes. If you did not ask for it, ignore this email.`,
					});
				},
			}),
		],
	} satisfies BetterAuthOptions;
}
