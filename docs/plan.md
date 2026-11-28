# Implementation plan

[SPEC.md](../SPEC.md) has the requirements. This file covers the steps left, S9 and S10. The owner's reviews of S5 (approvals) and S6 (vault) are still open.

## Delivery

Each step lands on `main`, deploys through CI, and passes its Live check in production. A failed Prod check stops other work. S10 waits for the owner to approve its Live screenshots.

## Decisions for the steps left

- D9. Vault values never enter the sandbox. The outbound Worker swaps a header handle for its value only for an allowed origin, and masks the response.
- D10. The owner approves each new sandbox host. A request to an unapproved host fails with 403.
- D11. The sandbox backs up `/workspace` to R2.
- D12. `openSecret` is the only function that decrypts a secret for use.
- D13. A secret's origin list is the approval for its use. Each use is audited.
- D14. Each secret allows a list of exact `https` origins.

## S9. Sandbox

- [ ] One sandbox per owner, with exec, read, write, expose port, backup (D11), and egress (D9, D10).
- [ ] Live: a file survives a stop and start, `env` shows no key, and an unlisted host gets 403.
- [ ] Perf: cold start and restore of a 100 MB workspace.
- [ ] Risk: tests that start the sandbox need containers, and CI needs Docker.

## S10. Activity page, README, deploy button

- [ ] `/activity` lists audit rows, pending approvals, routines, browser tasks, and sandbox sessions, and never a secret.
- [ ] The README covers every secret, token scope, and limit.
- [ ] Live: the Done-means walk in SPEC.md.
- [ ] Perf: the page loads in under 500 ms with 10,000 audit rows.
- [ ] Risk: the deploy button cannot build the container image.

## Open decisions for the owner

1. The origin list as the approval (D13), or a tap for every login.
2. `send_message` reaches only the owner. Recommendation: accept it.
3. Gmail label changes and calendar edits need a wider Google scope. Recommendation: decide after a week of use.
4. A message waits while a browser task runs. Recommendation: keep it.
5. The browser worker uses GPT-6.2 Sol, the same model as chat. Recommendation: try a smaller model.
6. Tool calls in the chat. Recommendation: show the tool name and status only.
7. Syntax highlighting. Recommendation: skip it.
8. Brand fonts and colors. Recommendation: keep the shadcn defaults.
9. The chat lags one frame behind new messages. Recommendation: accept it.

## Unproven

- An unverified Google OAuth app keeps its Gmail refresh token past 7 days.
- Exa's `/contents` cannot carry text out.
- The browser worker asks for approval before every consequential action.
- Browser tasks, routines, and approvals on GPT-6.2 Sol.
- A live view outlasts its URL's 10-minute lifetime.
- A ref names the same element after the page changes.
- A full-viewport screenshot stays under the model's image limit.
- A phone takeover accepts touch input.
- A takeover while the worker still acts.
- The mask catches a value that model-written code re-encodes.
- A Telegram reply sends 2 to 4 images as one media group.
- A filled login reaches the secure area, and the saved profile reopens it.
- Kernel's audit log drops the code of `playwright.execute`.
- `update_id` alone is a safe Telegram dedupe key.
- An approval message hit by a Telegram 429 reaches the owner.
- One-click deploy with a container.
- The outbound Worker masks a streamed body without buffering.
- Telegram answers malformed HTML with a 400.
- The chat holds still in iOS Safari.
- Approving over Telegram removes the web approval card.
- `InputOTP` accepts iOS's one-time-code suggestion.
- Stop and Live view on a live Kernel browser in production.
- Linking Telegram from the Settings button in production.
