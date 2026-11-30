import { chat } from "./store";

const BAND_PX = 600;
const VIEWPORT = "[data-slot=message-scroller-viewport]";

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function inBand(sentinel: Element, viewport: Element): boolean {
	return sentinel.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top - BAND_PX;
}

export function watchSentinel(sentinel: HTMLElement | null): (() => void) | undefined {
	const viewport = sentinel?.closest(VIEWPORT);
	if (sentinel === null || viewport == null) return undefined;
	let pulling = false;
	const pull = async () => {
		if (pulling) return;
		pulling = true;
		try {
			while (sentinel.isConnected && inBand(sentinel, viewport)) {
				const before = chat.get().view?.items;
				await chat.loadEarlier();
				await nextFrame();
				if (chat.get().view?.items === before) break;
			}
		} catch {
		} finally {
			pulling = false;
		}
	};
	const observer = new IntersectionObserver(
		(seen) => seen.some((each) => each.isIntersecting) && void pull(),
		{ root: viewport, rootMargin: `${BAND_PX}px 0px 0px 0px` },
	);
	observer.observe(sentinel);
	return () => observer.disconnect();
}
