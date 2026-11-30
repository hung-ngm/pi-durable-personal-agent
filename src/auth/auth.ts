import { waitUntil } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions, isOwnerEmail, ownerEmail } from "./options";

const byEnv = new WeakMap<Env, ReturnType<typeof create>>();

function create(env: Env) {
	return betterAuth(authOptions(env, env.DB, waitUntil));
}

export function getAuth(env: Env) {
	const cached = byEnv.get(env) ?? create(env);
	byEnv.set(env, cached);
	return cached;
}

type Owner = { userId: string; email: string };

export async function sessionOwner(env: Env, request: Request): Promise<Owner | null> {
	const session = await getAuth(env).api.getSession({ headers: request.headers });
	if (session === null || !isOwnerEmail(env, session.user.email)) return null;
	return { userId: session.user.id, email: session.user.email };
}

export async function ownerId(env: Env): Promise<string | null> {
	const email = ownerEmail(env);
	if (email === null) return null;
	const owner = await env.DB.prepare("select id from user where lower(email) = ?")
		.bind(email)
		.first<{ id: string }>();
	return owner?.id ?? null;
}
