import { Separator } from "@web/components/ui/separator";
import { lazy, Suspense } from "react";
import { ChatPage } from "./chat/page";
import { chatStatus } from "./chat/store";
import { me } from "./lib/api";
import { useRoute } from "./lib/router";
import { useStore } from "./lib/store";
import { ErrorBoundary } from "./shell/error-boundary";
import { Header } from "./shell/header";
import { SignInPage } from "./sign-in/page";

const MemoryPage = lazy(() => import("./memory/page").then((module) => ({ default: module.MemoryPage })));
const ActivityPage = lazy(() =>
	import("./activity/page").then((module) => ({ default: module.ActivityPage })),
);
const VaultPage = lazy(() => import("./vault/page").then((module) => ({ default: module.VaultPage })));
const SettingsPage = lazy(() =>
	import("./settings/page").then((module) => ({ default: module.SettingsPage })),
);

export function App() {
	const current = useStore(me);
	if (current === undefined) return null;
	if (current === null) return <SignInPage onSignedIn={me.refresh} />;
	return <Shell />;
}

function Shell() {
	const route = useRoute();
	const status = useStore(chatStatus);
	return (
		<div className="mx-auto flex h-dvh w-full max-w-190 flex-col px-4">
			<Header page={route.page} status={status} />
			<Separator />
			<ErrorBoundary key={route.page}>
				<Suspense>
					{route.page === "memory" && <MemoryPage />}
					{route.page === "activity" && <ActivityPage />}
					{route.page === "vault" && <VaultPage setupId={route.setupId} />}
					{route.page === "settings" && <SettingsPage />}
				</Suspense>
			</ErrorBoundary>
			<ChatPage hidden={route.page !== "chat"} />
		</div>
	);
}
