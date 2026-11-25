import { waitUntil } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions, isOwnerEmail } from "./options";

let cached: ReturnType<typeof create> | undefined;

function create(env: Env) {
	return betterAuth(authOptions(env, env.DB, waitUntil));
}

export function getAuth(env: Env) {
	cached ??= create(env);
	return cached;
}

type Owner = { userId: string; email: string };

export async function sessionOwner(env: Env, request: Request): Promise<Owner | null> {
	const session = await getAuth(env).api.getSession({ headers: request.headers });
	if (session === null || !isOwnerEmail(env, session.user.email)) return null;
	return { userId: session.user.id, email: session.user.email };
}
