import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { IMAGE_TYPES, type ImageSource, imageReference, MAX_IMAGE_BYTES, saveImage } from "../browser/images";
import {
	type BrowserDeps,
	captureScreenshot,
	closedIfGone,
	kernelFailure,
	type Owned,
	refProblem,
	refProperty,
	runFailure,
	runScript,
	sessionFor,
	sessionId,
	staleRef,
} from "./browser-shared";
import { appTool } from "./manifest";
import { text } from "./result";

const IMAGE_TIMEOUT_SECONDS = 60;

const TELEGRAM_PHOTO_SIDES = 10_000;

const SOURCE = oneOf(["viewport", "full_page", "element", "image_resource"]);

type Captured = { error: ToolExecutionResult } | { mediaType: string; bytes: Uint8Array };

function decoded(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function captureImage(
	deps: BrowserDeps,
	owned: Owned,
	source: ImageSource,
	ref: string | undefined,
): Promise<Captured> {
	if (source === "viewport") {
		const shot = await captureScreenshot(deps, owned.session.id, undefined);
		if (!shot.ok) return { error: kernelFailure(await closedIfGone(deps, owned.session.id, shot)) };
		return { mediaType: shot.value.mimeType, bytes: decoded(shot.value.data) };
	}
	const run = await runScript(
		deps,
		owned,
		"image",
		{ source, ref: ref ?? null, maxSide: TELEGRAM_PHOTO_SIDES },
		IMAGE_TIMEOUT_SECONDS,
	);
	if (run.kind !== "ok") return { error: runFailure(run) };
	if (!run.value.found) return { error: text(staleRef(ref), true) };
	if ("image" in run.value)
		return {
			error: text("That element holds no http or https image. Snapshot again and pick an img.", true),
		};
	const { status, mediaType, data } = run.value;
	if (status < 200 || status > 299)
		return { error: text(`The image download returned HTTP ${status}.`, true) };
	return { mediaType, bytes: decoded(data) };
}

export function imageTool(deps: BrowserDeps) {
	return appTool({
		name: "capture_browser_image",
		modes: ["browser"],
		risk: "none",
		description:
			"Save an image for the owner: the viewport, the full page, an element by ref, or image_resource, the picture under a ref downloaded with the page's cookies. Returns an image id to pass in complete_browser_task images.",
		parameters: obj({
			session_id: sessionId,
			label: str({ minLength: 1, maxLength: 100, description: "A short caption the owner sees." }),
			source: SOURCE,
			ref: opt(refProperty("The element for source element or image_resource.")),
		}),
		replay: "safe",
		async execute(args, api, context) {
			const owned = await sessionFor(deps, api, args.session_id);
			if ("error" in owned) return owned.error;
			if ((args.source === "element" || args.source === "image_resource") && args.ref === undefined)
				return text(`source ${args.source} needs a ref from browser_snapshot or browser_find.`, true);
			const bad = refProblem(args.ref);
			if (bad !== undefined) return text(bad, true);
			const id = await api.memo("image.id", `i${crypto.randomUUID().replaceAll("-", "")}`, context);
			const captured = await captureImage(deps, owned, args.source, args.ref);
			if ("error" in captured) return captured.error;
			if (!IMAGE_TYPES.has(captured.mediaType))
				return text(
					`The image is ${captured.mediaType || "of no known type"}. Only PNG, JPEG, WebP and GIF are saved.`,
					true,
				);
			if (captured.bytes.byteLength > MAX_IMAGE_BYTES)
				return text("The image is over 10 MB. Capture the viewport or an element instead.", true);
			const label = args.label.trim();
			await saveImage(
				deps.db,
				deps.files,
				{ id, taskId: owned.task.id, label, source: args.source, mediaType: captured.mediaType },
				captured.bytes,
				deps.now(),
			);
			return text(
				`Saved ${imageReference({ id, label })} as ${captured.mediaType}, ${Math.ceil(captured.bytes.byteLength / 1024)} KB. Pass ${id} in complete_browser_task images.`,
			);
		},
	});
}
