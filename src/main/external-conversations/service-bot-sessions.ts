import type { ServiceBotBackend, ServiceBotGrant } from './service-bot-protocol'
import type { serviceBotLedger, ServiceBotRow } from './service-bot-ledger'

export function serviceBotSessions(
  ledger: ReturnType<typeof serviceBotLedger>,
  backend: ServiceBotBackend,
  now: () => number
) {
  const keptSessions = async (): Promise<readonly string[] | null> => {
    try {
      return backend.keptSessions ? await backend.keptSessions() : null
    } catch {
      // Unknown: never let a failed probe turn into "no kept writers".
      return null
    }
  }
  // Liveness, not "kept across a runtime replacement": a timed-out turn whose native conversation
  // is still readable keeps its mapping so the next request steers into it instead of cold-starting.
  // Unknown (no probe / probe failed) also keeps the mapping: only proved death retires it.
  const sessionLive = async (sessionId: string): Promise<boolean | undefined> => {
    if (!backend.sessionAcceptsTurn) {
      return undefined
    }
    try {
      return await backend.sessionAcceptsTurn(sessionId)
    } catch {
      return undefined
    }
  }
  const listSessions = (grant: ServiceBotGrant) =>
    ledger.execute<{ sessionId: string; createdAt: number }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
  const forgetSession = (grant: ServiceBotGrant, sessionId: string) =>
    ledger.execute<boolean>({
      kind: 'forgetSession',
      principal: grant.principal,
      botId: grant.botId,
      sessionId
    })
  const deleteNative = async (sessionId: string): Promise<'deleted' | 'not-found' | 'refused'> => {
    if (!backend.deleteSession) {
      return 'refused'
    }
    try {
      return await backend.deleteSession(sessionId)
    } catch {
      return 'refused'
    }
  }
  /** A newly mapped session must not push this bot past its five kept sessions. */
  const ensureCapacityAfterCreate = async (
    grant: ServiceBotGrant,
    newSessionId: string
  ): Promise<boolean> => {
    const sessions = await listSessions(grant)
    let remaining = Math.max(0, sessions.length - 5)
    if (remaining === 0) {
      return true
    }
    const ordered = [
      ...sessions.filter((session) => session.sessionId !== newSessionId),
      ...sessions.filter((session) => session.sessionId === newSessionId)
    ]
    for (const session of ordered) {
      if (remaining === 0) {
        break
      }
      if (session.sessionId === newSessionId) {
        break
      }
      const outcome = await deleteNative(session.sessionId)
      if (outcome !== 'deleted' && outcome !== 'not-found') {
        // The new mapping was only just created; drop it so no sixth session is kept.
        await forgetSession(grant, newSessionId)
        return false
      }
      await forgetSession(grant, session.sessionId)
      remaining -= 1
    }
    if (remaining > 0) {
      await forgetSession(grant, newSessionId)
      return false
    }
    return true
  }
  const read = async (key: string) =>
    ledger.execute<ServiceBotRow | undefined>({
      kind: 'request',
      key,
      timestamp: now(),
      keptSessions: await keptSessions()
    })
  const settle = async (
    key: string,
    status: Exclude<ServiceBotRow['status'], 'pending'>,
    unlock: boolean,
    text: string | null = null,
    live?: boolean
  ) =>
    ledger.execute<ServiceBotRow>({
      kind: 'settle',
      key,
      status,
      unlock,
      text,
      live,
      timestamp: now(),
      keptSessions: await keptSessions()
    })

  return {
    read,
    settle,
    keptSessions,
    sessionLive,
    listSessions,
    forgetSession,
    deleteNative,
    ensureCapacityAfterCreate
  }
}
