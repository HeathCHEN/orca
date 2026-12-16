// The `agent.prompt.before` seam for native chat, ACP and bot session prompts. It runs in the one
// handover path every structured adapter shares, just before the provider call; a rewrite applies to
// the user's own text blocks while Orca's prepended context and attachments stay untouched.
import type { AgentJournalMessageItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  isPromptCommand,
  messageWords
} from '../../../../shared/agent-session/lifecycle/stopping/agent-session-stopped-history'
import { PLUGIN_HOOK_SPECS } from '../../../../shared/plugins/events/plugin-hook-payloads'
import { pluginHookWanted, runPluginHook } from '../../../plugins/hooks/plugin-hook-dispatch'
import type { AgentSessionHandoverContext } from '../host/structured-agent-session-host-types'
import type { AgentSessionPrependedContext } from '../providers/structured-agent-session-dispatch-input'

export type StructuredPromptHookInput = {
  /** The outgoing body the adapter would receive unchanged. */
  body: AgentJournalMessageItem
  /** The person's or agent's own message before Orca's context was prepended. */
  own: AgentJournalMessageItem
  /** Orca's context at the head of `body`, as `prependedContextOf` detected it. */
  prependedContext?: AgentSessionPrependedContext
}

/** Rebuild the message's non-empty prompt words as one text block, keeping images and other blocks. */
function withMessageWords(body: AgentJournalMessageItem, words: string): AgentJournalMessageItem {
  const blocks: AgentJournalMessageItem['blocks'] = []
  let placed = false
  for (const block of body.blocks) {
    if (block.type !== 'text') {
      blocks.push(block)
      continue
    }
    if (!placed) {
      blocks.push({ type: 'text', text: words })
      placed = true
    }
  }
  if (!placed) {
    blocks.unshift({ type: 'text', text: words })
  }
  return { ...body, blocks }
}

function rewritePrompt(
  input: StructuredPromptHookInput,
  prompt: string
): StructuredPromptHookInput {
  const { body, own, prependedContext } = input
  if (prependedContext && 'blocks' in prependedContext) {
    const contextBlocks = body.blocks.slice(0, prependedContext.blocks)
    const rewrittenOwn = withMessageWords(own, prompt)
    return {
      body: { ...body, blocks: [...contextBlocks, ...rewrittenOwn.blocks] },
      own,
      prependedContext
    }
  }
  if (prependedContext && 'textChars' in prependedContext) {
    const [first, ...rest] = body.blocks
    if (first?.type === 'text') {
      const prefix = first.text.slice(0, prependedContext.textChars)
      return {
        body: { ...body, blocks: [{ ...first, text: prefix + prompt }, ...rest] },
        own,
        prependedContext
      }
    }
  }
  if (body === own) {
    return { body: withMessageWords(own, prompt), own, prependedContext }
  }
  return { body: withMessageWords(body, prompt), own, prependedContext }
}

function inputKindOf(body: AgentJournalMessageItem): 'driving' | 'orchestration' {
  return body.from !== undefined || body.origin !== undefined ? 'orchestration' : 'driving'
}

/**
 * Run the `agent.prompt.before` hook for a structured prompt when a plugin lists it.
 * Returns the prompt the adapter should send, or the input unchanged when no plugin rewrites it.
 * A plugin denial throws `PluginHookDeniedError`, which the handover turns into a rejected send.
 */
export async function applyStructuredPromptHook(
  ctx: Pick<AgentSessionHandoverContext, 'sessionId' | 'record' | 'turnContext'>,
  input: StructuredPromptHookInput
): Promise<StructuredPromptHookInput> {
  if (!pluginHookWanted('agent.prompt.before')) {
    return input
  }
  if (input.own.role !== 'user' || isPromptCommand(input.own)) {
    return input
  }
  const prompt = messageWords(input.own)
  if (prompt.length === 0) {
    return input
  }
  const record = ctx.record()
  const workspaceId = record?.location.workspaceId
  const botId =
    workspaceId !== undefined ? (ctx.turnContext?.botOfWorkspace?.(workspaceId) ?? null) : undefined
  const changed = await runPluginHook(
    'agent.prompt.before',
    PLUGIN_HOOK_SPECS['agent.prompt.before'].payload,
    {
      agent: record?.provider ?? null,
      sessionId: ctx.sessionId,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      prompt,
      inputKind: inputKindOf(input.own)
    }
  )
  return changed.prompt === prompt ? input : rewritePrompt(input, changed.prompt)
}
