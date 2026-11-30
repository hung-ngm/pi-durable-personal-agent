export type BrowserCard = {
	id: string;
	title: string;
	domains: string[];
	startedAt: number;
	state: "working" | "waiting";
	browser: boolean;
};
