# vault

- Only `store.ts` encrypts and decrypts. Everything else goes through the `Vault` class, so `crypto.ts` and `store.ts` stay private to this folder.
- `openSecret` has two sinks: browser autofill (`browser/operator/vault-fill.ts`) and the sandbox header swap (`sandbox/egress.ts`). A dev sink exists only when dev tools are on. `scripts/biome/sites.grit` keeps every other file from naming `openSecret`.
- The mask covers every value the vault ever held, removed items included. `remove` keeps a deleted item's values in `#removed`, so text the model saw before the delete is still masked after it.
- With no `VAULT_MASTER_KEY` the vault is locked, not empty. `add` and `openSecret` refuse with `NO_KEY`, and the mask is the identity.
- `VaultPayload` and `AddVaultItem` hold a value. A channel never imports them.
