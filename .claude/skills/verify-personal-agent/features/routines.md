# Reminders and routines

The owner asks the agent in chat for a reminder or a repeating routine. It appears in the Routines list on the Memory page, runs at its time even when nobody is connected, and sends its result to the owner on Telegram.

## Sub-features

- `routine-create` schedules a one-time reminder from a chat message.
- `routine-list` shows it under "Routines" with its status and next run.
- `routine-fire` runs it at its time and marks a one-time reminder done.
- `routine-deliver` sends the result to the owner's Telegram chat. Production only.
- `routine-delete` removes it when the owner asks in chat.

## How to get to it (user POV)

- Ask in chat on the web: "Remind me in two minutes to <something>."
- Ask the bot the same thing in Telegram. Production only.
- Read the list under "Routines" on the Memory page.

## Driving it with the browser

Preconditions:

- Signed in, status "Connected", and chat works (see [chat.md](./chat.md)).
- `MARKER` from `verify.sh run-dir`.
- For `routine-deliver`: production, and the Telegram card on Settings shows "Telegram linked".

- **Create.** Send `Remind me in two minutes to check MARKER.` The agent answers that it set the reminder. Read `await fetch('/api/memory').then(r => r.json()).then(m => m.routines)` in the page. One routine has `MARKER` in its `title` or `instruction`, `status` "active", and a `nextRunAt` about two minutes ahead. Save its `id`.
- **List.** Choose "Memory" and wait for the heading "Routines". A card shows "<title> · active", then "<instruction> · <next run time>".
- **Fire.** Wait until `nextRunAt` has passed, then up to one more minute. The card reads "· done" and "no next run", and the API read shows `status` "done" and `nextRunAt` null. Both change when the run is claimed, before the model answers, so they prove the claim only. Read again a minute later: `failures` is still 0 and the card shows no "failed in a row". Local: save the `wrangler dev` log lines from that minute.
- **Deliver.** Production only. Ask the owner whether the reminder text arrived in Telegram, and record their answer as their answer. Nothing in the web app shows a sent Telegram message.
- **Delete.** Choose "Chat" and send `Delete the reminder about MARKER.` The agent confirms. The API read no longer holds that `id`, and the card is gone from "Routines".

## Gotchas

- The Memory page has no delete button for routines. Chat is the only way to remove one.
- Without a linked Telegram chat the run still happens and is marked done, but its result reaches nobody. Local runs are always in that state, so `routine-deliver` cannot pass locally.
- The agent picks the title and may reword the instruction. Search both fields for `MARKER`.
- Local alarms fire only while `wrangler dev` is running. If you stop the server before the time passes, the run starts on the next launch and follows the routine's missed-run rule.
- A routine run has its own conversation, so its output never shows in web chat. The Routines card and Telegram are the only places it shows.
- A routine run can ask the owner a question. The owner's next Telegram message within an hour is taken as the answer and never reaches main chat.
- In production the cron watchdog rearms a lost alarm every 5 minutes.
- Do not create an interval routine in a proof run. It keeps calling the model until someone deletes it.
- Every create, fire and delete calls the real model.
- Proved in production on 2026-11-27: create, fire with `failures` still 0, and delete. The owner was not asked about Telegram delivery that run.
