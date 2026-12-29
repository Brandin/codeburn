import type { MenubarPayload } from '../menubar-json.js'
import { validPlatformBill } from './billing.js'

function validSenderDay(day: string | undefined): boolean {
  if (typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day)) return false
  const date = new Date(day)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day)
}

// Strip identifying detail before usage leaves the device. We never share
// project names, branch names, file paths, or per-session detail (the strongest
// signal of "what you are working on"). We DO share aggregate numbers plus
// model, tool, task, subagent, skill, and MCP-server usage, since the dashboard
// surfaces those per device. If a user names a subagent/skill after a client, that name
// would travel; revisit if that becomes a concern.
export function sanitizeForSharing(payload: MenubarPayload): MenubarPayload {
  // Older peers may predate the history field even though current producers
  // always include it, so keep the boundary tolerant while sanitizing.
  const { timeline, platformCosts, ...history } = payload.history ?? {}
  // Live sessions name the project and branch in flight, the most identifying
  // block of all. The Claude folder selector holds each folder's name and full
  // path. Overview splits and nested device payloads can contain both.
  const { liveSessions: _liveSessions, claudeConfigs: _claudeConfigs, overview: _overview,
    combined: _combined, combinedDevices: _devices, ...rest } = payload
  // Per-branch rows are keyed by the raw git branch, which encodes ticket ids,
  // customer names and feature codenames as readily as a project name does, so
  // they leave with the project and session rows rather than travelling verbatim.
  // PR rows carry the repository owner and name in both the full URL and the
  // `owner/repo#123` label, so they travel with them. Claude account rows stay
  // on this machine.
  const { byBranch: _byBranch, pullRequests: _pullRequests, identities: _identities, ...current } = payload.current
  // Account rows are labelled after the login's home folder, which can name a
  // client as plainly as a project does (~/.codex_acme is "Acme"). OpenAI
  // Platform issues carry the same key labels.
  const providerDetails = current.providerDetails?.map(({ accounts: _accounts, issues: _issues, ...detail }) => detail)
  return {
    ...rest,
    current: {
      ...current,
      ...(providerDetails ? { providerDetails } : {}),
      topProjects: [],
      topSessions: [],
    },
    history: {
      ...history,
      ...(Array.isArray(platformCosts) ? { platformCosts: platformCosts.filter(validPlatformBill) } : {}),
      ...(timeline ? {
        timeline: {
          ...timeline,
          sessionSeries: [],
          points: timeline.points.map(point => {
            const clean = { ...point, sessions: [] }
            if (!validSenderDay(clean.senderDay)) delete clean.senderDay
            return clean
          }),
        },
      } : {}),
    },
  }
}
