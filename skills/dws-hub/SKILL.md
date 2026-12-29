---
name: dws-hub
description: Reliable operations for the DingTalk workspace CLI (dws) — read messages, send/deliver notifications, reply in thread, edit a wrong message, listen for new messages, dispatch events to consumers. Use when you need to operate DingTalk through dws and want idempotency, correct @ rendering, read-back verification and bounded listening instead of raw CLI calls.
metadata:
  requires:
    bins:
      - dws
      - bun
---

# dws-hub

`dws` is a CLI. `dws-hub` is the layer that makes it safe to automate. **Prefer this over raw `dws`**
for read / send / reply / edit / listen; use raw `dws` only for capabilities not covered here, and say so
in your output.

## 0. Setup

```bash
bun add -g dws-hub      # requires >=0.6.0 for resolve / read resource(s) / read message / recall / forward / send status / reply --at
dws-hub --help

# or run from source:
# git clone https://github.com/minonl/dws-hub.git && cd dws-hub
# bun bin/dws-hub.mjs --help
# bun link                    # optional: puts `dws-hub` on PATH
```

Then: `dws-hub doctor`（bun / dws / auth / data root / inbox / service）.

- Data root: `DWS_HUB_HOME` (default `~/.dws-hub`).
- **Send semantics differ by command** (be precise, this bites):
  - `notify` is **dry-run by default**; `DWS_HUB_ENABLE=1` (or `--send`) to really send.
  - `send` / `emoji` / `ding` / `edit` **send for real by default**; pass `--dry-run` to preview only.
- Exit codes: `0` ok / idempotent hit / dry-run · `1` business failure (read-back assert, unhealthy stream) ·
  `2` bad args · `3` downstream (`dws`) failure · `4` auth missing · `5` unexpected.

## 1. Read (no side effects)

```bash
dws-hub read atme  --days 7 [--group "<name|cid>"] [--senders id1,id2]
dws-hub read chat  --conversation-id "<cid>" [--limit 20] [--start "2026-01-01 00:00:00"]
dws-hub read search --query "keyword" [--group "<name|cid>"] [--days 7] [--at-me]
dws-hub read message --message-id "<msgId>" [--message-id "…"] [--with-reactions] [--with-threads]
  # 1–50 ids; default skips reactions/threads (pass flags to include); check complete/messagesComplete

# group / member / user lookups (read-only, never guess on ambiguity)
dws-hub resolve group --query "<group name|cid>"          # exact unique → resolved; multiple → candidates
dws-hub resolve user  --query "<name>" [--query "…"] [--group "<name|cid>"]   # batch ≤20; checks membership
dws-hub read members  --group "<name|cid>" [--types user|bot] [--query "<name|group nick|openDingTalkId>"]

# message resources (images / videos / voice / files)
dws-hub read resource  --conversation-id "<cid>" --message-id "<msgId>" \
  [--resource-id "<id>"] [--type auto|mediaId|fileId|image|file] --output "./downloads/file.bin" [--overwrite]
dws-hub read resources --conversation-id "<cid>" --message-id "<msgId>" --output-dir "./downloads" [--list]
```

Output is JSON: `{ ok, command, count, messages, … }`. **Check `count` and `complete/stopReason`
before concluding "nothing there"** — incomplete ≠ empty. `read message` returns the raw message
fields (including `resourceRefs`/`quotedMessage`); use `read resource`/`read resources` to download
attachments. A partial mget result sets `partial:true`; an incomplete read fails with
`E_READ_INCOMPLETE` (exit 1), not `not_found`. `resolve group` / `resolve user` are
**never-guess**: a non-unique, non-exact or incomplete lookup returns candidates / unknown + exit 1
(never `resolved` without a complete exact-unique match); pass the exact name or cid after the user
confirms. `read resource(s)` defaults to real download (pass `--dry-run` to
preview); `--output` must be a relative file path inside the working directory, never absolute or `..`,
and existing files are refused unless `--overwrite`.

## 1.5 Channel choice: DING vs @ (read this before mass-notifying)

**"ding" is a product action, not a Chinese verb for "@".** Asking an agent to "ding the roster"
means DING each person — **not** stuffing 15 `<@openId>` mentions into one group message.

```bash
dws-hub guide            # decision table
dws-hub guide ding       # DING: when/how, and why it is not @
dws-hub guide at         # @: ≤3 people, public visibility only
```

Decide by **intent first, headcount second** (headcount only decides whether @ is allowed):

| Scenario | Channel | Command |
|---|---|---|
| Must reach the person (duty / incident / chase) | DING each person — 1 or 15 alike | `dws-hub ding send --to <openId> --type app --content "…"` |
| Must be public, name ≤3 people | group message + @ | `dws-hub send group … --at <openId>` |
| Must be public, but reach >3 people | group message (no @), optionally + DING | `dws-hub send group … --text "…"` |
| Just record / discuss | group message, no @ | `dws-hub send group … --text "…"` |
| Can be handled later | todo | `dws-hub todo add --text "…"` |

Hard gate: one message with >3 `--at` is rejected (`E_MENTION_BUDGET`); 4–10 need an explicit
`--allow-many-at`; >10 is always rejected. Never mass-@ a roster (other group members get N
notifications). `--ai-tag=false` is a request, not proof: read-back may still show
`messageAiSendFlag: DWS` — say "cannot confirm" rather than promising the AI badge is gone.

Batch path (preferred over mass-@ for ≥3 people):

```bash
dws-hub contact search --query "<name>"          # resolve one person → openDingTalkId
dws-hub ding send --to-list "<id1,id2,…>" --content "…"          # preview: "will DING N people"
dws-hub ding send --to-list "<id1,id2,…>" --content "…" --send   # actually send (per-person uuid + ding-log)
```

Batch DING previews by default; `--send` is required. `contact search` resolves one person at a time;
for explicit member checks use `dws-hub resolve user --group` or `dws-hub read members` (read-only,
no caching) — resolve only the people the user named, and verify they are in the group before @.

## 1.6 Message style (copy a case, don't count characters)

Before sending a message nobody has to decode, look at the closest case:

```bash
dws-hub guide style          # 8 anonymized cases + 2 anti-cases
```

- The cases are generic (colleague names, `!123`, `git.example.com`), safe to reuse anywhere.
- Put your own tone/addressing/layout in `<data root>/style.md` (or `DWS_HUB_STYLE` → any file,
  e.g. an existing personal rules doc). The command appends it after the generic cases and marks
  the personal layer as authoritative on conflict.
- These are **examples, not limits** — no character or line-width gate on `send`.

## 2. Send

```bash
# group message; @ mentions need a body placeholder paired with --at, otherwise the send is rejected
dws-hub send group --group "<cid>" --text "hi <@openId>" --at "<openId>"
# reply in thread: the API auto-mentions the replied author; extra mentions go via --at (never in the body)
dws-hub send reply --ref-msg-id "<msgId>" --conversation-id "<cid>" --text "…" [--at "<openId>" …] [--allow-many-at]
# (--at extra mentions are budgeted like group sends; --direct and --as bot cannot combine with --at)
# single chat
dws-hub send dm --to "<id>" --text "…" [--to-kind open]
dws-hub send chat --chat-id "<cid>" --text "…" [--at "<openId>"] [--dry-run]
# delivery status query (read-only; openTaskId is returned by send receipts in data/raw)
dws-hub send status --open-task-id "<openTaskId>" [--json]
```

## 3. Correct

```bash
# wrong message → edit in place (preferred; keeps the reply chain; verifies no literal <@…>)
dws-hub edit --conversation-id "<cid>" --message-id "<msgId>" --text "new body" [--dry-run]
# must actually retract a message: preview by default, --yes executes (never recall+repost a typo fix)
dws-hub recall --message-id "<msgId>" [--conversation-id "<cid>"] [--yes] [--dry-run]
# forward an original message to another conversation (real by default; --dry-run spawns nothing)
dws-hub forward --message-id "<msgId>" --from-conversation-id "<srcCid>" --to-conversation-id "<destCid>" [--uuid k] [--no-verify] [--dry-run]
dws-hub emoji add --conversation-id "<cid>" --msg-id "<msgId>" --emoji "🎉" [--dry-run]
dws-hub ding send --to "<openId>" --content "…" --type app [--dry-run]
dws-hub ding send --to "<openId>" --content "…" --type sms --allow-cost    # sms/call = channel, recipient is still an openDingTalkId; --allow-cost only for sms|call
```

## 4. Listen & dispatch

```bash
# one connection is bounded (--stream-sec); the *process* exits only with --max-ticks
# or when a supervisor rotates it — run it under `dws-hub service install` for 24/7.
dws-hub listen --interval 60 --stream-sec 1500 [--max-ticks N]

dws-hub consumers add --name my-inbox --targets 'group:<cid>,atme:*' --cmd '<shell command>'
dws-hub consumers list
dws-hub consumers rm --name my-inbox

dws-hub follow add --scope group:<cid> [--label "name"] (--session <id> | DWS_HUB_SESSION_ID)
dws-hub follow list
dws-hub follow status
dws-hub follow sync

dws-hub health
dws-hub stream-status
dws-hub ding-log --since 2026-01-01
```

A consumer receives `{"consumer":…, "events":[…]}` on **stdin**; exit `0` = acknowledged (cursor advances),
non-zero = retried with backoff.

## 4.5 Notify (stepped delivery) and anchors

```bash
# info = self-message; strong = DING → todo → calendar → self-message; critical = phone DING → …
dws-hub notify --consumer my-job --title "build failed" [--text "…"] \
  [--strength info|strong|critical] [--needs-decision] [--at 2026-01-01T00:00:00Z] [--force]

dws-hub anchors list [--status open]
dws-hub anchors reply --id <anchorId> --text "…"
dws-hub anchors rescan [--minutes 120]
```

- **Dry-run by default**: `notify` does not call `dws` unless `--send` or `DWS_HUB_ENABLE=1`.
  It still writes one delivery-ledger row and (with `--needs-decision`) creates an anchor, and prints a JSON receipt.
- `--needs-decision` creates an **anchor**: anyone can reply by quoting the notification, and the reply is linked back.

## 5. Hard rules (learned the hard way)

1. **Reply mentions** — the replied author is mentioned automatically; write no `@name` / `<@id>` in the
   body. Extra mentions use `--at <openId>…` (the CLI lets dws auto-fill placeholders) and are checked
   by read-back on the sent `messageId`; `--direct` / `--as bot` reject `--at`. A literal `<@…>` in the
   read-back => `E_LITERAL_MENTION` (exit 1; keep the messageId and fix with `edit`, never recall+repost).
2. **Group mentions must be paired** — placeholder in the body **and** `--at`; otherwise the send is refused (exit 2).
3. **Verify only your own `messageId`** — literals in older messages are historical; do not delete a successful send.
4. **Idempotency** — pass `--uuid` when retrying; `idempotentHit: true` means it already happened; never retry blindly.
5. **Explicit fallback** — if `dws-hub` lacks a capability, use `dws` and print `fallback: dws — <reason>` on the first line.
6. **Recall is preview-first; forward is real-first** — `recall` without `--yes` only previews (exit 0,
   `dryRun:true, executed:false`); it preflights the message and refuses conversation mismatches.
   `forward` sends immediately unless `--dry-run`, validates both conversation ids, and verifies the
   new message lands in the destination conversation. Use `edit` for content errors, never recall+repost.

## 6. Troubleshooting

| Symptom | Look at |
|---|---|
| Sent but no mention | `read chat` around that `messageId`: literal `<@…>` means wrong call shape |
| Empty read but messages exist | `complete/stopReason`, group name uniqueness, time window |
| Exit 3 with an auth message / Exit 4 | `dws-hub read auth`; then `dws auth login --device` |
| Service not working | `dws-hub health`, `dws-hub service status`, `<data root>/logs/service.log` |
| Consumer not delivering | `dws-hub follow status`; `logs/inbox-skipped-*.jsonl` when `DWS_HUB_INBOX_CMD` is unset |
