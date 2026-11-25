import { DurableObject } from "cloudflare:workers";

export class UserAgent extends DurableObject<Env> {}
