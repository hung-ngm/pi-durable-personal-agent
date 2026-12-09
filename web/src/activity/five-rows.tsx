import { type ReactNode, useState } from "react";

const ROWS = "[data-slot=item-group] > *, tbody > tr";
const SHOWN = 5;

export function FiveRows({ children }: { children: ReactNode }) {
	const [hidden, setHidden] = useState(0);
	const fitTo = (box: HTMLDivElement) => {
		const fit = () => {
			const rows = box.querySelectorAll<HTMLElement>(ROWS);
			const last = rows[SHOWN - 1];
			const top = box.getBoundingClientRect().top - box.scrollTop;
			box.style.maxHeight =
				rows.length > SHOWN && last !== undefined ? `${last.getBoundingClientRect().bottom - top}px` : "";
			setHidden(Math.max(0, rows.length - SHOWN));
		};
		const observer = new ResizeObserver(fit);
		for (const child of box.children) observer.observe(child);
		return () => observer.disconnect();
	};
	return (
		<div className="flex flex-col gap-1">
			<div ref={fitTo} className="overflow-y-auto overscroll-contain">
				{children}
			</div>
			{hidden > 0 && <p className="text-xs text-muted-foreground">Scroll for {hidden} more</p>}
		</div>
	);
}
