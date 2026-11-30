import { Href } from "@pi-agent/contracts/href";
import {
	CodeBlock,
	CodeBlockActions,
	CodeBlockContent,
	CodeBlockCopyButton,
	CodeBlockHeader,
	CodeBlockTitle,
} from "@web/components/ui/code-block";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@web/components/ui/table";
import type { ComponentProps } from "react";
import {
	defaultRehypePlugins,
	type ExtraProps,
	Streamdown,
	type UrlTransform,
	useIsCodeFenceIncomplete,
} from "streamdown";

const urlTransform: UrlTransform = (url, key) =>
	key === "src" ? Href.artifact(url)?.url : Href.parse(url)?.url;

function Code({ node: _, className, children, ...props }: ComponentProps<"code"> & ExtraProps) {
	if (!("data-block" in props))
		return (
			<code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]" {...props}>
				{children}
			</code>
		);
	return (
		<FencedCode
			code={String(children ?? "").replace(/\n$/, "")}
			language={/language-(\S+)/.exec(className ?? "")?.[1]}
		/>
	);
}

function FencedCode({ code, language }: { code: string; language: string | undefined }) {
	const incomplete = useIsCodeFenceIncomplete();
	return (
		<CodeBlock className="my-0">
			<CodeBlockHeader>
				<CodeBlockTitle>{language ?? "text"}</CodeBlockTitle>
				<CodeBlockActions>
					<CodeBlockCopyButton value={code} disabled={incomplete} />
				</CodeBlockActions>
			</CodeBlockHeader>
			<CodeBlockContent>{code}</CodeBlockContent>
		</CodeBlock>
	);
}

function Link({ node: _, href, children }: ComponentProps<"a"> & ExtraProps) {
	if (href === undefined) return children;
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			className="underline underline-offset-3 hover:text-muted-foreground"
		>
			{children}
		</a>
	);
}

function Image({ node: _, src, alt }: ComponentProps<"img"> & ExtraProps) {
	if (typeof src !== "string") return alt ?? null;
	return (
		<a className="my-2 block" href={src} target="_blank" rel="noreferrer">
			<img src={src} alt={alt ?? ""} loading="lazy" className="block max-h-96 max-w-full rounded-md" />
		</a>
	);
}

const HEADING = "mt-2 font-semibold leading-snug";

const components = {
	code: Code,
	a: Link,
	img: Image,
	strong: "strong" as const,
	table: ({ node: _, className: __, ...props }: ComponentProps<"table"> & ExtraProps) => <Table {...props} />,
	thead: ({ node: _, className: __, ...props }: ComponentProps<"thead"> & ExtraProps) => (
		<TableHeader {...props} />
	),
	tbody: ({ node: _, className: __, ...props }: ComponentProps<"tbody"> & ExtraProps) => (
		<TableBody {...props} />
	),
	tr: ({ node: _, className: __, ...props }: ComponentProps<"tr"> & ExtraProps) => <TableRow {...props} />,
	th: ({ node: _, className: __, ...props }: ComponentProps<"th"> & ExtraProps) => <TableHead {...props} />,
	td: ({ node: _, className: __, ...props }: ComponentProps<"td"> & ExtraProps) => <TableCell {...props} />,
	h1: ({ node: _, ...props }: ComponentProps<"h3"> & ExtraProps) => (
		<h3 className={`${HEADING} text-lg`} {...props} />
	),
	h2: ({ node: _, ...props }: ComponentProps<"h4"> & ExtraProps) => (
		<h4 className={`${HEADING} text-base`} {...props} />
	),
	h3: ({ node: _, ...props }: ComponentProps<"h5"> & ExtraProps) => <h5 className={HEADING} {...props} />,
};
const sanitize = defaultRehypePlugins.sanitize;
if (sanitize === undefined) throw new Error("Streamdown no longer exports its sanitize plugin.");
const rehypePlugins = [sanitize];

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
	return (
		<Streamdown
			className="min-w-0 text-sm leading-relaxed wrap-break-word [&_ul_ul]:list-[circle] [&_ul_ul_ul]:list-[square]"
			components={components}
			rehypePlugins={rehypePlugins}
			urlTransform={urlTransform}
			skipHtml
			controls={false}
			isAnimating={streaming}
			parseIncompleteMarkdown={streaming}
		>
			{text}
		</Streamdown>
	);
}
