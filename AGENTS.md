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
