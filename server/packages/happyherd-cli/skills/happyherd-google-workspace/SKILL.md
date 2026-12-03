---
name: happyherd-google-workspace
description: Use Google Workspace through the gog CLI on this machine for Gmail, Calendar, Drive, Docs, Sheets, Slides and Contacts. Use when a task reads or changes mail, events, files, documents, spreadsheets, presentations or contacts.
---

# Google Workspace through gog

`happyherd setup google-workspace` installed this skill with `gog`. The sign-in
belongs to `gog` on this machine; HappyHerd stores no Google token.

## Before the first call

1. Run `happyherd integration check google-workspace --json`.
2. When `state` is not `ready`, stop and give the User the `nextSteps` from that
   output. The sign-in runs in the User's own terminal and browser, never in
   this conversation.
3. Add `--json --no-input` to every `gog` call, so the output parses and `gog`
   fails instead of waiting for input. With several Google accounts, add
   `--account EMAIL`.

## Read

| Need | Command |
|---|---|
| Search mail (Gmail query syntax) | `gog gmail search 'newer_than:7d is:unread' --max 20 --json --no-input` |
| Read a message or a thread | `gog gmail get MESSAGE_ID --json --no-input`, `gog gmail thread get THREAD_ID --json --no-input` |
| List events | `gog calendar events primary --from 2026-01-05 --to 2026-01-12 --json --no-input` |
| Find Drive files | `gog drive search 'quarterly plan' --max 20 --json --no-input` |
| Read a Doc as text | `gog docs cat DOC_ID --no-input` |
| Read a sheet range | `gog sheets get SHEET_ID 'Sheet1!A1:D20' --json --no-input` |
| Inspect a presentation | `gog slides info PRESENTATION_ID --json --no-input` |
| Find a contact | `gog contacts search 'name' --json --no-input` |

## Write

Show the User the exact change and get a clear yes before anything that other
people see or that is hard to undo: sending mail, inviting people, sharing,
deleting or overwriting.

| Need | Command |
|---|---|
| Send mail | `gog gmail send --to a@example.com --subject 'Subject' --body-file body.txt --json --no-input` |
| Create an event | `gog calendar create primary --summary 'Review' --from 2026-01-06T10:00:00-08:00 --to 2026-01-06T10:30:00-08:00 --json --no-input` |
| Append to a Doc | `gog docs write DOC_ID --append --markdown --file notes.md --no-input` |
| Update a sheet range | `gog sheets update SHEET_ID 'Sheet1!A2' --values-json '[["done"]]' --no-input` |
| Upload a file | `gog drive upload ./report.pdf --json --no-input` |

### Docs that have comments

A comment thread, open or resolved, stays on its text only while at least one
character it is anchored to remains. Replacing, retyping or moving that text,
or rewriting the whole Doc or tab (`gog docs write --replace`), detaches the
thread. Docs has no request that puts it back, so keep the anchored text rather
than count on a repair.

- Before the edit, read the anchors; each tab's `documentTab.commentAnchors`
  holds the anchored ranges. Change only text outside them, or add beside them.
  `gog api call docs v1 docs.documents.get --params '{"documentId":"DOC_ID","includeTabsContent":true,"suggestionsViewMode":"SUGGESTIONS_INLINE","commentsViewMode":"COMMENTS_VIEW_MODE_INCLUDED"}' --json --no-input`
- After the edit, read again and tell the User about every anchor that is gone.
  Never present retyped text or a new comment as the original.
- A Drive `comments.update` that sets a thread's `anchor` to another live
  thread's anchor ID places it on that thread's text in API reads and DOCX
  exports, sharing that place. It is lost again when that thread, or all of its
  text, is deleted. The HTML export links only one of the two threads to the
  shared text; both comment bodies can still appear. What the Docs editor shows
  is not verified. Use it only when the User asks to re-anchor a thread, and say
  what it depends on. Otherwise never send `anchor`: it overwrites the thread's
  anchor ID.
- `gog docs comments add` and `gog drive comments create` go through Drive, and
  Docs never pins those comments to text; a quoted one shows "Original content
  deleted". A pinned comment needs the Docs API `insertComment` request
  ([Google's guide](https://developers.google.com/workspace/docs/api/how-tos/suggestions)).
  A pinned copy of an existing thread is a new thread: make one only when the
  User asks, and mark it as a copy.

`gog COMMAND --help` lists every option. Never print stored tokens or the OAuth
client file.
