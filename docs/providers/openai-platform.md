# OpenAI Platform

Organization usage and billed cost from the [OpenAI Platform](https://platform.openai.com) Admin API, one source per admin key.

- **Source:** `src/providers/openai-platform.ts`; keys in `src/providers/openai-platform-keys.ts` and `src/secret-store.ts`; capacity in `src/quota/openai-platform.ts`; commands in `src/platform-key-cli.ts`
- **Loading:** lazy (`src/providers/index.ts`)
- **Test:** `tests/providers/openai-platform.test.ts`, `tests/openai-platform-e2e.test.ts`, `tests/openai-platform-key-store.test.ts`, `tests/openai-platform-issues.test.ts`, `tests/quota-openai-platform.test.ts`, `tests/cli-platform-key.test.ts` and `tests/openai-platform-excluded-totals.test.ts`

## Where it reads from

Not local disk. For each key, CodeBurn calls:

```
GET https://api.openai.com/v1/organization/costs?bucket_width=1d&group_by=line_item&...
GET https://api.openai.com/v1/organization/usage/completions?bucket_width=1d&group_by=model&...
```

Costs give billed dollars per line item, and usage gives tokens and request
counts per model. The two are joined into one row per UTC day and model. Costs
lag usage by a few hours, so a day the bill has not reached yet is priced from
its tokens at list rates and marked estimated. A day whose bucket closed more
than 24 hours ago is priced by the bill alone, so a model whose line names it
differently is never billed twice; on a younger day (today, yesterday, a day
still in a Costs backlog) a model the partial bill has no line for yet is
estimated instead of shown at $0. Only USD lines count. Pages walk forward from
the range start, at most 40 pages per endpoint, so a lifetime range is clamped
to the last 1,240 days.

A row sits at noon UTC of its day. Today's bucket is still filling, so before
12:00 UTC its row sits at the time of the fetch instead, inside a `today`
range (which ends now). A tool or storage charge, or any row with no request,
carries its cost and tokens but counts as no request and no session.

## Authentication

It needs an **organization Admin key** (`sk-admin-…`) with **Usage API: Read**,
created at platform.openai.com under Settings → Organization → Admin keys. A
project key does not work. OpenAI refuses a `sk-proj-…` key with HTTP 403:

```
codeburn: OpenAI Platform (Personal) usage and costs request failed (HTTP 403). Needs an organization Admin key (sk-admin-…) with Usage API: Read. You have insufficient permissions for this operation. Missing scopes: api.usage.read. ...
```

`OPENAI_API_KEY` is never read.

A key OpenAI refuses (401 or 403) is not shown as $0. The provider row in the
menubar payload carries an `issues` entry for it (`kind: "accessDenied"`, with
the message `Needs an organization Admin key (sk-admin-…) with Usage API:
Read`), `codeburn quota` reports it as `accessDenied`, and the Windows tray and
the desktop app show the same text. Any other failure (no network, another HTTP
status, an unreadable answer) is `unreachable`. An issue stands as long as the
fetch it came from, 120 seconds.

## Keys

Keys come from two places, merged:

- **The key store.** `codeburn platform-key set <label>` reads the key from
  stdin, or prompts for it without echo in a terminal. Windows encrypts it
  with DPAPI (CurrentUser) in
  `~/.config/codeburn/openai-platform-keys/<id>.dpapi`; macOS keeps it in the
  Keychain and Linux in libsecret (service `codeburn-openai-platform`, account
  `<id>`), falling back to an unencrypted 0600 `<id>.key` file when neither is
  there. Only metadata sits in `~/.config/codeburn/openai-platform-keys.json`:
  each key's id, label, kind (`admin`, `project` or `other`), the first 12 hex
  digits of its sha256, and which backend holds it. The Windows tray and the
  desktop app save keys through the same command, handing the key over on
  stdin. The key never reaches a command line: DPAPI's PowerShell gets it on
  stdin and hands it back on the console stream, never as a cmdlet parameter
  or pipeline output (which PowerShell module logging and transcription
  record), and the Keychain gets it as a `/usr/bin/security -i` command on
  stdin. Every secret-store child is killed after 20 seconds (90 for a
  Keychain or libsecret call, which may wait on an unlock prompt), and a key
  it did not return reads as unreadable.
- **The environment.** `OPENAI_ADMIN_KEY` is the key `default` (label
  Default), and `OPENAI_ADMIN_KEY_<LABEL>` is the key `<label>`
  (`OPENAI_ADMIN_KEY_BUSINESS` is Business, id `business`). A value that does
  not start with `sk-` is ignored. An env key wins over a stored key with the
  same id.

```bash
printf '%s\n' "$KEY" | codeburn platform-key set Personal   # or run it in a terminal to be prompted
codeburn platform-key list                                 # label, kind, stored or env, sha256 prefix
codeburn platform-key list --format json
codeburn platform-key remove Personal                      # exits 0 when there is none
```

A label is 1 to 32 letters, digits, spaces, `_` or `-`, with at least one letter
or digit, the same rule the tray and the desktop app use; `platform-key set`
and `platform-balance set` refuse anything else and say why (`a label is at
most 32 characters (this one has 40).`). It becomes an id by lowercasing it and
turning every run of other characters into one dash (`My Org` is `my-org`),
and is shown in title case. `set` refuses a value that does not start with
`sk-` and warns on stderr when it is not an `sk-admin-` key. It reads the key
back from the store before it writes the metadata, so a key the store cannot
return is never listed. On success it prints `Saved OpenAI Platform key
"Personal" (admin key, sha256 <12 hex>), encrypted with Windows DPAPI` (or `in
the macOS Keychain`, `in the libsecret keyring`); on the file backend it says
`UNENCRYPTED in a 0600 file` and warns on stderr. `list` reads the metadata
only and never decrypts anything; `--format json` gives each stored key its
`storage` backend, and the text list marks a file-backed key `stored,
unencrypted file`. `remove` keeps a key listed, and exits 1, when the store
still returns its secret after the delete, so a key is never reported gone
while it is still on the machine. Saves and removes take a lock file beside
the metadata (`openai-platform-keys.json.lock`) and re-read it under the lock,
so the tray and the desktop app saving at once never drop each other's key.

A stored key is decrypted only when a fetch has to run, once per process, and
the first decrypt reads every configured stored key together: on Windows that
is one PowerShell start however many keys there are. A run whose fetch is
already answered for the range decrypts nothing.

The same key under two names is one org and one source. Two different admin
keys of one org answer the same org-wide pages: the later key counts nothing
(`codeburn: OpenAI Platform (Business) answers with the same organization's
usage as Personal: counted once, under Personal.`), and `codeburn quota` notes
it on that key's account. Keys are ordered Personal first, then Default, then
by label; that order decides the provider's account rows, `platform-key list`
and `codeburn quota`.

`CODEBURN_SECRET_STORE=file` forces the 0600 file backend (tests set it, so
they never reach a real keychain or DPAPI).

## Caching

Within one process each key's fetch is memoized for 120 seconds, because one CLI
run parses several ranges and a long-running `codeburn serve` still has to see
new usage. A range inside one already fetched is answered from that fetch. The
first source parse starts every key's fetch at once, so N keys cost one round
of page walks, and a key whose walk could not reach OpenAI at all is not walked
again for another range in the same process. The session cache's env
fingerprint covers the configured key set (each key's id and sha256 prefix, env
and stored alike, from the metadata file alone), so adding, removing or
replacing a key re-reads the section.

The daily cache seals each past day's slice like any other provider's, but the
Admin API answers a past day again on every run. So an all-provider period lays
this run's fetched days over the sealed ones wherever they explain at least as
many requests (an equal count is a bill that landed after the day sealed its
estimate), and adds the dates the cache never held: a key added after history
was sealed, or a first run that was offline. A sealed day with more requests
stays, so a key removed since, or a fetch that failed this run, never shrinks
history.

## Deduplication

Per `openai-platform:<key sha256 prefix>:<UTC day>:<model>`. Two keys of one org
are caught before that, by their identical pages (see Keys).

## Not counted in totals by default

A row is a **daily aggregate per model**, with no request ids or timestamps.
Local tools that call the API with a key from the same org (Codex signed in
with an API key, OpenCode, Cline...) already record those requests in their own
sessions, and nothing in a daily row can be matched against them. So, like the
[Vercel AI Gateway](vercel-gateway.md):

- it is **always shown** as its own provider row (`excludedFromTotal: true` in
  the menubar payload, `overview.excludedProviders` in `--format json`, and a
  footnote under text reports);
- it is **excluded** from every headline total, per-model row, daily row and
  history point by default;
- it is **unaffected** under `--provider openai-platform`.

```bash
codeburn platform-totals on       # count it; codeburn platform-totals off to undo
codeburn platform-totals          # show the current setting
```

`include` and `exclude` work too, as they do for `gateway-totals`. The setting
is `includeOpenAIPlatformInTotals` in `~/.config/codeburn/config.json` and is
read-side only: the daily cache keeps the slice either way.

ChatGPT-login Codex is billed to the ChatGPT plan, not the Platform org, and
never appears here.

## Accounts

With two or more keys, the provider row splits into one account row per key
(`providerDetails[].accounts` in the menubar payload, `providerAccounts` in the
JSON report), labelled from the key. `--account <id>` scopes `status`, `models`,
`sessions`, `export` and `audit` to one key, as it does for
[Codex](codex.md#accounts). Each key's rows land in the project `OpenAI
Platform (<Label>)`, or `OpenAI Platform` with a single key.

## Capacity (`codeburn quota`)

OpenAI has no API for a prepaid credit balance, so the ring is layered on what
can be known, per key:

1. **Spend limit.** `GET /v1/organization/spend_limit` with a `threshold_amount`
   above 0: the ring is month-to-date spend against that threshold, labelled
   `Monthly hard limit` while `enforcement.status` is `enforcing`, else
   `Monthly spend limit`. The API gives `threshold_amount` as an integer number
   of **cents** (`10000` is a $100 limit); CodeBurn converts it to dollars, and
   a limit in a currency other than USD is not drawn. It resets on the first of
   next month (UTC). A 404 (the API's "no hard spend limit"), a zero threshold
   or an `inactive` status mean "no limit" and fall through. A limit that could
   not be read (a 401 or 403 for a key without that scope, a 429 after the
   retry, a network error) falls through too, with a note saying so. None of
   them fail the account.
2. **Your balance entry.** Without a limit, a balance you entered for the key
   gives a `Credits (est.)` ring: the spend since the entry's date against its
   amount, with the note `≈ $X left of $Y (your entry <date> minus spend
   since)`. It is only ever an estimate, so it never marks the account
   exhausted (the account stays available, and the apps cap or tint the ring
   accordingly). Since 2026-10-28, ChatGPT Pro and Business plans add monthly
   API credit grants that expire and are spent before purchased credits, so the
   real balance can differ; the notes say so.
3. **Spend only.** With neither, there is no ring, and month-to-date and today's
   spend are notes.

Spend is the Costs API's billed dollars per UTC day, plus usage the bill has
not reached yet priced at list rates, as the provider rows price it. When that
estimate counts, a note says how much: `Includes $18.00 of usage OpenAI has
not billed yet, priced at list rates: Costs lag usage by a few hours.`

Every account carries the billing link
`https://platform.openai.com/settings/organization/billing/overview`.

```bash
codeburn platform-balance set Personal 25.50                         # as of today (local date)
codeburn platform-balance set Business 100 --as-of 2026-10-20 --expires 2027-10-20
codeburn platform-balance list --format json
codeburn platform-balance remove Personal
```

Entries are stored as `openaiPlatformBalances` in `config.json`, keyed by key id.
The amount must be a plain decimal above 0, `--expires` cannot be before
`--as-of`, and an entry past its expiry draws no ring and adds a note. The
entry's own day counts in full, from the UTC bucket that holds the local
midnight of `--as-of` (the day before it, east of UTC), so the estimate errs
toward less left in every time zone. The Windows tray and the desktop app enter
balances through the same command.

`codeburn quota --format json` adds `platformAccounts` (one report per key) once
any key is configured, and `providers[]` gains one `openai-platform` row that
summarizes the first key. `codeburn quota --provider openai-platform` reads
only these accounts, never another provider's credentials, in the same JSON
shape. The text table prints one block per key (`OpenAI Platform Personal`,
...), its notes wrapped to the table's width.

```json
{
  "id": "business",
  "label": "Business",
  "available": true,
  "connection": "connected",
  "windows": [{ "label": "Credits (est.)", "usedPct": 15 }],
  "ringKind": "credits-estimate",
  "spend": { "monthToDateUsd": 11.5, "todayUsd": 1.5 },
  "credits": { "anchorUsd": 50, "asOf": "2026-10-21", "spentSinceUsd": 7.5, "remainingUsd": 42.5, "expiresAt": "2027-10-20" },
  "notes": ["≈ $42.50 left of $50.00 (your entry 2026-10-21 minus spend since)", "..."],
  "billingUrl": "https://platform.openai.com/settings/organization/billing/overview"
}
```

`connection` is `connected`, `accessDenied` or `unreachable`; a refused key has
`available: false`, `spend: null`, the admin-key message as `error`, and
OpenAI's own sanitized message as a note (`OpenAI said: …`). `limit` (with
`thresholdUsd` and `enforcing`) replaces `credits` on a spend-limit ring. A key
that does not answer within the quota command's per-provider timeout reads as
unreachable (`Timed out.`).

## Quirks

- OpenAI buckets usage and spend by **UTC day**: today and the month start at
  UTC midnight, not local midnight. A balance entry's `--as-of` defaults to
  your local date.
- `num_model_requests` is the row's call count, so one row can stand for many
  requests while carrying one cost and token figure.
- `input_tokens` includes cached and cache-write tokens; the row's input is the
  uncached remainder, as Codex normalizes it. Reasoning is inside
  `output_tokens`.
- A line item without a `<model>, <token kind>` shape (tool calls, file search,
  storage) keeps its whole text as the row's model.
- A 429 is retried once after its `Retry-After` (at most 10 seconds).
- Error text is OpenAI's `error.message` (or `error` itself when it is a
  string, as in a 403's permission error), sanitized (org, project, user and
  key ids redacted) and cut to 400 characters. A key never reaches stderr, a
  payload or a log; the label does.

## When fixing a bug here

1. Run `codeburn doctor --provider openai-platform`: it names each key by label,
   kind and source, and says when one is not an Admin key.
2. Reproduce with `codeburn report --provider openai-platform -p week --format json`
   and `codeburn quota --format json`.
3. Compare the day totals to the Usage page on platform.openai.com, in UTC.
