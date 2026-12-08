import { Button } from "@web/components/ui/button";
import type { ComponentProps, MouseEvent } from "react";
import { store, useStore } from "./store";

export type Page = "chat" | "memory" | "activity" | "vault" | "settings";
export type Route = { page: Exclude<Page, "vault"> } | { page: "vault"; setupId: string | null };

export function parseRoute(href: string): Route {
	const url = new URL(href, "http://app.invalid");
	switch (url.pathname) {
		case "/memory":
			return { page: "memory" };
		case "/activity":
			return { page: "activity" };
		case "/vault":
			return { page: "vault", setupId: url.searchParams.get("setup") };
		case "/settings":
			return { page: "settings" };
		default:
			return { page: "chat" };
	}
}

const here = () => location.pathname + location.search;

const path = store(typeof location === "undefined" ? "/" : here(), (self) => {
	const sync = () => self.set(here());
	addEventListener("popstate", sync);
	sync();
	return () => removeEventListener("popstate", sync);
});

export function useRoute(): Route {
	return parseRoute(useStore(path));
}

export function navigate(href: string) {
	if (href === here()) return;
	history.pushState(null, "", href);
	path.set(here());
}

function follow(event: MouseEvent<HTMLAnchorElement>, href: string) {
	if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
	event.preventDefault();
	navigate(href);
}

export function Link({
	href,
	...props
}: Omit<ComponentProps<typeof Button>, "render" | "nativeButton"> & { href: string }) {
	return (
		<Button
			{...props}
			nativeButton={false}
			role="link"
			render={<a href={href} onClick={(event) => follow(event, href)} />}
		/>
	);
}
