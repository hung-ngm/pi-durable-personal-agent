# Browser tasks

The owner asks for work on a website in chat. The agent hands it to a browser worker on Kernel and relays the worker's result, with up to 4 images. While a task runs, web chat shows a card with the live browser, and the owner can watch it, take over, and stop it.

## Sub-features

- `browser-run`: a chat request becomes a `run_browser` call, and the reply relays the worker's result.
- `browser-card`: region "Browser task <title>" shows "Working on <domains> · m:ss" while the task runs, and "Waiting for you" when the task has ended with its browser still open.
- `browser-live-view`: buttons "Watch", "Full screen", "Exit full screen", and "Hide", and the iframe "Live browser for <title>".
- `browser-takeover`: button "Take over", then " · You have control" with buttons "Hand back" and "Done". "Done" sends "I'm done in the browser."
- `browser-stop`: button "Stop" ends the task and closes its browser.
- `browser-approval`: the worker's `request_approval` shows region "Approval request" with "Approve **request_approval**?", a JSON block naming the site, and buttons "Approve" and "Deny".
- `browser-images`: an image saved by `capture_browser_image` shows inline as a link with class `msg-image` to `/artifacts/i<32 hex>`.
- `browser-telegram-photo`: a reply from a Telegram request arrives as one photo, or a media group of 2 to 4. Production only.

## How to get to it (user POV)

Ask in web chat or Telegram for something on a website, such as a screenshot of a page. The card appears in the web chat log. The Vault feature covers logins filled by the worker.

## Driving it with the browser

Preconditions: production, CI green for the commit, signed in, status "Connected", `MARKER` from `verify.sh run-dir`. Start `bunx wrangler tail --format json` in the background before the first message, so Perf timings are captured.

1. Chat "Use run_browser to open https://example.com and capture a viewport image labelled `<MARKER> example`. Do not submit anything." Result: region "Browser task …" with "Working on example.com". Watch opens on its own, shows "Connecting", then plays within 4 to 7 s.
2. While it still says Working, choose "Take over". Result: " · You have control" and "Hand back". Choose "Hand back". Result: "Take over" is back.
3. Wait for the reply. Result: an image with alt "<MARKER> example". The card is gone, because the worker deletes its browser on success.
4. In the page, run `fetch('/artifacts/<id>').then(r => [r.status, r.headers.get('content-type')])`. Result: `[200, "image/png"]`. Without a cookie, `curl -sI <base>/artifacts/<id>` returns 401.
5. Chat "Use the browser to open https://httpbin.org/forms/post, fill customer name `<MARKER>`, and submit the order." Result: region "Approval request" naming httpbin.org. Choose "Deny". Result: the reply says nothing was submitted.
6. Start a long task, such as reading five sections of a Wikipedia article one at a time. While it says Working, choose "Stop". Result: the card goes, and the reply says the owner stopped the task.
7. Telegram: ask the owner to send the bot "Send me a screenshot of https://example.com". Result: the owner reports one photo. Web chat shows the message with "via Telegram" and the reply with the image inline.

## Gotchas

- Local `wrangler dev` on this machine cannot run a task. Kernel's API answers, but every script times out at 30 to 35 s. Prove browser work in production, and say so.
- The coordinator prefers `web_fetch` for a plain read. Ask for an image, or name `run_browser`.
- The card has no read endpoint. `GET /api/browser` returns 404, so prove card state from the DOM, and prove results from the reply and `/artifacts`.
- The card disappears when a task succeeds, often within 40 s. To drive the card at leisure, ask the agent to open a page, ask you to take over, and leave the browser open. The card then says "Waiting for you" until you choose "Stop".
- A pending approval keeps the conversation busy, and later messages wait. Always choose "Deny" or "Stop" before the run ends.
- `/api/browser/*` needs a same-origin `Origin` header. Use the buttons.
- The first script in a new browser is cold, 1.4 to 2.7 s. In Perf, report the first call apart from the warm ones, and set the limit from the matching baseline.
- A web chat message never gets a Telegram reply. Only a message sent from Telegram does. To prove Telegram delivery, the owner sends from Telegram, and the tail must already be running.
- What the owner sees in Telegram is their report. Read the same exchange back from web chat history.
- A media group of 2 to 4 images has not been driven yet.
