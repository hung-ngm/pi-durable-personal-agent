# Telegram link

The owner links their Telegram account once from the web app. After that they can chat with the bot in a private Telegram chat, and reminders arrive there. Messages from anyone else are dropped.

## Sub-features

- `link-code` shows a link to the bot and a `/start <code>` command.
- `link-redeem` links the account when the owner opens the bot with the code.
- `link-status` shows "Telegram linked" in the header.
- `telegram-chat` answers a message sent to the bot and shows it in the web log with "via Telegram".

## How to get to it (user POV)

- Choose "Link Telegram" in the web app's header.
- Open the link it shows, or send the bot `/start <code>`.
- Message the bot in Telegram.

## Driving it with the browser

Preconditions:

- Production. Telegram cannot reach `localhost`, so only `link-code` can be driven locally.
- Signed in, heading "Agent" visible.
- The owner is available. Only they can open Telegram.

- **Status.** Read `await fetch('/api/me').then(r => r.json())` in the page. `telegramLinked` matches the header: true shows "Telegram linked", false shows the button "Link Telegram".
- **Code.** Only when not linked. Choose "Link Telegram". The header shows a link "Open @<bot username>" and the text "or send /start <code>". Save the bot username. Do not save the code.
- **Redeem.** Ask the owner to open the link in Telegram and press Start. The bot answers "Linked. Text me here any time." Within 3 seconds the header changes to "Telegram linked", and `/api/me` returns `telegramLinked: true`.
- **Chat.** Ask the owner to send the bot `Reply with exactly: MARKER ok`. The web chat log shows that message with the tag "via Telegram", followed by the agent's answer. Ask the owner whether the same answer arrived in Telegram.

## Gotchas

- When the header already shows "Telegram linked", `link-code` and `link-redeem` cannot run. The app has no unlink button. Report them as not run, and never remove the link from the database to make them run.
- A link code expires after 10 minutes. After that the header goes back to the "Link Telegram" button.
- A wrong or expired code makes the bot answer "That link code is wrong or expired. Make a new one in the web app."
- Locally, "Link Telegram" calls Telegram with the bot token to read the bot's username, and it stores a link code. It works only when `TELEGRAM_BOT_TOKEN` is set, and the code can never be redeemed against `localhost`.
- What the owner sees in Telegram is their report, not something this skill observed. Write it down that way.
- Not driven yet under this skill.
