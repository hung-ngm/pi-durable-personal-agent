const ARTIFACT_PATH = /^\/artifacts\/([A-Za-z0-9]{1,64})$/;

export const artifactUrl = (id: string) => `/api/artifacts/${id}`;

export class Href {
	readonly #url: string;

	private constructor(url: string) {
		this.#url = url;
	}

	get url(): string {
		return this.#url;
	}

	get local(): boolean {
		return this.#url.startsWith("/");
	}

	static artifact(raw: string): Href | null {
		const id = ARTIFACT_PATH.exec(raw)?.[1];
		return id === undefined ? null : new Href(artifactUrl(id));
	}

	static parse(raw: string): Href | null {
		const artifact = Href.artifact(raw);
		if (artifact !== null) return artifact;
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			return null;
		}
		return url.protocol === "https:" || url.protocol === "http:" ? new Href(url.href) : null;
	}
}
