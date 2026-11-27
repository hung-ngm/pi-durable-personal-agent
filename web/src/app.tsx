import { Separator } from "@web/components/ui/separator";
import { ChatPage } from "./chat/page";
import { chat } from "./chat/store";
import { me } from "./lib/me";
import { useRoute } from "./lib/router";
import { useStore } from "./lib/store";
import { MemoryPage } from "./memory/page";
import { SettingsPage } from "./settings/page";
import { Header } from "./shell/header";
import { SignInPage } from "./sign-in/page";
import { VaultPage } from "./vault/page";

export function App() {
	const current = useStore(me);
	if (current === undefined) return null;
	if (current === null) return <SignInPage onSignedIn={me.refresh} />;
	return <Shell />;
}

function Shell() {
	const route = useRoute();
	const { status } = useStore(chat);
	return (
		<div className="mx-auto flex h-dvh w-full max-w-190 flex-col px-4">
			<Header page={route.page} status={status} />
			<Separator />
			{route.page === "memory" && <MemoryPage />}
			{route.page === "vault" && <VaultPage key={route.setupId} setupId={route.setupId} />}
			{route.page === "settings" && <SettingsPage />}
			<ChatPage hidden={route.page !== "chat"} />
		</div>
	);
}
