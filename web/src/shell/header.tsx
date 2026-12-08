import type { Status } from "@web/chat/store";
import { Badge } from "@web/components/ui/badge";
import { Link, type Page } from "@web/lib/router";

const PAGES: { page: Page; href: string; label: string }[] = [
	{ page: "chat", href: "/", label: "Chat" },
	{ page: "memory", href: "/memory", label: "Memory" },
	{ page: "activity", href: "/activity", label: "Activity" },
	{ page: "vault", href: "/vault", label: "Vault" },
	{ page: "settings", href: "/settings", label: "Settings" },
];

const STATUS = {
	open: { label: "Connected", variant: "secondary" },
	connecting: { label: "Connecting", variant: "outline" },
	offline: { label: "Offline, retrying", variant: "destructive" },
} as const satisfies Record<Status, { label: string; variant: string }>;

export function Header({ page, status }: { page: Page; status: Status }) {
	return (
		<header className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
			<h1 className="mr-auto text-base font-semibold">Agent</h1>
			<nav aria-label="Pages" className="order-last flex w-full gap-1 sm:order-none sm:w-auto">
				{PAGES.map((item) => (
					<Link
						key={item.page}
						href={item.href}
						size="sm"
						variant={item.page === page ? "secondary" : "ghost"}
						aria-current={item.page === page ? "page" : undefined}
					>
						{item.label}
					</Link>
				))}
			</nav>
			<Badge variant={STATUS[status].variant}>{STATUS[status].label}</Badge>
		</header>
	);
}
