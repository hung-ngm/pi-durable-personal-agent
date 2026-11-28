import { Button } from "@web/components/ui/button";
import { Component, type ReactNode } from "react";
import { ErrorAlert, Page } from "./page";

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override render() {
		if (!this.state.failed) return this.props.children;
		return (
			<Page>
				<ErrorAlert>This page did not load. The app may have updated since you opened it.</ErrorAlert>
				<div>
					<Button onClick={() => location.reload()}>Reload</Button>
				</div>
			</Page>
		);
	}
}
