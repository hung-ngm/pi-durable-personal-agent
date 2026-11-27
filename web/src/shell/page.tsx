import { Alert, AlertDescription } from "@web/components/ui/alert";
import { Empty, EmptyDescription } from "@web/components/ui/empty";
import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

export function Page({ error, children }: { error?: string | undefined; children?: ReactNode }) {
	return (
		<main className="relative flex min-w-0 flex-1 flex-col gap-7 overflow-y-auto py-5">
			{error !== undefined && <ErrorAlert>{error}</ErrorAlert>}
			{children}
		</main>
	);
}

export function PageSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-2.5">
			<h2 className="text-sm font-semibold text-muted-foreground">{title}</h2>
			{children}
		</section>
	);
}

export function EmptyList({ children }: { children: ReactNode }) {
	return (
		<Empty className="border p-4">
			<EmptyDescription>{children}</EmptyDescription>
		</Empty>
	);
}

export function ErrorAlert({ children }: { children: ReactNode }) {
	return (
		<Alert variant="destructive">
			<CircleAlertIcon />
			<AlertDescription>{children}</AlertDescription>
		</Alert>
	);
}
