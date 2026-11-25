import { APIError, type BetterAuthOptions } from "better-auth";
import { emailOTP } from "better-auth/plugins/email-otp";

export const AUTH_ROUTES = new Set([
	"/api/auth/email-otp/send-verification-otp",
	"/api/auth/sign-in/email-otp",
	"/api/auth/get-session",
	"/api/auth/sign-out",
]);

export function isOwnerEmail(env: Env, email: string): boolean {
	return env.OWNER_EMAIL !== "" && email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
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
