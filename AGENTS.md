# CodeBurn fork

## Before taking upstream changes

For updates from `getagentseal/codeburn` into `Brandin/codeburn`, including
merges, rebases, cherry-picks and restorations, review behavior even when
Git reports no conflicts.

1. Identify the pre-update fork commit, the last incorporated upstream commit
   and the incoming upstream commit. Review the full upstream diff, including
   new files, release notes and tests. Compare it with what the fork actually
   does. A new preference can hide an existing feature.

   As a first pass, set `old` and `new` to the two upstream revisions and
   use Git to highlight settings and defaults. Review the remaining changes
   too, since behavior can change without any of these terms.

   ```sh
   git log --oneline "$old..$new"
   git diff -G '(default|Default|DEFAULT|[Ss]ettings|[Pp]refs|[Mm]igrat|[Ff]allback|true|false)' "$old" "$new"
   git diff "$old" "$new"
   ```

2. For each change in functionality or defaults, tell Brandin what the fork
   does today, what upstream proposes, and the effect on new installs and
   upgrades. Ask whether to keep the fork behavior or accept upstream for
   each change. Group related questions. Keep the current behavior pending a
   decision. A request to sync alone does not accept changed defaults.
3. Record the decisions and affected checks in the update summary. Add lasting
   fork choices below with a regression test. Compare the candidate with the
   pre-update fork and check both missing preferences and explicit saved
   choices. If upstream changes a test for a fork choice, confirm the decision
   before changing the expectation.

## Preserved behavior

- **Show reset time** in the Windows Capacity Dock defaults to on for new
  installs and older settings without `showResetTime`. Honor a saved `false`. The
  countdown under a ring still needs a dock size of at least 80%.
  Run `npx vitest run tests/windows-dock-gauge.test.ts` from the repository root.
- The Windows Capacity Dock and tray quota popover show the provider's reset
  countdowns even when a usage forecast is available. Keep both countdowns
  visible in dual rings. Forecasts belong in Plan and quota alerts.
  Run `npx vitest run tests/windows-dock-gauge.test.ts tests/windows-claude-accounts.test.ts`.
- Keep account tabs, badges, signed OpenAI Platform billing and the existing
  Windows tray, Mac menu bar, desktop and VS Code layouts. Keep streaks, grades
  and the model audit table. Check `tests/windows-*.test.ts`, the Mac menu bar
  tests and the desktop Overview, Models and PlansPlatform tests.
- Open the classic terminal on new installs and upgrades. Select the alternate
  dashboard only for a run with `--modern`. Honor `--classic` and the screen
  reader fallback. Check `tests/terminal/default-screens.test.ts`.
- Preserve billed logins, signed credits and separate Gateway and Platform
  opt-ins across history migrations, charts and reports. Use the model's
  explicit rate for completed Codex searches. Check
  `tests/daily-cache-accounts.test.ts`, `tests/providers/codex-money.test.ts`,
  `tests/openai-platform-excluded-totals.test.ts` and `tests/sharing/joint.test.ts`.
- Keep `recap` and `lines` manual. Keep automatic recap prompts, the recap
  shortcut and daily news checks out of the apps. Desktop plan history
  requires an explicit opt-in on both new installs and upgrades. Respect
  disabled providers and keep account names and emails out of saved history.
  Run `npm --prefix app test -- renderer/App.test.tsx renderer/sections/Settings.test.tsx renderer/sections/Plans.test.tsx electron/quota`.
