# Plans and provider quota

## Plans

```bash
codeburn plan set claude-max                                  # $200/month
codeburn plan set claude-pro                                  # $20/month
codeburn plan set cursor-pro                                  # $20/month
codeburn plan set copilot-pro                                 # 1500 AI Credits ($15 equivalent)
codeburn plan set google-ai-pro                               # $19.99/month, Antigravity usage
codeburn plan set custom --monthly-usd 200 --provider codex   # ChatGPT Pro-style custom plan
codeburn plan set custom --credits 20000 --provider copilot   # org Copilot allotment
codeburn plan reset --provider codex                          # remove one provider plan
codeburn plan set none                                        # disable plan view
codeburn plan                                                 # show configured plans
codeburn plan reset                                           # remove plan config
```

Subscription tracking for Claude Pro, Claude Max, Cursor Pro, Copilot (AI credits), and custom provider plans. Plans are stored per provider, so you can track Claude and Codex/Cursor subscriptions at the same time. Grok Build has two subscriptions, Cursor Pro for the desktop app and SuperGrok for the `grok` command line, and each counts only its own usage; the dashboard shows one overage line per active provider plan. A legacy/custom `all` plan remains a single aggregate plan and is replaced when you add a provider-specific plan, avoiding double-counted overage rows. Existing single-plan config is still read as a fallback. USD presets use publicly stated plan prices (as of April 2026). Copilot presets use official individual AI-credit allotments (Pro 1,500 / Pro+ 7,000 / Max 20,000; fetched 2026-08-23) — not the $10 / $39 / $100 sticker prices — and spend is `total_nano_aiu / 1e9`, never token-priced USD. Google presets (`google-ai-pro` $19.99, `google-ai-ultra-5x` $99.99, `google-ai-ultra-20x` $199.99; US prices fetched 2026-10-07) count Antigravity usage only, since Gemini CLI no longer signs in with these plans.

## Provider quota

`codeburn quota` reads how much of each provider's plan you have already spent, from the credentials the tools themselves keep on this machine. Claude, Codex, Gemini, GitHub Copilot and Kimi are read from their own signed-in sessions; Antigravity is read from its local language server or, when that gives no reading, from `agy usage`, which CodeBurn starts at most once every five minutes.

```bash
codeburn quota               # table of every provider and its windows
codeburn quota --format json # machine-readable, pipe to jq
codeburn quota --provider codex # one provider only
```

Providers you are not signed in to are listed with `available: false` and no error. Reads run in parallel with a short per-provider timeout, and the command always exits 0 so a status bar or tray can poll it safely.

Codex quota is the ChatGPT login in `~/.codex/auth.json` (the account the Codex app is signed into), checked against `https://chatgpt.com/backend-api/wham/usage`. When a second home also has an `auth.json` (`CODEX_HOME` if it points somewhere else, a sibling such as `~/.codex_personal` or `~/.codex_business`, or a path in `codexHomes` in the CodeBurn config), `codeburn quota` adds a `codexAccounts` array and the table prints one block per login. A pinned `~/.codex_personal` stays Personal when the desktop app rewrites `~/.codex`, and a home that names a workspace already covered by another home is not listed again. `providers[]` still has a single `codex` row for the `~/.codex` login. Usage reports split each login's calls out separately; see [Codex accounts](providers/codex.md#accounts).

Grok Build quota can also be read from a user API key. `codeburn grok-key set <label>` stores the key, CodeBurn exchanges it for that account's session, and `quota --format json` adds a `grokBuildAccounts` array with one row per key. The Capacity Dock draws one Grok ring per key. The Grok CLI login in `~/.grok` stays the fallback when no key is configured. `CURSOR_API_KEY` and `CURSOR_API_KEY_<LABEL>` win over a stored key with the same label.

OpenAI Platform is read with an organization Admin key (`sk-admin-…` with Usage API: Read) from `codeburn platform-key set <label>`, the Windows tray or the desktop app, or from `OPENAI_ADMIN_KEY` / `OPENAI_ADMIN_KEY_<LABEL>`. OpenAI has no API for a prepaid credit balance, so each key gets at most one ring, in this order:

1. **Monthly hard limit / Monthly spend limit:** the org's spend limit (`/v1/organization/spend_limit` with a threshold above 0; the API reports it in cents, so `10000` is $100) against month-to-date spend, resetting on the first of the month (UTC). "Hard" while OpenAI enforces it. A limit the key cannot read is said in a note.
2. **Credits (est.):** with no limit, the balance you entered (`codeburn platform-balance set Personal 25.50`, or in the apps) minus the spend since that day, shown as `≈ $X left of $Y`. It is an estimate and never marks the account exhausted. Since 2026-10-28, ChatGPT Pro and Business plans add monthly API credit grants that expire and are spent before purchased credits, so the real balance can differ.
3. **No ring:** month-to-date and today's spend as notes.

Spend is the Costs API's billed dollars in UTC days, plus usage the bill has not reached yet priced at list rates (Costs lag usage by a few hours; a note says how much). Every key links to its billing page. A key OpenAI refuses (a `sk-proj-…` project key gets HTTP 403, "Missing scopes: api.usage.read") reads `Needs an organization Admin key (sk-admin-…) with Usage API: Read` instead of $0. `codeburn quota --format json` adds a `platformAccounts` array with one report per key and a single `openai-platform` row in `providers[]` for the first key (Personal, then Default, then by label), and the table prints one block per key. `codeburn quota --provider openai-platform` reads only these, without any other provider's credentials. See [OpenAI Platform](providers/openai-platform.md#capacity-codeburn-quota).

```json
{
  "providers": [
    {
      "id": "claude",
      "name": "Claude",
      "available": true,
      "plan": "Max 20x",
      "windows": [{ "label": "Weekly", "usedPct": 42.5, "resetsAt": "2026-09-08T12:00:00.000Z" }]
    }
  ]
}
```


### Plan history in the desktop app

Plan history starts off on new installs and upgrades. To enable it, open **Settings > Plans > Plan history**. The Plans page then shows daily peaks for each quota window. Expand a row to see the days recorded for that account. The app numbers accounts separately for each provider.

While enabled, the app records fresh quota readings. Its first scheduled check is one minute after startup or activation, followed by checks every 30 minutes while the app runs, including with the window hidden. Closed or sleeping time can leave gaps. Disabled providers and rate limits are respected. Background checks never open the macOS Keychain or renew a login. After a manual refresh, an in-memory Claude login can be used until it expires, changes or is refused, or you turn off Claude or history.

The local file `limit-history.json` in the desktop app's data folder stores provider, account hash when available, window, usage, time, reset and plan. It omits login names, email addresses and tokens. The display covers 90 days. Each write gradually removes older readings to protect against clock errors. Turning history off stops checks and recording and hides the panel. It leaves the file in place. A damaged file is set aside as `limit-history.json.damaged`.

## Claude accounts

If you switch between Claude identities on one machine (a personal plan and a work login, or one login moving between a personal and a team organization), codeburn can split Claude usage by the one that was signed in. An identity is one account in one organization (or the account alone when Claude reports no organization), labelled with the organization name; accounts that would share a label get the first 4 hex characters of their account hash appended.

Claude Code transcripts do not record which account wrote them. What exists is a live snapshot: the account currently signed in to each Claude config directory (`oauthAccount` in its `.claude.json`). So every time codeburn reads sessions (CLI, menubar or desktop refresh), it reads that snapshot and appends a line to `~/.config/codeburn/identity-log.v1.json` when the account or organization differs from the last line for that config directory. The line holds the first 12 hex characters of the sha256 of the account and organization ids, the organization name as the default label, the time, and the config directory. Raw ids, emails and tokens are never written, and the log never leaves the machine: sync and sharing do not send it.

Each Claude call belongs to the identity of the last observation at or before it, in its own config directory, so a session that switched account with `/login` is split between them in the totals per identity. Per-session views (`sessions`, the export column, `--identity`) use the identity at the session's first message. That is as precise as the observations:

- A switch is dated to when codeburn next observed it, not to the moment you logged in. Sessions started in that gap go to the identity observed before.
- Sessions started before codeburn first observed an identity are `unattributed`, and stay that way.
- A config directory without a signed-in account (an API key user) records nothing, so its sessions stay with the last identity observed there, or `unattributed`.

With one identity nothing changes anywhere. Once codeburn has seen two or more, `codeburn report --format json` carries `identities`, `codeburn sessions --format json` an `identity` per row and `codeburn export` a last `identity` column, whatever the period or filter. The report dashboard panel and the desktop Overview card and Sessions filter appear when the period itself holds two or more.

```bash
codeburn identity list                        # observations, and sessions and cost per identity
codeburn identity-label 3f2a9c1d0b7e work     # rename an identity locally
codeburn report --format json --identity work # one identity only (label or hash)
codeburn sessions --identity unattributed
```
