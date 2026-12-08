import { Empty, EmptyDescription, EmptyHeader } from "@web/components/ui/empty";
import type { ReactNode } from "react";

export function EmptyNote({ children }: { children: ReactNode }) {
	return (
		<Empty className="border p-4">
			<EmptyHeader>
				<EmptyDescription>{children}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}
