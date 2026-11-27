# Chat

The owner types a message and the agent answers in the same log, streaming as it writes. The conversation survives a reload and a dropped connection, and messages sent from Telegram show in the same log.

## Sub-features

- `chat-send` sends a message and shows the agent's answer.
- `chat-history` shows the same log after a reload.
- `chat-reconnect` returns to "Connected" after the socket drops.
- `chat-failure` shows "No answer: <reason>" when the model call fails.
- `chat-outbox` shows a message typed while offline as a faded line and sends it on reconnect.
- `chat-parts`: the log also holds "via Telegram" tags, inline images, approval cards, vault setup cards, and browser cards. [telegram-link.md](./telegram-link.md), [vault.md](./vault.md), and [browser.md](./browser.md) drive them.

## How to get to it (user POV)

- Sign in. Chat is the first page.
- Choose the "Chat" link from the Memory page.

## Driving it with the browser

Preconditions:

- Signed in, heading "Agent" visible, status "Connected".
- `CF_AIG_TOKEN` is set in `.dev.vars` (check the key with `awk -F= '$1=="CF_AIG_TOKEN" {print (length($2)>0 ? "set" : "EMPTY")}' .dev.vars`, which prints no value). If it is empty, `chat-send` cannot pass locally. Report that and stop. Do not swap in the scripted model from `test/worker.ts`.
- `MARKER` from `verify.sh run-dir`.

- **Send.** Click the textbox "Message", type `Reply with exactly: MARKER ok`, and choose "Send" or press Enter. The message appears in the log at once. "Thinking" shows, then the answer streams in and ends containing `MARKER ok`. Save the page text of the last two messages.
- **History.** Reload the page. The same two messages are in the log, in the same order.
- **Reconnect.** Local only: stop the server you started and watch the status change to "Offline, retrying". Start it again. The status returns to "Connected" within 10 seconds and the log is unchanged.
- **Failure.** Do not force this one. If a send ends in a line starting "No answer:", save that line and the matching `wrangler dev` log lines, and report the failure.

## Gotchas

- Every send calls the real model through AI Gateway and costs money. One short message per run is enough.
- A message is added to the owner's permanent conversation, and nothing deletes it. Keep the text short and marked.
- "Send" is disabled while the box is empty or holds only spaces. Shift+Enter adds a line and does not send.
- An answer can take many seconds. "Thinking" goes as soon as the run has a live message, and a tool step shows no text at all. Wait until the assistant line stops changing and the composer's run is over. Do not use a fixed sleep.
- An empty log shows "Say something to start."
- The log is the region "Messages", a Message Scroller viewport (`[data-slot=message-scroller-viewport]`). "Start of conversation" or the **Load earlier** button sits above the messages. The "New messages" pill is the button `[data-slot=message-scroller-button]` with `data-active="true"`.
- The agent may call a memory tool on what you type. Do not state personal facts in a test message unless the journey is about memory.
- Proved on 2026-11-27: `chat-send` locally and in production, `chat-history` locally.
