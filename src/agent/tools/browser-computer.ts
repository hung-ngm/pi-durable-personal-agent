import {
	arr,
	bool,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from "@earendil-works/pi-schema";
import type { ComputerAction, Screenshot } from "../../integrations/kernel";
import {
	type BrowserDeps,
	captureScreenshot,
	closedIfGone,
	failureMessage,
	type KernelFailure,
	sessionFor,
	sessionId,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const HOLD_KEYS = opt(
	arr(str(), { maxItems: 4, description: "Modifier keys to hold, such as Ctrl or Shift." }),
);

const COMPUTER_ACTION = union([
	obj({
		type: lit("click_mouse"),
		x: num(),
		y: num(),
		button: opt(oneOf(["left", "right", "middle"])),
		click_type: opt(oneOf(["down", "up", "click"])),
		num_clicks: opt(int({ minimum: 1, maximum: 3 })),
		hold_keys: HOLD_KEYS,
	}),
	obj({ type: lit("move_mouse"), x: num(), y: num(), hold_keys: HOLD_KEYS }),
	obj({
		type: lit("type_text"),
		text: str({ maxLength: 4000 }),
		delay: opt(int({ minimum: 0, maximum: 250, description: "Milliseconds between keystrokes." })),
	}),
	obj({
		type: lit("press_key"),
		keys: arr(str({ minLength: 1 }), {
			minItems: 1,
			maxItems: 10,
			description: 'X11 key names or combinations, such as "Return", "Tab" or "Ctrl+t".',
		}),
		duration: opt(int({ minimum: 0, maximum: 2000, description: "Milliseconds to hold the keys." })),
		hold_keys: HOLD_KEYS,
	}),
	obj({
		type: lit("scroll"),
		x: num(),
		y: num(),
		delta_x: opt(int({ minimum: -50, maximum: 50, description: "Wheel units; positive scrolls right." })),
		delta_y: opt(int({ minimum: -50, maximum: 50, description: "Wheel units; positive scrolls down." })),
		hold_keys: HOLD_KEYS,
	}),
	obj({
		type: lit("drag_mouse"),
		path: arr(arr(num(), { minItems: 2, maxItems: 2 }), {
			minItems: 2,
			maxItems: 50,
			description: "Points [x, y] to drag through.",
		}),
		button: opt(oneOf(["left", "middle", "right"])),
		delay: opt(int({ minimum: 0, maximum: 2000 })),
		steps_per_segment: opt(int({ minimum: 1, maximum: 50 })),
		step_delay_ms: opt(int({ minimum: 0, maximum: 250 })),
		hold_keys: HOLD_KEYS,
	}),
	obj({ type: lit("set_cursor"), hidden: bool() }),
	obj({ type: lit("sleep"), duration_ms: int({ minimum: 0, maximum: 2000 }) }),
	obj({ type: lit("write_clipboard"), text: str({ maxLength: 4000 }) }),
	obj({ type: lit("read_clipboard") }),
	obj({
		type: lit("screenshot"),
		region: opt(
			obj({
				x: int({ minimum: 0 }),
				y: int({ minimum: 0 }),
				width: int({ minimum: 1 }),
				height: int({ minimum: 1 }),
			}),
		),
	}),
	obj({ type: lit("get_mouse_position") }),
]);

type ComputerArgs = Static<typeof COMPUTER_ACTION>;

export function computerTool(deps: BrowserDeps) {
	return appTool({
		name: "computer_action",
		modes: ["browser"],
		risk: "audit",
		description:
			"Last resort after playwright_execute and the ref tools: run 1 to 20 mouse, keyboard, clipboard and screenshot actions in order on one browser. Coordinates are pixels in the latest screenshot. Keep each sleep at or below 2000 ms. Put a screenshot last when you need to see the result; the last screenshot is attached as an image.",
		parameters: obj({
			session_id: sessionId,
			actions: arr(COMPUTER_ACTION, { minItems: 1, maxItems: 20 }),
		}),
		async execute(args, api) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			const id = owned.session.id;
			const total = args.actions.length;
			const notes: string[] = [];
			const pending: ComputerAction[] = [];
			let done = 0;
			let image: Screenshot | undefined;

			const queue = (action: ComputerAction) => {
				pending.push(action);
				return null;
			};
			const flush = async (): Promise<KernelFailure | null> => {
				if (pending.length === 0) return null;
				const actions = pending.splice(0);
				const ran = await deps.browsers.computer(id, actions);
				if (!ran.ok) return ran;
				done += actions.length;
				return null;
			};
			const direct = async (run: () => Promise<KernelFailure | null>) => {
				const flushed = await flush();
				if (flushed !== null) return flushed;
				const failed = await run();
				if (failed === null) done += 1;
				return failed;
			};
			const perform = async (action: ComputerArgs, label: string): Promise<KernelFailure | null> => {
				switch (action.type) {
					case "click_mouse": {
						const { type, ...rest } = action;
						return queue({ type, click_mouse: rest });
					}
					case "move_mouse": {
						const { type, ...rest } = action;
						return queue({ type, move_mouse: rest });
					}
					case "type_text": {
						const { type, ...rest } = action;
						return queue({ type, type_text: rest });
					}
					case "press_key": {
						const { type, ...rest } = action;
						return queue({ type, press_key: rest });
					}
					case "scroll": {
						const { type, ...rest } = action;
						return queue({ type, scroll: rest });
					}
					case "drag_mouse": {
						const { type, ...rest } = action;
						return queue({ type, drag_mouse: rest });
					}
					case "set_cursor": {
						const { type, ...rest } = action;
						return queue({ type, set_cursor: rest });
					}
					case "sleep": {
						const { type, ...rest } = action;
						return queue({ type, sleep: rest });
					}
					case "write_clipboard":
						return direct(async () => {
							const written = await deps.browsers.writeClipboard(id, action.text);
							return written.ok ? null : written;
						});
					case "read_clipboard":
						return direct(async () => {
							const read = await deps.browsers.readClipboard(id);
							if (!read.ok) return read;
							notes.push(`${label}:\n${untrusted("clipboard", read.value)}`);
							return null;
						});
					case "get_mouse_position":
						return direct(async () => {
							const position = await deps.browsers.mousePosition(id);
							if (!position.ok) return position;
							notes.push(`${label}: x ${position.value.x}, y ${position.value.y}`);
							return null;
						});
					case "screenshot":
						return direct(async () => {
							const shot = await captureScreenshot(deps, id, action.region);
							if (!shot.ok) return shot;
							image = shot.value;
							notes.push(`${label}: taken`);
							return null;
						});
				}
			};
			const stop = async (failure: KernelFailure) => {
				await closedIfGone(deps, id, failure);
				return text(
					[`Ran ${done} of ${total} computer actions.`, failureMessage(failure), ...notes].join("\n"),
					true,
				);
			};

			for (const [index, action] of args.actions.entries()) {
				const failed = await perform(action, `action ${index + 1} ${action.type}`);
				if (failed !== null) return stop(failed);
			}
			const flushed = await flush();
			if (flushed !== null) return stop(flushed);
			const summary = [`Ran ${total} computer action${total === 1 ? "" : "s"}.`, ...notes];
			if (image !== undefined) summary.push("The last screenshot is attached.");
			return {
				output: [
					{ type: "text", text: summary.join("\n") },
					...(image === undefined
						? []
						: [{ type: "image" as const, data: image.data, mimeType: image.mimeType }]),
				],
			};
		},
	});
}
