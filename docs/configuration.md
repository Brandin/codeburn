# Configuration

## Currency

```bash
codeburn currency GBP          # set to British Pounds
codeburn currency AUD          # set to Australian Dollars
codeburn currency JPY          # set to Japanese Yen
codeburn currency CNY          # set to Chinese Yuan
codeburn currency RON          # set to Romanian Leu
codeburn currency              # show current setting
codeburn currency --reset      # back to USD
```

Any [ISO 4217 currency code](https://en.wikipedia.org/wiki/ISO_4217#List_of_ISO_4217_currency_codes) is supported (162 currencies). Exchange rates fetched from [Frankfurter](https://www.frankfurter.app/) (European Central Bank data, free, no API key) and cached for 24 hours. Config stored at `~/.config/codeburn/config.json`. The currency setting applies everywhere: dashboard, status bar, menu bar, CSV/JSON exports, and JSON API output.

## Model aliases

If you see `$0.00` for some models, the model name reported by your provider does not match any entry in the LiteLLM pricing data. This commonly happens when using a proxy that rewrites model names.

```bash
codeburn model-alias "my-proxy-model" "claude-opus-4-6"   # add alias
codeburn model-alias --list                                # show configured aliases
codeburn model-alias --remove "my-proxy-model"             # remove alias
```

Aliases are stored in `~/.config/codeburn/config.json` and applied at runtime before pricing lookup. The target name can be anything in the [LiteLLM model list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) or a canonical name from the fallback table (e.g. `claude-sonnet-4-6`, `claude-opus-4-5`, `gpt-4o`). Built-in aliases ship for known proxy model name variants. User-configured aliases take precedence over built-ins.

## Local models, custom prices, and proxies

```bash
codeburn price-override my-model --input 0.27 --output 1.10   # USD per 1M tokens
codeburn model-savings "llama3.1:8b" gpt-4o                   # local model, counted as savings
codeburn model-flat-rate auto-genius                          # subscription SKU, $0 is correct
codeburn proxy-path ~/work/copilot-repo                       # subscription-covered project
```

`price-override` sets exact rates for any model (input, output, cache read, cache creation), useful for private deployments or models LiteLLM prices wrong. `model-savings` maps a free local model to a paid baseline: the local calls stay $0, and the dashboard shows what the same tokens would have cost on the baseline. `model-flat-rate` marks a subscription-billed product SKU so the unpriced warning stays quiet and `model-alias` is not suggested — aliasing those ids invents spend. `--remove` also opts out of a built-in SKU. `proxy-path` marks a project routed through a subscription-backed proxy (e.g. Claude Code over GitHub Copilot), so its API-rate cost is reported as subscription-covered and your net out-of-pocket stays honest. All four support `--list` and `--remove`.

## Logins, keys and balances

```bash
printf '%s\n' "$KEY" | codeburn platform-key set Personal   # OpenAI Platform admin key, read from stdin
codeburn platform-balance set Personal 25.50                 # the credit balance the billing page shows
codeburn platform-totals on                                  # count OpenAI Platform in headline totals
```

These keys in `~/.config/codeburn/config.json` hold the settings the commands write, or ones you add by hand:

| Key | What it does |
|-----|--------------|
| `codexHomes` | Extra Codex homes (array of paths, `~` expands). Each one's own `auth.json` is a second quota login, and its own `sessions/` tree is walked for usage. Added to `~/.codex`, `CODEX_HOME` and the sibling `~/.codex_*` folders CodeBurn finds by itself. See [Codex](providers/codex.md#homes-and-session-files). |
| `includeOpenAIPlatformInTotals` | `true` counts OpenAI Platform org usage in headline totals. Off by default, since local tools using a key from the same org already count those requests. Set with `codeburn platform-totals on` / `off`. |
| `includeGatewayInTotals` | The same switch for Vercel AI Gateway, set with `codeburn gateway-totals include` / `exclude`. |
| `openaiPlatformBalances` | The balance entered per OpenAI Platform key id: `{ "personal": { "amountUsd": 25.5, "asOf": "2026-10-31", "expiresAt": "2027-10-31" } }`. OpenAI has no balance API, so `codeburn quota` estimates what is left from it. Set with `codeburn platform-balance set`. |

OpenAI Platform admin keys are not kept in `config.json`. `codeburn platform-key set` encrypts each one with the OS secret store (DPAPI on Windows, the Keychain on macOS, libsecret on Linux, else a 0600 file) and writes only its label, kind and a short sha256 to `~/.config/codeburn/openai-platform-keys.json`. The Windows tray and the desktop app use the same store. See [OpenAI Platform](providers/openai-platform.md).

## Price discounts

```bash
codeburn price-discount set claude 20                  # 20% off calculated Claude Code costs
codeburn price-discount set claude-opus-4-8:output 30  # one model's output tokens
codeburn price-discount list                           # or: price-discount remove <scope>
```

On an enterprise agreement you pay a percentage off list price. `price-discount` takes that percentage off every cost CodeBurn calculates from tokens, after long-context tiers and fast or flex rates, so the discount follows LiteLLM's list prices as they change. A scope is a provider id (as in `--provider`), a model id, or a model id and token kind (`input`, `output`, `cacheWrite`, `cacheRead`); the most specific scope wins. Costs a tool recorded itself and subscription-included calls are left as they are. `codeburn models` shows the effective discount per row, and export records carry `listCost`. Discounts are stored under `discounts` in `~/.config/codeburn/config.json` and apply to all history, not from a date. Optimize findings and savings estimates use list prices.

## Environment variables

Override data directories and paths, and supply API keys.

| Variable | Description |
|----------|-------------|
| `CLAUDE_CONFIG_DIR` | Override Claude Code data directory (default: `~/.claude`) |
| `CLAUDE_CONFIG_DIRS` | OS-delimited list of Claude data directories to scan together (e.g. `~/.claude-work:~/.claude-personal`). Sessions merge into one row per project. Overrides `CLAUDE_CONFIG_DIR` when set. |
| `CODEX_HOME` | Override Codex data directory (default: `~/.codex`). Live quota still reads `~/.codex` as its own login, and also reads this directory when it is a different folder. |
| `CODEBUFF_DATA_DIR` | Override Codebuff data directory (default: `~/.config/manicode`) |
| `CODEBURN_SECRET_STORE` | `file` keeps OpenAI Platform keys in a 0600 file instead of the OS secret store (tests and CI). |
| `CODEWHALE_HOME` | Override the exact CodeWhale home directory; sessions are read from `<CODEWHALE_HOME>/sessions` |
| `FACTORY_DIR` | Override Droid data directory (default: `~/.factory`) |
| `KIMI_SHARE_DIR` | Override Kimi Code CLI share directory (default: `~/.kimi`) |
| `KIMI_MODEL_NAME` | Override Kimi model name when Kimi sessions do not record the model |
| `LINGTAI_HOME` | Override LingTai data directory (default: `~/.lingtai`) |
| `LINGTAI_TUI_HOME` | Alternate override for LingTai data directory; `LINGTAI_HOME` takes precedence |
| `LINGTAI_TUI_GLOBAL_DIR` | Override LingTai TUI global directory used for project registry discovery (default: `~/.lingtai-tui`) |
| `OPENAI_ADMIN_KEY` | OpenAI Platform organization Admin key (`sk-admin-…`, Usage API: Read), shown as the account Default. Wins over a stored key with the same id. |
| `OPENAI_ADMIN_KEY_<LABEL>` | One more OpenAI Platform admin key per org, shown under `<LABEL>` in title case (`OPENAI_ADMIN_KEY_BUSINESS` is Business). |
| `CURSOR_API_KEY` | Grok Build user API key, shown as the account Default. Wins over a stored key with the same id. |
| `CURSOR_API_KEY_<LABEL>` | One more Grok Build API key, shown under `<LABEL>` in title case (`CURSOR_API_KEY_P1` is P1). |
| `OPENCODE_DATA_DIR` | Override the OpenCode-compatible data directory (default: `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`). Point at a renamed/forked build, e.g. `~/.local/share/mimicode`. Exact directory; no `opencode` suffix is appended. |
| `OPENCODE_DB_PREFIX` | Override the SQLite DB filename prefix for OpenCode discovery (default: `opencode`, matching `opencode*.db`); e.g. `mimicode` discovers `mimicode*.db`. SQLite storage only. |
| `QWEN_DATA_DIR` | Override Qwen data directory (default: `~/.qwen/projects`) |
| `VIBE_HOME` | Override Mistral Vibe home directory (default: `~/.vibe`) |
| `WARP_DB_PATH` | Override Warp database path (default: Warp Stable, then Warp Preview) |

