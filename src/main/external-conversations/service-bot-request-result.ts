import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem,
  AgentJournalSnapshot
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import { readAgentJournalTurnOutcome } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { assistantProse } from '../../shared/agent-session/requests/structured-agent-session-assistant-prose'
import { isQuietBotResult } from '../../shared/bot-quiet-result'
import { structuredAgentSessionSendTurn } from '../../shared/structured-agent-session-send-turn'
import type { ServiceBotExecution, ServiceBotResult } from './service-bot-requests'

/** Uses the native host's operation window, which retains the anchored turn and its competing sends. */
export async function readServiceBotResult(
  execution: ServiceBotExecution,
  journal: AgentJournalSnapshot,
  asking: (turnItemId: string) => Promise<'permission' | 'question' | null>
): Promise<ServiceBotResult> {
  if (journal.sessionId !== execution.sessionId) {
    return { status: 'result_unavailable' }
  }
  const placing = structuredAgentSessionSendTurn(journal, execution)
  // The submission that carried this send: its own id, or the host's handoff row for its queued
  // card. A steer hands the request over under a fresh submission id that names the request's id
  // as `queuedMessageId`, so looking only for the exact id misses the turn that answered it.
  const submission =
    journal.submissions.find((entry) => entry.clientMessageId === execution.clientMessageId) ??
    journal.submissions.findLast((entry) => entry.queuedMessageId === execution.clientMessageId)
  if (placing.kind === 'pending' || placing.kind === 'unsent') {
    // A queued card, and a handoff whose row is not visible yet, both leave the send unplaced:
    // wait rather than settle a request whose own turn may still land.
    return { status: 'pending' }
  }
  if (placing.kind === 'refused') {
    return { status: 'refused' }
  }
  if (submission?.payloadFingerprint !== execution.fingerprint) {
    return { status: 'result_unavailable' }
  }
  if (placing.kind === 'shared' && placing.turn) {
    // A turn cut short only to take a newer send answers that newer send: the older request is
    // superseded however the journal places it, before the shared end below can call it
    // unavailable.
    return placing.turn.turn.steered === true &&
      readAgentJournalTurnOutcome(placing.turn.turn) === 'cancellation'
      ? { status: 'superseded' }
      : placing.turn.turn.state === 'running'
        ? { status: 'pending' }
        : { status: 'result_unavailable', settled: true }
  }
  if (placing.kind !== 'turn') {
    return { status: 'result_unavailable' }
  }
  const outcome = readAgentJournalTurnOutcome(placing.turn)
  if (outcome && outcome !== 'success') {
    // The turn was cut short only to take a newer request: superseded is terminal, and its
    // answer (if any) belongs to that newer turn, never to this request.
    return placing.turn.steered === true && outcome === 'cancellation'
      ? { status: 'superseded' }
      : { status: 'failed' }
  }
  if (await asking(placing.itemId)) {
    return { status: 'approval_pending' }
  }
  if (placing.turn.state === 'running') {
    return { status: 'pending' }
  }
  if (placing.turn.state !== 'completed' || outcome !== 'success') {
    return { status: 'result_unavailable' }
  }
  // The reply is the turn's last root assistant message, proven complete. Tool calls and diffs
  // may precede it (a model reading an attached image), but a turn that ends in a tool action
  // has no final prose to return, and earlier assistant text is never forwarded.
  const turnItems = journal.items.filter(
    (item) => item.turnScope?.kind === 'turn' && item.turnScope.turnItemId === placing.itemId
  )
  let finalItem: AgentJournalRenderItem | undefined
  let finalBody: AgentJournalMessageItem | undefined
  let lastToolIndex = -1
  for (const [index, item] of turnItems.entries()) {
    const { body } = item
    if (body.kind === 'tool-call' || body.kind === 'diff') {
      lastToolIndex = index
      continue
    }
    if (body.kind !== 'message' || body.role !== 'assistant' || !isRootAgentJournalItem(item)) {
      continue
    }
    finalItem = item
    finalBody = body
  }
  if (!finalItem || !finalBody) {
    return { status: 'result_unavailable', settled: true }
  }
  if (lastToolIndex > turnItems.indexOf(finalItem)) {
    return { status: 'result_unavailable', settled: true }
  }
  if (
    finalItem.shortened ||
    // A legacy/provider row may carry the message's end on the turn instead of the message;
    // the completed turn above is the authoritative proof it finished.
    finalBody.blocks.some((block) => block.type !== 'text')
  ) {
    return { status: 'result_unavailable', settled: true }
  }
  const text = assistantProse(finalBody.blocks)
  return !text.trim() || isQuietBotResult(text) || text.includes('[Orca: output truncated')
    ? { status: 'result_unavailable', settled: true }
    : { status: 'done', text }
}
