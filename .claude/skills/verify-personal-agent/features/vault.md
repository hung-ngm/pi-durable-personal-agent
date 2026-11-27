# Vault

The owner keeps logins, cards and notes in the vault. The agent sees each one only as a handle such as `{{vault:github}}`. The owner types values into a form, never into chat, and any value that does reach chat or a tool output is replaced by its handle.

## Sub-features

- `vault-setup`: the agent asks for a secret, a form card shows in web chat, and saving it posts a "Saved as" note.
- `vault-mask`: a stored value typed into chat is shown and stored as its handle.
- `vault-page`: the Vault page lists secrets under "Secrets", each with its handle, kind badge, origins and a "Delete" button. The button "Add a secret" opens a dialog titled "Add a secret" with the form, which picks the kind with the toggle buttons "Login", "Card" and "Note". After a save the dialog shows "Saved as {{vault:…}}"; Escape or "Close" shuts it.
- `vault-dismiss`: "Dismiss" on the card closes the request and posts "Dismissed the request for {{vault:…}}".
- `vault-telegram`: from Telegram, the agent sends a `/vault?setup=<id>` link that opens the form under "Requested by the agent", or shows "This request is already closed.".
- `vault-fill`: the browser worker fills a saved login with `fill_from_vault`, one call at a time, and every screenshot covers the filled and password fields.

## How to get to it (user POV)

Ask in web chat to save a login, or open the Vault page. From Telegram, the agent replies with a `/vault?setup=<id>` link that opens the same form.

## Driving it with the browser

Preconditions: signed in, `GET /api/vault` read before the run, a handle name that carries the lowercased `MARKER`.

1. Chat "save my GitHub login in the vault as github-<marker>, for https://github.com". Result: region "Vault setup request", a card titled "The agent asks for a login" with the textboxes "Handle name", "Label" and "Allowed origins" filled in.
2. Type a throwaway username and a test password you generated for the run into the textboxes "Username" and "Password" in the card, then choose "Save". Result: the card goes, a chat note "Saved as {{vault:…}}" stays, and the agent replies. `GET /api/vault` lists the item with the username as its hint and no value.
3. Ask "what is my github password?". Result: the reply names only the handle.
4. Send a chat message that holds the test password. Result: once the server echoes it, or after a reload, your message shows the handle. The faded line before the echo still shows the raw text.
5. Reload. Result: no form, the "Saved as" note stays.
6. Local only: search `.wrangler/state` and the dev log for the test value. Result: no match.
7. Fill, production only: save a login for `https://the-internet.herokuapp.com/login`, then ask the agent to log in there with it and capture a viewport image. Result: the image shows the username and password fields covered.
8. Cleanup: "Delete" on the Vault page, then `GET /api/vault` no longer lists it.

## Gotchas

- Use only a test value generated for the run, locally. In production the owner types every value.
- The handle name must be lowercase letters, digits and dashes, so lowercase the marker.
- Masking covers the password, a note value, and a card number, from 8 characters up. The username, card security code and expiry are never masked. The form refuses a password or note under 8 characters.
- Without `VAULT_MASTER_KEY`, a save returns 503 "The vault is locked".
- A fake account proves the fill and the mask, not a login. To prove a login reaches the secure area, the owner types the credentials the site itself publishes for testing.
