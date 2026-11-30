export function log(fields: Record<string, string | number | boolean>): void {
	console.log(JSON.stringify(fields));
}
