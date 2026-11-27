# Memory page

The Memory page shows what the agent remembers about the owner in three editable slots (Personal Info, profile facts, workstreams) and lists reminders and routines. The owner can change or delete anything the agent saved.

## Sub-features

- `memory-open` shows the four sections with their counts.
- `personal-info-save` saves the eleven Personal Info fields.
- `personal-info-reject` shows an error for a malformed value and saves nothing.
- `profile-add` adds a fact.
- `profile-edit` replaces a fact's text.
- `profile-delete` removes a fact.
- `workstream-edit` changes a workstream's title, objective, status, next step or notes.
- `workstream-forget` removes a workstream.

## How to get to it (user POV)

- Choose the "Memory" link in the header, or open `/memory`.
- Tell the agent something about yourself in chat. It saves without asking, and the fact appears here within 5 seconds.

## Driving it with the browser

Preconditions:

- Signed in, heading "Agent" visible.
- `MARKER` from `verify.sh run-dir`.
- For the workstream journeys, at least one workstream exists. The page cannot create one. Ask the agent in chat: "Start a workstream called MARKER to plan a test."

- **Open.** Choose "Memory". Wait for the heading "Personal Info". The headings "Profile (N of 100)", "Workstreams (N of 100)" and "Routines" follow. Read `await fetch('/api/memory').then(r => r.json())` in the page and save it as the state before. `profile.length` equals N.
- **Add a fact.** Click the textbox "A fact or preference", type `MARKER scratch fact, safe to delete`, and choose "Add". The button is disabled while the box is empty. A card with that text appears, the heading counts one more, and the box is empty again. The API read shows a new `profile` entry with that text and an 8-character `id`.
- **Edit a fact.** Choose the "Edit" button that directly follows the marked card. Click the textbox "Fact" that replaces it, since it does not take focus by itself, change the text and choose "Save". The card shows the new text. The API read shows the same `id` with the new text and a later `updatedAt`.
- **Delete a fact.** Choose the "Delete" button that directly follows the marked card. No text on the page matches `MARKER`, and the heading counts one less. The API read no longer holds that `id`, and the other facts keep their `updatedAt`.
- **Save Personal Info.** Local only. Note the current value of "Region". Type a marked value into it. "Save" becomes enabled. Choose it. The API read shows `personalInfo.region` with the value. Put the old value back and save again.
- **Reject Personal Info.** Local only. Type `not-a-date` into "Date of birth (YYYY-MM-DD)" and choose "Save". An alert appears above "Personal Info", and the API read shows `dateOfBirth` unchanged. Clear the field.
- **Edit a workstream.** Choose "Edit" on the marked workstream, change "Next step", pick a status from the combobox "Status" (its options open in a popup outside the page), and choose "Save". The card shows "Next: <text>". The API read shows `revision` one higher.
- **Forget a workstream.** Choose "Forget" on the marked workstream. The card is gone and the heading counts one less.

## Gotchas

- Right after "Memory" is chosen the page is blank until the first read answers. A search made at once finds nothing.
- Each fact has its own "Edit" and "Delete". Take the pair that follows the marked text, never the first match.
- The page reloads every 5 seconds. Element references taken before a reload can go stale, so find the element again before each click.
- A 101st fact is refused with an alert and status 409. A fact that repeats another is saved.
- Facts sort by when they last changed, so an edited fact moves to the bottom. Workstreams sort newest first, so an edited one moves to the top.
- An empty Profile shows "No facts yet. Add one, or tell the agent about yourself in chat.", an empty Workstreams section "None yet.", and an empty Routines section "Ask the agent for a reminder or a routine."
- An error shows as an alert (`role="alert"`) at the top of the page, above "Personal Info".
- An edit against an old workstream revision is refused with 409. Reopen the card and retry.
- The hidden chat log stays in the accessibility tree and can contain the word you search for.
- In production, drive only `profile-add`, `profile-edit` and `profile-delete` on a marked fact. Personal Info and existing workstreams are the owner's real data.
- Proved on 2026-11-27: `profile-add` and `profile-delete` in production, and the Personal Info draft locally. On 2026-11-28 (U5), locally: profile add, edit, an empty edit refused with an alert, delete, and a marked workstream edited (status through the Select) and forgotten.
