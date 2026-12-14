import { redactBotText } from '../bots/bot-text-scan'
import { isCommandToolName } from '../native-chat/tools/native-chat-tool-activity'
import { CONNECTOR_TURN_ACTIVITY_LIMITS } from './connector-turn-activity-contract'
import { sliceAtCodeUnitLimit } from '../text/surrogate-safe-text-slice'
import { redactLocalPaths } from './slack-local-paths'

// What a tool is doing, in words a thread's readers follow without knowing the tool. Keys are tool
// names lowercased with separators dropped (read_file, ReadFile and Read.File are one).
const TOOL_VERBS: Record<string, string> = {
  read: 'Reading',
  readfile: 'Reading',
  view: 'Reading',
  viewimage: 'Looking at',
  edit: 'Editing',
  multiedit: 'Editing',
  write: 'Writing',
  writefile: 'Writing',
  applypatch: 'Editing',
  strreplace: 'Editing',
  notebookedit: 'Editing',
  grep: 'Searching for',
  glob: 'Looking for',
  search: 'Searching for',
  ls: 'Listing',
  list: 'Listing',
  webfetch: 'Reading',
  websearch: 'Searching the web for',
  task: 'Handing off:',
  agent: 'Handing off:'
}

/** The verbs a reader-facing activity line is made of; a client maps these to its own words. */
export const CONNECTOR_ACTIVITY_KINDS = [
  'command',
  'read',
  'edit',
  'write',
  'search',
  'web',
  'handoff',
  'plan',
  'tool'
] as const
export type ConnectorActivityKind = (typeof CONNECTOR_ACTIVITY_KINDS)[number]

export type ConnectorTurnActivityParts = {
  kind: ConnectorActivityKind
  /** The shareable first input line; absent when it is empty or looks like a secret. */
  detail?: string
}

const KIND_OF_TOOL: Record<string, ConnectorActivityKind> = {
  read: 'read',
  readfile: 'read',
  view: 'read',
  viewimage: 'read',
  edit: 'edit',
  multiedit: 'edit',
  applypatch: 'edit',
  strreplace: 'edit',
  notebookedit: 'edit',
  write: 'write',
  writefile: 'write',
  grep: 'search',
  glob: 'search',
  search: 'search',
  ls: 'read',
  list: 'read',
  webfetch: 'web',
  websearch: 'web',
  task: 'handoff',
  agent: 'handoff'
}

const PLAN_TOOLS = new Set(['todowrite', 'updateplan', 'updatesteps'])

const toolKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

const MAX_COMMAND_ACTIVITY_CHARS = 80

function clipLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${sliceAtCodeUnitLimit(line, max - 1).trimEnd()}…`
}

/** One line within the activity text limit. */
export function clipActivityText(text: string): string {
  return clipLine(text, CONNECTOR_TURN_ACTIVITY_LIMITS.maxActivityTextChars)
}

/** Text a thread's readers may see: URL queries dropped, local paths reduced to file names,
 *  nothing when it looks like it holds a secret. */
function shareableText(text: string): string {
  const { text: shown, leftOut } = redactBotText(text)
  return leftOut === 0 ? redactLocalPaths(shown) : ''
}

export const ACTIVITY_STEP_LEFT_OUT = 'Step left out: it looked like it held a secret'

/** A plan step's title as a thread shows it; the agent writes steps freely, so they are filtered as tool input is. */
export function connectorTurnActivityStepTitle(content: string): string {
  return clipActivityText(shareableText(content)) || ACTIVITY_STEP_LEFT_OUT
}

type ActivityProbe = {
  name: string
  key: string
  /** The first input line a reader may see; '' when empty or secret. */
  detail: string
  command: boolean
  plan: boolean
  mcp: { server?: string; tool?: string } | null
}

/** One read of the tool name and input both the line and the parts are made from. */
function probeActivity(
  toolName: string | undefined,
  toolInput: string | undefined
): ActivityProbe | null {
  const name = toolName?.trim()
  if (!name) {
    return null
  }
  const input = (toolInput ?? '').trim().split(/\r?\n/, 1)[0]!.trim()
  const key = toolKey(name)
  const mcp = key.startsWith('mcp')
    ? (() => {
        const [, server, tool] = name.split('__')
        return { server, tool }
      })()
    : null
  return {
    name,
    key,
    detail: shareableText(input),
    command: isCommandToolName(name),
    plan: PLAN_TOOLS.has(key),
    mcp
  }
}

/**
 * What a bot's turn is doing now, as the `progress.activity` field of a service-bot result: the
 * tool class a client names in its own words and the shareable detail it appends.
 */
export function connectorTurnActivityParts(
  toolName: string | undefined,
  toolInput: string | undefined
): ConnectorTurnActivityParts | undefined {
  const probe = probeActivity(toolName, toolInput)
  if (!probe) {
    return undefined
  }
  const detail = probe.detail ? clipActivityText(probe.detail) : undefined
  if (probe.command) {
    return { kind: 'command', ...(detail ? { detail } : {}) }
  }
  if (probe.plan) {
    return { kind: 'plan' }
  }
  if (probe.mcp) {
    // mcp__server__tool: the server is what a reader knows.
    const server = probe.mcp.server ? shareableText(probe.mcp.server) : ''
    return { kind: 'tool', ...(server ? { detail: clipActivityText(server) } : {}) }
  }
  return {
    kind: KIND_OF_TOOL[probe.key] ?? 'tool',
    ...(detail ? { detail } : {})
  }
}

/**
 * The line a thread shows for the tool a turn is inside ("Running pnpm test", "Reading
 * slack-edge.ts"), from the status row's tool name and input preview. Local paths become file
 * names, commands stay one short line, and inputs that look like secrets are left out.
 */
export function connectorTurnActivityLine(
  toolName: string | undefined,
  toolInput: string | undefined
): string | undefined {
  const probe = probeActivity(toolName, toolInput)
  if (!probe) {
    return undefined
  }
  const { detail } = probe
  if (probe.command) {
    return clipLine(detail ? `Running ${detail}` : 'Running a command', MAX_COMMAND_ACTIVITY_CHARS)
  }
  let line: string
  if (probe.plan) {
    line = 'Updating the plan'
  } else if (probe.mcp) {
    const server = probe.mcp.server ? shareableText(probe.mcp.server) : ''
    const tool = probe.mcp.tool ? shareableText(probe.mcp.tool.replaceAll('_', ' ')) : ''
    line = server ? `Using ${server}${tool ? ` (${tool})` : ''}` : 'Using a tool'
  } else {
    const verb = TOOL_VERBS[probe.key]
    if (verb && detail) {
      line = `${verb} ${detail}`
    } else {
      const safeName = shareableText(probe.name)
      line = safeName ? `Using ${safeName}` : 'Using a tool'
    }
  }
  return clipActivityText(line)
}
