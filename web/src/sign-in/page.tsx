import { Button } from "@web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@web/components/ui/card";
import { Field, FieldError, FieldGroup, FieldLabel } from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@web/components/ui/input-otp";
import { sendAction } from "@web/lib/http";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { type FormEvent, type ReactNode, useState } from "react";

const SLOTS = [0, 1, 2, 3, 4, 5];

export function SignInPage({ onSignedIn }: { onSignedIn: () => void }) {
	const [email, setEmail] = useState("");
	const [sent, setSent] = useState(false);
	return sent ? (
		<CodeStep email={email} onSignedIn={onSignedIn} onBack={() => setSent(false)} />
	) : (
		<EmailStep email={email} onEmail={setEmail} onSent={() => setSent(true)} />
	);
}

export function EmailStep({
	email,
	onEmail,
	onSent,
}: {
	email: string;
	onEmail: (email: string) => void;
	onSent: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		const reply = await sendAction("POST", "/api/auth/email-otp/send-verification-otp", {
			email,
			type: "sign-in",
		});
		setBusy(false);
		if (reply.ok) onSent();
		else setError("That address did not work. Check it and try again.");
	};
	return (
		<SignInCard description="Sign in with your email. We send you a code." onSubmit={submit}>
			<Field data-invalid={error !== undefined || undefined}>
				<FieldLabel htmlFor="sign-in-email">Email</FieldLabel>
				<Input
					id="sign-in-email"
					type="email"
					autoComplete="email"
					autoFocus
					value={email}
					aria-invalid={error !== undefined || undefined}
					onChange={(event) => onEmail(event.target.value)}
				/>
				<FieldError>{error}</FieldError>
			</Field>
			<Field>
				<Button type="submit" disabled={busy || email === ""}>
					Send code
				</Button>
			</Field>
		</SignInCard>
	);
}

export function CodeStep({
	email,
	onSignedIn,
	onBack,
}: {
	email: string;
	onSignedIn: () => void;
	onBack: () => void;
}) {
	const [otp, setOtp] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		const reply = await sendAction("POST", "/api/auth/sign-in/email-otp", { email, otp });
		setBusy(false);
		if (reply.ok) onSignedIn();
		else setError("That code is wrong or expired.");
	};
	return (
		<SignInCard
			description={`If ${email} is the owner's address, a 6-digit code is on its way.`}
			onSubmit={submit}
		>
			<Field data-invalid={error !== undefined || undefined}>
				<FieldLabel htmlFor="sign-in-code">Code</FieldLabel>
				<InputOTP
					id="sign-in-code"
					maxLength={6}
					pattern={REGEXP_ONLY_DIGITS}
					inputMode="numeric"
					autoComplete="one-time-code"
					autoFocus
					value={otp}
					aria-invalid={error !== undefined || undefined}
					onChange={setOtp}
				>
					<InputOTPGroup>
						{SLOTS.map((index) => (
							<InputOTPSlot key={index} index={index} aria-invalid={error !== undefined || undefined} />
						))}
					</InputOTPGroup>
				</InputOTP>
				<FieldError>{error}</FieldError>
			</Field>
			<Field>
				<Button type="submit" disabled={busy || otp.length !== 6}>
					Sign in
				</Button>
				<Button type="button" variant="ghost" onClick={onBack}>
					Use another address
				</Button>
			</Field>
		</SignInCard>
	);
}

function SignInCard({
	description,
	onSubmit,
	children,
}: {
	description: string;
	onSubmit: (event: FormEvent) => Promise<void>;
	children: ReactNode;
}) {
	return (
		<main className="flex min-h-dvh items-center justify-center p-4">
			<Card className="w-full max-w-sm">
				<CardHeader>
					<CardTitle>Sign in</CardTitle>
					<CardDescription>{description}</CardDescription>
				</CardHeader>
				<CardContent>
					<form onSubmit={onSubmit}>
						<FieldGroup>{children}</FieldGroup>
					</form>
				</CardContent>
			</Card>
		</main>
	);
}
