import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@web/components/ui/table";
import type { ReactNode } from "react";
import { artifactUrl, type Block, closeOpen, type Inline, parse } from "../../../shared/markdown";

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
	return (
		<div className="flex min-w-0 flex-col gap-3 text-sm leading-relaxed wrap-break-word">
			{blocks(parse(streaming ? closeOpen(text) : text))}
		</div>
	);
}

function blocks(nodes: readonly Block[], depth = 0): ReactNode[] {
	return nodes.map((node, key) => block(node, key, depth));
}

const bullet = (depth: number) =>
	depth === 0 ? "list-disc" : depth === 1 ? "list-[circle]" : "list-[square]";

const HEADING = "mt-2 font-semibold leading-snug";

function block(node: Block, key: number, depth: number): ReactNode {
	switch (node.type) {
		case "paragraph":
			return (
				<p key={key} className="my-0">
					{inlines(node.content)}
				</p>
			);
		case "heading":
			return node.level === 1 ? (
				<h3 key={key} className={`${HEADING} text-lg`}>
					{inlines(node.content)}
				</h3>
			) : node.level === 2 ? (
				<h4 key={key} className={`${HEADING} text-base`}>
					{inlines(node.content)}
				</h4>
			) : (
				<h5 key={key} className={HEADING}>
					{inlines(node.content)}
				</h5>
			);
		case "rule":
			return <hr key={key} className="border-border" />;
		case "code":
			return (
				<pre
					key={key}
					className="my-0 overflow-x-auto rounded-lg border border-input px-3 py-3 font-mono leading-relaxed text-foreground dark:bg-input/30"
				>
					<code>{node.text}</code>
				</pre>
			);
		case "list": {
			const items = node.items.map((item, index) => (
				<li key={index}>
					<div className="flex flex-col gap-1">{blocks(item, depth + 1)}</div>
				</li>
			));
			return node.ordered ? (
				<ol key={key} start={node.start} className="my-0 flex list-decimal flex-col gap-1 pl-6">
					{items}
				</ol>
			) : (
				<ul key={key} className={`my-0 flex flex-col gap-1 pl-6 ${bullet(depth)}`}>
					{items}
				</ul>
			);
		}
		case "table":
			return (
				<Table key={key} className="w-auto">
					<TableHeader>
						<TableRow>
							{node.head.map((cell, column) => (
								<TableHead key={column} style={{ textAlign: node.align[column] ?? undefined }}>
									{inlines(cell)}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{node.rows.map((row, index) => (
							<TableRow key={index}>
								{row.map((cell, column) => (
									<TableCell key={column} style={{ textAlign: node.align[column] ?? undefined }}>
										{inlines(cell)}
									</TableCell>
								))}
							</TableRow>
						))}
					</TableBody>
				</Table>
			);
	}
}

function inlines(nodes: readonly Inline[]): ReactNode[] {
	return nodes.map(inline);
}

function inline(node: Inline, key: number): ReactNode {
	switch (node.type) {
		case "text":
			return node.text;
		case "strong":
			return <strong key={key}>{inlines(node.content)}</strong>;
		case "em":
			return <em key={key}>{inlines(node.content)}</em>;
		case "code":
			return (
				<code key={key} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]">
					{node.text}
				</code>
			);
		case "break":
			return <br key={key} />;
		case "link":
			return (
				<a
					key={key}
					href={node.href.url}
					target="_blank"
					rel="noreferrer noopener"
					className="underline underline-offset-3 hover:text-muted-foreground"
				>
					{inlines(node.content)}
				</a>
			);
		case "image":
			return (
				<a
					key={key}
					className="my-2 block"
					href={artifactUrl(node.artifact)}
					target="_blank"
					rel="noreferrer"
				>
					<img
						src={artifactUrl(node.artifact)}
						alt={node.alt}
						loading="lazy"
						className="block max-h-96 max-w-full rounded-md"
					/>
				</a>
			);
	}
}
