export type Mode = "chat" | "routine" | "browser";

export type MemorySection = "personal_info" | "profile" | "workstreams";

const MEMORY_TOOLS = [
	"personal_info_update",
	"profile_save",
	"profile_forget",
	"workstreams_find",
	"workstreams_read",
	"workstreams_save",
	"workstreams_forget",
];

const SHARED_TOOLS = [
	"create_routine",
	"list_routines",
	"delete_routine",
	"ask_user",
	"send_message",
	"vault_list",
	"request_vault_setup",
	"web_search",
	"web_fetch",
	"gmail_search",
	"gmail_read_thread",
	"gmail_create_draft",
	"gmail_send",
	"calendar_list_events",
	"calendar_check_availability",
	"calendar_create_event",
	"contacts_search",
	"run_browser",
];

const BROWSER_TOOLS = [
	"manage_browsers",
	"playwright_execute",
	"browser_snapshot",
	"browser_text",
	"browser_find",
	"browser_wait_for",
	"browser_act",
	"computer_action",
	"vault_list",
	"fill_from_vault",
	"capture_browser_image",
	"request_approval",
	"complete_browser_task",
];

export const MODES: Record<Mode, { tools: readonly string[]; sections: readonly MemorySection[] }> = {
	chat: {
		tools: [...MEMORY_TOOLS, ...SHARED_TOOLS],
		sections: ["personal_info", "profile", "workstreams"],
	},
	routine: { tools: SHARED_TOOLS, sections: ["personal_info", "profile"] },
	browser: { tools: BROWSER_TOOLS, sections: ["personal_info"] },
};
