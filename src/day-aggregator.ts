import { addSliceInto, emptyAccountDaySlice, NO_ACCOUNT_KEY, projectDayKey, type AccountDaySlice, type DailyEntry, type ProjectDayStats, type ProviderDaySlice } from './daily-cache.js'
import type { PeriodData } from './menubar-json.js'
import { CATEGORY_LABELS, type ProjectSummary, type SessionSummary, type TaskCategory } from './types.js'
import { behavioralCallWeight, isBehavioralTurn } from './behavioral-weight.js'
import { countsAsSession } from './session-output.js'
import { projectOriginKey } from './git-origin.js'
import { billableOutputTokens, getPricedLocalSavingsBaseline, modelRowKey, ownValue } from './models.js'

function emptyEntry(date: string): DailyEntry {
  return {
    date,
    cost: 0,
    savingsUSD: 0,
    calls: 0,
    sessions: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    editTurns: 0,
    oneShotTurns: 0,
    models: Object.create(null),
    categories: {},
    providers: {},
  }
}

export function dateKey(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/// Bucket an ISO timestamp under an explicit IANA timezone instead of the
/// machine's local one. `en-CA` emits the ISO-ish YYYY-MM-DD layout directly,
/// so formatToParts under the given `timeZone` yields exactly that shape. Used
/// to re-aggregate the same parse under a cache's OLD tzKey when a timezone
/// change forces a full re-derive (issue #770): comparing that bucketing to the
/// fresh one shows exactly which turns re-bucketed across local midnight.
export function dateKeyInTz(iso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso))
  let year = '', month = '', day = ''
  for (const p of parts) {
    if (p.type === 'year') year = p.value
    else if (p.type === 'month') month = p.value
    else if (p.type === 'day') day = p.value
  }
  return `${year}-${month}-${day}`
}

function emptySlice(): ProviderDaySlice {
  return {
    calls: 0, cost: 0, savingsUSD: 0,
    sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: Object.create(null), categories: {},
  }
}

export function aggregateProjectsIntoDays(projects: ProjectSummary[], dateKeyFn: (iso: string) => string = dateKey): DailyEntry[] {
  const byDate = new Map<string, DailyEntry>()
  const ensure = (date: string): DailyEntry => {
    let d = byDate.get(date)
    if (!d) { d = emptyEntry(date); byDate.set(date, d) }
    return d
  }
  // Each Platform session is one key's daily model row. Keep its breakdown
  // separate until the fold so a later refresh can replace just that key.
  const platformSlices = new Map<ProviderDaySlice, Map<string, ProviderDaySlice>>()
  const billedPlatformSlices = new Set<ProviderDaySlice>()
  const ensureSlice = (day: DailyEntry, provider: string, account?: string): ProviderDaySlice => {
    let s = day.providers[provider]
    if (!s) { s = emptySlice(); day.providers[provider] = s }
    if (provider !== 'openai-platform' || !account) return s
    let parts = platformSlices.get(s)
    if (!parts) { parts = new Map(); platformSlices.set(s, parts) }
    let part = parts.get(account)
    if (!part) { part = emptySlice(); parts.set(account, part) }
    return part
  }
  const ensureProject = (holder: { projects?: Record<string, ProjectDayStats> }, project: string, path?: string): ProjectDayStats => {
    const projects = (holder.projects ??= {})
    const key = projectDayKey(project, path)
    // defineProperty so a project directory named "__proto__" becomes an own
    // key instead of mutating the prototype link.
    let p = Object.hasOwn(projects, key) ? projects[key] : undefined
    if (!p) {
      const originKey = projectOriginKey(path)
      p = { cost: 0, calls: 0, savingsUSD: 0, sessions: 0, ...(path ? { path } : {}), ...(originKey ? { originKey } : {}) }
      Object.defineProperty(projects, key, { value: p, enumerable: true, writable: true, configurable: true })
    }
    return p
  }
  // Every slice's account split is built on the side and attached at the end,
  // only to slices where some call named an account (see
  // ProviderDaySlice.accounts).
  const sliceAccounts = new Map<ProviderDaySlice, { keyed: boolean; accounts: Record<string, AccountDaySlice> }>()
  const ensureAccount = (slice: ProviderDaySlice, key: string): AccountDaySlice => {
    let entry = sliceAccounts.get(slice)
    if (!entry) { entry = { keyed: false, accounts: {} }; sliceAccounts.set(slice, entry) }
    if (key !== NO_ACCOUNT_KEY) entry.keyed = true
    let a = Object.hasOwn(entry.accounts, key) ? entry.accounts[key] : undefined
    if (!a) {
      a = emptyAccountDaySlice()
      Object.defineProperty(entry.accounts, key, { value: a, enumerable: true, writable: true, configurable: true })
    }
    return a
  }

  // A session split across projects counts once per day and provider, on its
  // earliest slice; each project it touched still counts it.
  const splitHeads = new Map<string, SessionSummary>()
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!session.projectSplit) continue
      const key = `${session.projectSplit.primaryProjectPath}\0${session.sessionId}`
      const head = splitHeads.get(key)
      if (!head || session.firstTimestamp < head.firstTimestamp) splitHeads.set(key, session)
    }
  }

  for (const project of projects) {
    for (const session of project.sessions) {
      const sessionDate = dateKeyFn(session.firstTimestamp)
      const sessionDay = ensure(sessionDate)
      const countSession = countsAsSession(session)
      const countsOnce = countSession && (!session.projectSplit
        || splitHeads.get(`${session.projectSplit.primaryProjectPath}\0${session.sessionId}`) === session)
      if (countsOnce) sessionDay.sessions += 1
      if (countSession) ensureProject(sessionDay, session.project, project.projectPath).sessions += 1
      // A session belongs to exactly one provider; its calls all carry it.
      const sessionCalls = session.turns.flatMap(t => t.assistantCalls)
      const sessionProvider = sessionCalls[0]?.provider
      if (sessionProvider && countSession) {
        const account = sessionCalls.find(c => c.account)?.account
        const slice = ensureSlice(sessionDay, sessionProvider, account)
        if (countsOnce) {
          slice.sessions! += 1
          // Under its first call that names an account, as the live session
          // counts attribute it (providerAccountsForPeriod).
          ensureAccount(slice, account ?? NO_ACCOUNT_KEY).sessions += 1
        }
        ensureProject(slice, session.project, project.projectPath).sessions += 1
      }

      for (const turn of session.turns) {
        if (turn.assistantCalls.length === 0) continue
        // Two bucketing rules, deliberately different per level:
        // - Turn-level judgments (category, editTurns, oneShotTurns) stay
        //   anchored to the turn's day (its timestamp — the user-message time,
        //   or the re-anchored first surviving call when the parser sliced
        //   the turn to a range, and falling back to the first assistant call
        //   when the user line is missing). They describe the whole exchange,
        //   not a per-call sum, so a sliced straddling turn reports them on
        //   each side's anchor day — summed across days they inflate, which
        //   is the accepted, documented semantics (see review on #852).
        // - Call-derived values (cost/savings/calls/tokens and the model,
        //   project, and provider-slice rollups built from them) bucket under
        //   EACH CALL's own local day (the per-call loop below). The parser
        //   slices straddling turns per range (issue #852), so every parse
        //   only holds in-range calls and per-call bucketing keeps day-N +
        //   day-N+1 equal to the whole range — and history.daily reconciled
        //   to the headline built from the same days. (Before the parser
        //   sliced per call, per-call bucketing here was what caused the
        //   constant offset against the whole-turn headline; the slice is
        //   what makes it exact now.)
        const turnDate = dateKeyFn(turn.timestamp || turn.assistantCalls[0]!.timestamp)
        const turnDay = ensure(turnDate)

        // A turn whose calls are all supplementary accounting (copilot rollup
        // / paired store rows) is not a behavioral exchange: its cost still
        // lands in the category, but it must add no turn/edit weight here or
        // sealed daily history diverges from the live session summaries
        // (which apply the same rule in buildSessionSummary).
        const behavioralTurn = isBehavioralTurn(turn)
        const editTurns = behavioralTurn && turn.hasEdits ? 1 : 0
        const oneShotTurns = behavioralTurn && turn.hasEdits && turn.retries === 0 ? 1 : 0
        const turnCost = turn.assistantCalls.reduce((s, c) => s + c.costUSD, 0)
        const turnSavings = turn.assistantCalls.reduce((s, c) => s + (c.savingsUSD ?? 0), 0)

        turnDay.editTurns += editTurns
        turnDay.oneShotTurns += oneShotTurns

        const cat = turnDay.categories[turn.category] ?? { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
        if (behavioralTurn) cat.turns += 1
        cat.cost += turnCost
        cat.savingsUSD += turnSavings
        cat.editTurns += editTurns
        cat.oneShotTurns += oneShotTurns
        turnDay.categories[turn.category] = cat

        // Cost stays attributed to every provider actually present in the turn,
        // but turn counts belong to exactly one slice. Otherwise carrying one
        // missing provider later re-adds a turn already present in the fresh
        // provider's slice. Highest call count wins; when the first call's
        // provider is tied for highest, replacing only on a strict increase
        // leaves that provider selected.
        const providersInTurn = new Map<string, { calls: number; cost: number; savingsUSD: number; account?: string }>()
        for (const call of turn.assistantCalls) {
          const acc = providersInTurn.get(call.provider) ?? { calls: 0, cost: 0, savingsUSD: 0, account: call.account }
          acc.calls += 1
          acc.cost += call.costUSD
          acc.savingsUSD += call.savingsUSD ?? 0
          providersInTurn.set(call.provider, acc)
        }
        let primaryProvider = turn.assistantCalls[0]!.provider
        let primaryCalls = providersInTurn.get(primaryProvider)!.calls
        for (const [provider, totals] of providersInTurn) {
          if (totals.calls > primaryCalls) {
            primaryProvider = provider
            primaryCalls = totals.calls
          }
        }
        for (const [prov, totals] of providersInTurn) {
          const turnSlice = ensureSlice(turnDay, prov, totals.account)
          const ownsTurn = prov === primaryProvider
          turnSlice.editTurns! += ownsTurn ? editTurns : 0
          turnSlice.oneShotTurns! += ownsTurn ? oneShotTurns : 0
          const sliceCat = turnSlice.categories![turn.category] ?? { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
          sliceCat.turns += ownsTurn && behavioralTurn ? 1 : 0
          sliceCat.cost += totals.cost
          sliceCat.savingsUSD += totals.savingsUSD
          sliceCat.editTurns += ownsTurn ? editTurns : 0
          sliceCat.oneShotTurns += ownsTurn ? oneShotTurns : 0
          turnSlice.categories![turn.category] = sliceCat
        }

        for (const call of turn.assistantCalls) {
          const callSavings = call.savingsUSD ?? 0
          // Same weight rule as buildSessionSummary: a supplementary
          // accounting call contributes cost/tokens but is not a distinct
          // request, so it must not increment any `calls` counter the daily
          // cache seals (day, project, model, provider slice).
          const callWeight = behavioralCallWeight(call)
          // Call-derived values bucket under the call's OWN day (see the
          // two-rule comment above). An unparseable call timestamp falls back
          // to the turn's anchor day rather than producing a garbage date key.
          const callDate = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDate : dateKeyFn(call.timestamp)
          const callDay = ensure(callDate)

          callDay.cost += call.costUSD
          callDay.savingsUSD += callSavings
          callDay.calls += callWeight
          const billableOut = billableOutputTokens(
            call.provider,
            call.usage.outputTokens,
            call.usage.reasoningTokens,
          )
          callDay.inputTokens += call.usage.inputTokens
          callDay.outputTokens += billableOut
          callDay.cacheReadTokens += call.usage.cacheReadInputTokens
          callDay.cacheWriteTokens += call.usage.cacheCreationInputTokens

          const dayProject = ensureProject(callDay, session.project, project.projectPath)
          dayProject.cost += call.costUSD
          dayProject.calls += callWeight
          dayProject.savingsUSD += callSavings

          // Keyed by the same row key every report uses, so a route sourced
          // from a provider column (Hermes `billing_provider`) survives into
          // the finalized day: the raw id alone cannot carry it. v33.
          const dayModelKey = modelRowKey(call.model, call.route)
          const model = ownValue(callDay.models, dayModelKey) ?? {
            calls: 0, cost: 0, savingsUSD: 0,
            inputTokens: 0, outputTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0,
          }
          model.calls += callWeight
          model.cost += call.costUSD
          model.savingsUSD += callSavings
          model.inputTokens += call.usage.inputTokens
          model.outputTokens += billableOut
          model.cacheReadTokens += call.usage.cacheReadInputTokens
          model.cacheWriteTokens += call.usage.cacheCreationInputTokens
          callDay.models[dayModelKey] = model

          const slice = ensureSlice(callDay, call.provider, call.account)
          slice.calls += callWeight
          slice.cost += call.costUSD
          slice.savingsUSD += callSavings
          slice.inputTokens! += call.usage.inputTokens
          slice.outputTokens! += billableOut
          slice.cacheReadTokens! += call.usage.cacheReadInputTokens
          slice.cacheWriteTokens! += call.usage.cacheCreationInputTokens

          const sliceAccount = ensureAccount(slice, call.account ?? NO_ACCOUNT_KEY)
          if (call.platformAliases) sliceAccount.platformAliases = call.platformAliases
          if (call.platformCostsOnly) sliceAccount.platformCostsOnly = true
          if (call.provider === 'openai-platform') {
            if (!call.isEstimated) billedPlatformSlices.add(slice)
            // openAIPlatformRowTimestamp always stays inside its UTC bucket,
            // even when two such buckets land on the same local report day.
            const utcDay = call.timestamp.slice(0, 10)
            for (const charge of call.platformCharges ?? []) {
              const prices = sliceAccount.platformPrices ??= []
              // Keep the original amount. The line's own savings rule only
              // applies if no Usage model matches it on the next refresh.
              prices.push({
                ...charge, utcDay, row: modelRowKey(charge.model),
                ...(getPricedLocalSavingsBaseline(charge.model) ? { isLocalSavings: true } : {}),
              })
            }
            const estimate = call.isEstimated ? call.costUSD : call.platformUsageEstimate
            if (estimate !== undefined) {
              const prices = sliceAccount.platformPrices ??= []
              prices.push({
                utcDay, model: call.model, row: dayModelKey, cost: estimate, source: 'estimated',
                usage: [callWeight, call.usage.inputTokens, billableOut, call.usage.cacheReadInputTokens, call.usage.cacheCreationInputTokens],
                ...(call.isLocalSavings ? { isLocalSavings: true } : {}),
              })
            }
          }
          sliceAccount.calls += callWeight
          sliceAccount.cost += call.costUSD
          sliceAccount.savingsUSD += callSavings
          sliceAccount.inputTokens += call.usage.inputTokens
          sliceAccount.outputTokens += billableOut
          sliceAccount.cacheReadTokens += call.usage.cacheReadInputTokens
          sliceAccount.cacheWriteTokens += call.usage.cacheCreationInputTokens

          const sliceProject = ensureProject(slice, session.project, project.projectPath)
          sliceProject.cost += call.costUSD
          sliceProject.calls += callWeight
          sliceProject.savingsUSD += callSavings

          const sliceModel = ownValue(slice.models!, dayModelKey) ?? {
            calls: 0, cost: 0, savingsUSD: 0,
            inputTokens: 0, outputTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0,
          }
          sliceModel.calls += callWeight
          sliceModel.cost += call.costUSD
          sliceModel.savingsUSD += callSavings
          sliceModel.inputTokens += call.usage.inputTokens
          sliceModel.outputTokens += billableOut
          sliceModel.cacheReadTokens += call.usage.cacheReadInputTokens
          sliceModel.cacheWriteTokens += call.usage.cacheCreationInputTokens
          slice.models![dayModelKey] = sliceModel
        }
      }
    }
  }

  for (const [slice, { keyed, accounts }] of sliceAccounts) {
    if (keyed) slice.accounts = accounts
  }
  for (const [slice, parts] of platformSlices) {
    for (const [key, part] of parts) {
      addSliceInto(slice, part)
      const share = slice.accounts && Object.hasOwn(slice.accounts, key) ? slice.accounts[key] : undefined
      if (!share) continue
      const source = part.accounts?.[key]
      if (source?.platformAliases) share.platformAliases = source.platformAliases
      if (source?.platformCostsOnly) share.platformCostsOnly = true
      if (source?.platformPrices) share.platformPrices = source.platformPrices
      if (!billedPlatformSlices.has(part)) share.estimateOnly = true
      // Single-key days already carry these maps on the provider itself.
      if (parts.size > 1) {
        const { models, categories, projects } = part
        Object.assign(share, { models, categories, projects })
      }
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export function buildPeriodDataFromDays(days: DailyEntry[], label: string): PeriodData {
  let cost = 0, savingsUSD = 0, calls = 0, sessions = 0
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0
  const catTotals: Record<string, { turns: number; cost: number; savingsUSD: number; editTurns: number; oneShotTurns: number }> = {}
  // Per-model token counts, normalized the same way the day entries were
  // written (output already billable — day-aggregator folds reasoning in per
  // call). Merge keys stay the raw ids here; the payload resolves display
  // names later (buildTopModels), so both aggregation paths land in the same
  // rows as cost.
  const modelTotals: Record<string, {
    calls: number
    cost: number
    savingsUSD: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
  }> = Object.create(null)

  for (const d of days) {
    cost += d.cost
    savingsUSD += d.savingsUSD
    calls += d.calls
    sessions += d.sessions
    inputTokens += d.inputTokens
    outputTokens += d.outputTokens
    cacheReadTokens += d.cacheReadTokens
    cacheWriteTokens += d.cacheWriteTokens

    for (const [name, m] of Object.entries(d.models)) {
      const acc = ownValue(modelTotals, name) ?? {
        calls: 0, cost: 0, savingsUSD: 0,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      }
      acc.calls += m.calls
      acc.cost += m.cost
      acc.savingsUSD += (m.savingsUSD ?? 0)
      acc.inputTokens += m.inputTokens
      acc.outputTokens += m.outputTokens
      acc.cacheReadTokens += m.cacheReadTokens
      acc.cacheWriteTokens += m.cacheWriteTokens
      modelTotals[name] = acc
    }
    for (const [cat, c] of Object.entries(d.categories)) {
      const acc = catTotals[cat] ?? { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
      acc.turns += c.turns
      acc.cost += c.cost
      acc.savingsUSD += (c.savingsUSD ?? 0)
      acc.editTurns += c.editTurns
      acc.oneShotTurns += c.oneShotTurns
      catTotals[cat] = acc
    }
  }

  return {
    label,
    cost,
    savingsUSD,
    calls,
    sessions,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    categories: Object.entries(catTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([cat, d]) => ({ name: CATEGORY_LABELS[cat as TaskCategory] ?? cat, rawCategory: cat, ...d })),
    models: Object.entries(modelTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([name, d]) => ({ name, ...d })),
  }
}
