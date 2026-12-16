import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem,
  AgentJournalSnapshot,
  AgentJournalSubmission,
  AgentJournalTurnLifecycle
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import { isQueuedAgentJournalSubmission } from '../../shared/agent-session/requests/agent-session-queued-submission'
import { readAgentJournalTurnOutcome } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { assistantProse } from '../../shared/agent-session/requests/structured-agent-session-assistant-prose'
import { latestStructuredAgentSessionRequest } from '../../shared/agent-session/requests/structured-agent-session-latest-request'
import { projectStructuredAgentSessionStatusSummary } from '../../shared/agent-session/view/structured-agent-session-projection'
import { isQuietBotResult, stripQuietBotMarker } from '../../shared/bot-quiet-result'
import { connectorTurnActivityParts } from '../../shared/connectors/connector-turn-activity-line'
import { sliceAtCodeUnitLimit } from '../../shared/text/surrogate-safe-text-slice'
import { structuredAgentSessionSendTurn } from '../../shared/structured-agent-session-send-turn'
import type {
  ServiceBotExecution,
  ServiceBotProgress,
  ServiceBotResult
} from './service-bot-requests'

/** A preview is one line, under Telegram's own single-message comfort zone. */
const PROGRESS_PREVIEW_MAX_CHARS = 200

/** One line, bounded, with the bot's silence marker dropped: it says nothing a person should read. */
function progressPreview(message: string | undefined): string | undefined {
  const text = message?.trim()
  if (!text || isQuietBotResult(text)) {
    return undefined
  }
  const shown = stripQuietBotMarker(text).replace(/\s+/g, ' ').trim()
  if (!shown) {
    return undefined
  }
  return shown.length <= PROGRESS_PREVIEW_MAX_CHARS
    ? shown
    : `${sliceAtCodeUnitLimit(shown, PROGRESS_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
}

/**
 * The running turn's progress, read from the same status projection the sidebar publishes: no extra
 * journal read, no ledger write. Null whenever the send's own turn is not the one proving the
 * status, so a steer can never hand an older request the newer turn's words.
 */
export function readServiceBotProgress(
  execution: ServiceBotExecution,
  journal: AgentJournalSnapshot,
  options?: { now?: () => number }
): ServiceBotProgress | null {
  const now = options?.now ?? Date.now
  const updatedAt = now()
  const placing = structuredAgentSessionSendTurn(journal, execution)
  if (placing.kind === 'pending' || placing.kind === 'unsent') {
    // Accepted but its turn has not opened yet: the wait itself is the progress.
    const submission =
      journal.submissions.find((entry) => entry.clientMessageId === execution.clientMessageId) ??
      journal.submissions.findLast((entry) => entry.queuedMessageId === execution.clientMessageId)
    return {
      phase: 'queued',
      ...(submission ? { startedAt: submission.submittedAt } : {}),
      updatedAt
    }
  }
  const turn =
    placing.kind === 'turn'
      ? placing.turn
      : placing.kind === 'shared' && placing.turn
        ? placing.turn.turn
        : null
  if (!turn || turn.state !== 'running') {
    return null
  }
  const latest = latestStructuredAgentSessionRequest(journal.items, journal.submissions)
  if (latest?.id !== turn.turnId) {
    return null
  }
  const summary = projectStructuredAgentSessionStatusSummary(journal.items, journal.submissions)
  if (summary.status === null || summary.status === 'idle') {
    return null
  }
  const activity = connectorTurnActivityParts(summary.toolName, summary.toolInput)
  const preview = progressPreview(summary.lastAssistantMessage)
  return {
    phase: summary.status === 'attention' ? 'attention' : 'working',
    ...(activity ? { activity } : {}),
    ...(preview ? { preview } : {}),
    ...(summary.statusStartedAt !== undefined ? { startedAt: summary.statusStartedAt } : {}),
    updatedAt
  }
}

function pendingProgress(
  execution: ServiceBotExecution,
  journal: AgentJournalSnapshot
): { progress?: ServiceBotProgress } {
  try {
    const progress = readServiceBotProgress(execution, journal)
    return progress ? { progress } : {}
  } catch {
    // Progress is optional evidence: a reader that cannot build it still answers pending.
    return {}
  }
}

/** One request per queued card: the handoff row and its draft are the same send. */
function sendOperationId(submission: AgentJournalSubmission): string {
  return submission.queuedMessageId ?? submission.clientMessageId
}

function claimsTurn(
  journal: Pick<AgentJournalSnapshot, 'items' | 'submissions'>,
  submission: AgentJournalSubmission,
  turnItemId: string,
  turn: AgentJournalTurnLifecycle
): boolean {
  if (submission.dispatchState !== 'accepted' || isQueuedAgentJournalSubmission(submission)) {
    return false
  }
  if (submission.answeredInTurn?.turnItemId === turnItemId) {
    return true
  }
  if (turn.userItemId === agentJournalSubmissionKey(submission.clientMessageId)) {
    return true
  }
  return (
    submission.providerItemId !== null &&
    submission.providerItemId === turn.userItemId &&
    journal.submissions.find((entry) => entry.providerItemId === submission.providerItemId)
      ?.clientMessageId === submission.clientMessageId
  )
}

function isLaterSend(
  journal: Pick<AgentJournalSnapshot, 'items'>,
  later: AgentJournalSubmission,
  laterIndex: number,
  earlier: AgentJournalSubmission,
  earlierIndex: number
): boolean {
  if (later.submittedAt !== earlier.submittedAt) {
    return later.submittedAt > earlier.submittedAt
  }
  if (
    later.submittedSequence !== undefined &&
    earlier.submittedSequence !== undefined &&
    later.submittedSequence !== earlier.submittedSequence
  ) {
    return later.submittedSequence > earlier.submittedSequence
  }
  const position = (submission: AgentJournalSubmission) =>
    journal.items.findIndex(
      (item) => item.itemId === agentJournalSubmissionKey(submission.clientMessageId)
    )
  const laterItem = position(later)
  const earlierItem = position(earlier)
  if (laterItem >= 0 && earlierItem >= 0 && laterItem !== earlierItem) {
    return laterItem > earlierItem
  }
  return laterIndex > earlierIndex
}

/** A turn shared by more than one send answers only the newest one; earlier sends were absorbed. */
function supersededByLaterSend(
  journal: Pick<AgentJournalSnapshot, 'items' | 'submissions'>,
  submission: AgentJournalSubmission,
  turn: { itemId: string; turn: AgentJournalTurnLifecycle }
): boolean {
  const operation = sendOperationId(submission)
  const ownIndex = journal.submissions.indexOf(submission)
  return journal.submissions.some((other, index) => {
    if (other === submission || sendOperationId(other) === operation) {
      return false
    }
    return (
      claimsTurn(journal, other, turn.itemId, turn.turn) &&
      isLaterSend(journal, other, index, submission, ownIndex)
    )
  })
}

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
    return { status: 'pending', ...pendingProgress(execution, journal) }
  }
  if (placing.kind === 'refused') {
    return { status: 'refused' }
  }
  if (submission?.payloadFingerprint !== execution.fingerprint) {
    return { status: 'result_unavailable' }
  }
  // A known shared turn answers this send exactly as its own turn does: a provider that joins a
  // delivered send as a steer (Claude) places even a completed sole send as shared, and its final
  // text is still this request's reply. A shared placement with no turn row proves no end.
  const turn =
    placing.kind === 'shared'
      ? placing.turn
      : placing.kind === 'turn'
        ? { itemId: placing.itemId, turn: placing.turn }
        : undefined
  if (!turn) {
    return { status: 'result_unavailable' }
  }
  const outcome = readAgentJournalTurnOutcome(turn.turn)
  if (outcome && outcome !== 'success') {
    // The turn was cut short only to take a newer request: superseded is terminal, and its
    // answer (if any) belongs to that newer turn, never to this request.
    return turn.turn.steered === true && outcome === 'cancellation'
      ? { status: 'superseded' }
      : { status: 'failed' }
  }
  if (placing.kind === 'shared' && submission && supersededByLaterSend(journal, submission, turn)) {
    return { status: 'superseded' }
  }
  if (await asking(turn.itemId)) {
    const progress = pendingProgress(execution, journal).progress
    // A prompt is proof the turn is stuck on the person, whatever the summary says.
    return {
      status: 'approval_pending',
      progress: progress
        ? { ...progress, phase: 'attention' }
        : { phase: 'attention', updatedAt: Date.now() }
    }
  }
  if (turn.turn.state === 'running') {
    return { status: 'pending', ...pendingProgress(execution, journal) }
  }
  if (turn.turn.state !== 'completed' || outcome !== 'success') {
    return placing.kind === 'shared'
      ? { status: 'result_unavailable', settled: true }
      : { status: 'result_unavailable' }
  }
  // The reply is the turn's last root assistant message, proven complete. Tool calls and diffs
  // may precede it (a model reading an attached image), but a turn that ends in a tool action
  // has no final prose to return, and earlier assistant text is never forwarded.
  const turnItems = journal.items.filter(
    (item) => item.turnScope?.kind === 'turn' && item.turnScope.turnItemId === turn.itemId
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
