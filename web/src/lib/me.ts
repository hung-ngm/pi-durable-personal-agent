import type { Me } from "../../../shared/contracts";
import { query } from "./store";

export const me = query<Me | null>("/api/me", { fallback: null });
