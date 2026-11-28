export type Mode = "chat" | "routine" | "browser";

export type MemorySection = "personal_info" | "profile" | "workstreams";

export const SECTIONS: Record<Mode, readonly MemorySection[]> = {
	chat: ["personal_info", "profile", "workstreams"],
	routine: ["personal_info", "profile"],
	browser: ["personal_info"],
};
