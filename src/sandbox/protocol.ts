import type { SaveProblem } from "./workspace";

export type Session = { id: string; startedAt: number };
export type ExecInput = { command: string; timeoutSeconds: number; background: boolean };
export type ExecResult = {
	session: Session;
	exitCode: number;
	output: string;
	cutBytes: number;
	saveError: SaveProblem | null;
};
export type FileResult<T> = ({ ok: true; session: Session } & T) | { ok: false; error: string };
export type Sandbox = {
	exec(input: ExecInput): Promise<ExecResult>;
	read(path: string): Promise<FileResult<{ text: string; cutBytes: number }>>;
	write(path: string, content: string): Promise<FileResult<object>>;
	stop(): Promise<Stopped>;
	status(): Promise<{ session: Session | null; savedAt: number | null }>;
	fetch(request: Request): Promise<Response>;
};
export type Stopped = { savedBytes: number | null; error: string | null };

export const PORT_HEADER = "x-sandbox-port";
export const SESSION_HEADER = "x-sandbox-session";
export const PREVIEW_PROBLEM = "x-sandbox-preview";

export type PreviewProblem = "stopped" | "unreachable";
