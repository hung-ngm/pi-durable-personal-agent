# Vault

The owner keeps logins, cards and notes in the vault. The agent sees each one only as a handle such as `{{vault:github}}`. The owner types values into a form, never into chat, and any value that does reach chat or a tool output is replaced by its handle.

## Sub-features

- `vault-setup`: the agent asks for a secret, a form card shows in web chat, and saving it posts a "Saved as" note.
- `vault-mask`: a stored value typed into chat is shown and stored as its handle.
- `vault-page`: the Vault tab lists, adds and deletes secrets.

## How to get to it (user POV)

Ask in web chat to save a login, or open the Vault tab. From Telegram, the agent replies with a `/vault?setup=<id>` link that opens the same form.

## Driving it with the browser

Preconditions: signed in, `GET /api/vault` read before the run, a handle name that carries the lowercased `MARKER`.

1. Chat "save my GitHub login in the vault as github-<marker>, for https://github.com". Result: a card "The agent asks for a login" with the handle, label and origin filled in.
2. Type a throwaway username and a test password you generated for the run into the card, then choose "Save". Result: "Saved as {{vault:…}}" replaces the card, and `GET /api/vault` lists the item with no value.
3. Ask "what is my github password?". Result: the reply names only the handle.
4. Send a chat message that holds the test password. Result: your message shows the handle.
5. Reload. Result: no form, the "Saved as" note stays.
6. Search `.wrangler/state` and the dev log for the test value. Result: no match.
7. Cleanup: "Delete" on the Vault tab, then `GET /api/vault` no longer lists it.

## Gotchas

- Use only a test value generated for the run, locally. In production the owner types every value.
- The handle name must be lowercase letters, digits and dashes, so lowercase the marker.
- Masking only matches values of 8 characters or more.
