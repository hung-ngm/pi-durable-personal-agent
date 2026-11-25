import { Database } from "bun:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { authOptions } from "../src/auth/options";

const output = process.argv[2];
if (output === undefined) throw new Error("Usage: bun scripts/auth-migration.ts <output.sql>");
const env = {
	OWNER_EMAIL: "",
	BETTER_AUTH_SECRET: "x".repeat(32),
	BETTER_AUTH_URL: "http://localhost",
} as Env;
const { compileMigrations } = await getMigrations(authOptions(env, new Database(":memory:"), () => {}));
await Bun.write(output, `${await compileMigrations()}\n`);
console.log(`wrote ${output}`);
