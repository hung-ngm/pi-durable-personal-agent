import type { ReactNode } from "react";
import { type Block, closeOpen, type Inline, parse } from "../../../shared/markdown";

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
	return <div className="md">{blocks(parse(streaming ? closeOpen(text) : text))}</div>;
}

function blocks(nodes: readonly Block[]): ReactNode[] {
	return nodes.map(block);
}

function block(node: Block, key: number): ReactNode {
	switch (node.type) {
		case "paragraph":
			return <p key={key}>{inlines(node.content)}</p>;
		case "heading":
			return node.level === 1 ? (
				<h3 key={key}>{inlines(node.content)}</h3>
			) : node.level === 2 ? (
				<h4 key={key}>{inlines(node.content)}</h4>
			) : (
				<h5 key={key}>{inlines(node.content)}</h5>
			);
		case "rule":
			return <hr key={key} />;
		case "code":
			return (
				<pre key={key}>
					<code>{node.text}</code>
				</pre>
			);
		case "list": {
			const items = node.items.map((item, index) => <li key={index}>{blocks(item)}</li>);
			return node.ordered ? (
				<ol key={key} start={node.start}>
					{items}
				</ol>
			) : (
				<ul key={key}>{items}</ul>
			);
		}
		case "table":
			return (
				<div key={key} className="table">
					<table>
						<thead>
							<tr>
								{node.head.map((cell, column) => (
									<th key={column} style={{ textAlign: node.align[column] ?? undefined }}>
										{inlines(cell)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{node.rows.map((row, index) => (
								<tr key={index}>
									{row.map((cell, column) => (
										<td key={column} style={{ textAlign: node.align[column] ?? undefined }}>
											{inlines(cell)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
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
			return <code key={key}>{node.text}</code>;
		case "break":
			return <br key={key} />;
		case "link":
			return (
				<a key={key} href={node.href.url} target="_blank" rel="noreferrer noopener">
					{inlines(node.content)}
				</a>
			);
		case "image":
			return (
				<a
					key={key}
					className="msg-image"
					href={`/artifacts/${node.artifact}`}
					target="_blank"
					rel="noreferrer"
				>
					<img src={`/artifacts/${node.artifact}`} alt={node.alt} loading="lazy" />
				</a>
			);
	}
}
