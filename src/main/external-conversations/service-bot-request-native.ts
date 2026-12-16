import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { agentSessionSendBodyFingerprint } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { detectImageFileSignature } from '../../shared/file-content/image-file-signature'
import { startExternalBotConversation } from '../bots/chats/bot-conversations'
import { runtimeBotChats } from '../bots/chats/bot-chat-session'
import { botMessageBody, type BotRunFields } from '../bots/runs/bot-run-message-body'
import { botOfSession } from '../bots/chats/bot-session-tabs'
import { requireStructuredHostUnlessShuttingDown } from '../bots/hosts/bot-structured-host'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { observeStructuredSend } from '../native-chat/agent-session-wire/delivery/structured-agent-session-send-observation'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readServiceBotResult } from './service-bot-request-result'
import type { ServiceBotBackend } from './service-bot-requests'

/** The host operator pins both the bot and its dedicated data workspace. */
export type ServiceBotHome = { botId: string; folderWorkspaceId: string }
// The channel is metadata only; the native conversation must start with the user's own text.
const serviceTextFor = (_channel: string) => (text: string) => text
const origin = { externalService: true } as const

type ServiceBotMedia = { path: string }

/** The chat's attachments live under its own private service-bot directory, beside the ledger. */
export function serviceBotMediaDirectory(stateDirectory: string): string {
  return join(stateDirectory, 'media')
}

function decodeImage(base64: string): { bytes: Buffer; extension: string } | null {
  const bytes = Buffer.from(base64, 'base64')
  const signature = detectImageFileSignature(bytes)
  return signature ? { bytes, extension: signature.extension } : null
}

/** Content-addressed, so one body fingerprint names the same bytes across a retry. */
function mediaRef(base64: string, mediaDir: string): ServiceBotMedia {
  const decoded = decodeImage(base64)
  if (!decoded) {
    throw new Error('Service bot image is not an image the chat can show')
  }
  const name = `${createHash('sha256').update(decoded.bytes).digest('hex')}.${decoded.extension}`
  return { path: join(mediaDir, name) }
}

async function writeMedia(
  images: readonly string[],
  mediaDir: string
): Promise<ServiceBotMedia[] | null> {
  const refs: ServiceBotMedia[] = []
  const writes: { path: string; bytes: Buffer }[] = []
  for (const image of images) {
    const decoded = decodeImage(image)
    if (!decoded) {
      return null
    }
    const ref = mediaRef(image, mediaDir)
    refs.push(ref)
    writes.push({ path: ref.path, bytes: decoded.bytes })
  }
  if (refs.length === 0) {
    return refs
  }
  await mkdir(mediaDir, { recursive: true, mode: 0o700 })
  for (const write of writes) {
    // Same content means the same name: replacing it with identical bytes is safe.
    await writeFile(write.path, write.bytes, { mode: 0o600 })
  }
  return refs
}

export function nativeServiceBotBackend(
  runtime: OrcaRuntimeService,
  home: () => ServiceBotHome | null,
  assertScope: () => Promise<void>,
  mediaDir: string,
  channel = 'Telegram',
  /** A request takes the place of a running turn; a listener opts out with `steer: false`. */
  steer = true
): ServiceBotBackend {
  const serviceText = serviceTextFor(channel)
  const approved = (botId: string) => {
    const route = home()
    if (!route || route.botId !== botId || !runtime.parts.bots.records.enabled()) {
      return undefined
    }
    return runtime.parts.bots.records
      .list()
      .find(
        (bot) =>
          bot.id === botId && bot.folderWorkspaceId === route.folderWorkspaceId && !bot.paused
      )
  }
  return {
    keptSessions: async () => {
      try {
        const host = await requireStructuredHostUnlessShuttingDown(runtime)
        return host.deps.store
          .listRecords()
          .map((record) => record.sessionId)
          .filter((sessionId) => host.deps.store.replacedRuntime?.(sessionId)?.kept === true)
      } catch {
        // Unknown, not empty: a host that is not ready yet must not make the ledger retire a
        // mapping a kept writer may still own.
        return null
      }
    },
    deleteSession: async (sessionId) => {
      const result = await deleteOrcaChat(runtime, sessionId)
      if (result.outcome === 'deleted') {
        return 'deleted'
      }
      if (result.outcome === 'refused' && result.reason === 'not-found') {
        return 'not-found'
      }
      return 'refused'
    },
    sessionAcceptsTurn: async (sessionId) => {
      let host: Awaited<ReturnType<typeof requireStructuredHostUnlessShuttingDown>>
      try {
        host = await requireStructuredHostUnlessShuttingDown(runtime)
      } catch {
        // An unavailable or shutting-down host is not evidence that the conversation is dead.
        return true
      }
      // A writer kept alive across the replaced runtime is the same agent still running its turn:
      // nothing ended, so prior death evidence must not fence it.
      const replaced = host.deps.store.replacedRuntime?.(sessionId)
      if (replaced?.kept === true) {
        return true
      }
      const record = host.deps.store.getConversation(sessionId)
      if (!record) {
        return false
      }
      if (record.ownerObservation?.deathEvidence) {
        return false
      }
      // A conversation opened by a runtime this process replaced cannot accept a new turn unless
      // its writer was kept alive; fencing it here avoids a first-request 120s timeout.
      return !replaced
    },
    fingerprint: (sessionId, text, images) =>
      agentSessionSendBodyFingerprint(
        sessionId,
        botMessageBody(serviceText(text), {
          ...origin,
          images: images.map((image) => mediaRef(image, mediaDir))
        })
      ),
    start: async (execution, text, images, authorized) => {
      const bot = approved(execution.botId)
      if (!bot || !authorized()) {
        return 'not_started'
      }
      try {
        await assertScope()
      } catch {
        return 'not_started'
      }
      const media = await writeMedia(images, mediaDir)
      if (!media) {
        return 'not_started'
      }
      const beforeDelivery = () => {
        const current = approved(execution.botId)
        return (
          authorized() &&
          current?.folderWorkspaceId === bot.folderWorkspaceId &&
          current.agent === bot.agent &&
          current.permissionMode === bot.permissionMode
        )
      }
      if (!beforeDelivery()) {
        return 'not_started'
      }
      const run: BotRunFields = {
        ...origin,
        ...(media.length ? { images: media } : {}),
        messageId: execution.clientMessageId,
        beforeDelivery,
        steer
      }
      const host = await requireStructuredHostUnlessShuttingDown(runtime)
      // The first request opens the one native chat; every later turn of this chat lands in it,
      // so two consecutive rounds keep their context and the chat has a tab to open.
      if (host.deps.store.getConversation(execution.sessionId)) {
        await runtimeBotChats(runtime).sendToSession(
          execution.botId,
          execution.sessionId,
          serviceText(text),
          run
        )
      } else {
        try {
          await startExternalBotConversation(runtime, bot, [{ kind: 'unknown' }], {
            sessionId: execution.sessionId,
            message: {
              text: serviceText(text),
              clientMessageId: execution.clientMessageId,
              run
            },
            beforeDelivery,
            refuseDuringShutdown: true,
            background: false
          })
        } catch (error) {
          // A request that raced this chat's first creation must still be delivered: once the
          // winning create commits, steer into that same conversation instead of failing it.
          if (!beforeDelivery() || !host.deps.store.getConversation(execution.sessionId)) {
            throw error
          }
          await runtimeBotChats(runtime).sendToSession(
            execution.botId,
            execution.sessionId,
            serviceText(text),
            run
          )
        }
      }
      return undefined
    },
    result: async (execution, signal) => {
      if (!approved(execution.botId)) {
        return { status: 'pending' }
      }
      const host = await requireStructuredHostUnlessShuttingDown(runtime)
      if (!host.deps.store.getConversation(execution.sessionId)) {
        return { status: 'pending' }
      }
      const owner = botOfSession(runtime.parts.bots.records, execution.sessionId, host)
      if (!owner) {
        return { status: 'pending' }
      }
      if (owner.id !== execution.botId) {
        return { status: 'result_unavailable' }
      }
      const observed = await observeStructuredSend(
        host,
        execution,
        { withoutToolOutput: true },
        { signal }
      )
      const result = await readServiceBotResult(execution, observed.journal, observed.asking)
      return approved(execution.botId) &&
        botOfSession(runtime.parts.bots.records, execution.sessionId, host)?.id === execution.botId
        ? result
        : { status: 'pending' }
    }
  }
}
