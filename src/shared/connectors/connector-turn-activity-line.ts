import { redactBotText, withoutUnsafeText } from '../bots/sharing/bot-text-scan'
import { isCommandToolName } from '../native-chat/tools/native-chat-tool-activity'
import { nativeChatCommandDescription } from '../native-chat/tools/native-chat-tool-input-text'
import { describeToolInput, toolInputCommand } from '../native-chat/tools/native-chat-tool-summary'
import {
  CONNECTOR_TURN_ACTIVITY_LIMITS,
  type ConnectorOwnActivity
} from './connector-turn-activity-contract'
import { sliceAtCodeUnitLimit } from '../text/surrogate-safe-text-slice'
import { redactLocalPaths } from './slack-local-paths'

// What a tool is doing, in words a thread's readers follow without knowing the tool. Keys are tool
// names lowercased with separators dropped (read_file, ReadFile and Read.File are one).
const TOOL_VERBS = new Map<string, ConnectorOwnActivity['line']>([
  ['read', 'Reading'],
  ['readfile', 'Reading'],
  ['view', 'Reading'],
  ['viewfile', 'Reading'],
  ['viewimage', 'Looking at'],
  ['edit', 'Editing'],
  ['editfile', 'Editing'],
  ['multiedit', 'Editing'],
  ['write', 'Writing'],
  ['writefile', 'Writing'],
  ['writetofile', 'Writing'],
  ['applypatch', 'Editing'],
  ['strreplace', 'Editing'],
  ['searchreplace', 'Editing'],
  ['replacefilecontent', 'Editing'],
  ['multireplacefilecontent', 'Editing'],
  ['notebookedit', 'Editing'],
  ['ls', 'Listing'],
  ['list', 'Listing'],
  ['listdir', 'Listing'],
  ['listdirectory', 'Listing'],
  ['webfetch', 'Reading'],
  ['readurlcontent', 'Reading']
])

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

// Steps whose input is somebody's words (a search, a helper's task): said without it. Same keys.
const FIXED_LINES = new Map([
  ...[
    'grep',
    'glob',
    'search',
    'grepsearch',
    'findbyname',
    'searchfiles',
    'searchfilecontent',
    'websearch',
    'searchweb',
    'googlewebsearch'
  ].map((key) => [key, 'Searching'] as const),
  ...[
    'task',
    'agent',
    'subagent',
    'spawnagent',
    'spawnsubagent',
    'invokesubagent',
    'delegatetask',
    'sendinput',
    'followuptask'
  ].map((key) => [key, 'Asking a helper'] as const)
])

const PLAN_TOOLS = new Set(['todowrite', 'updateplan', 'updatesteps'])

// Anything else is a title, which some agents fill with the command itself.
const PLAIN_TOOL_NAME = /^[\w.:-]+$/

// JSON preview of an input with no known target; it can hold file contents. Not a `[id].tsx` path.
const SERIALIZED_INPUT = /^(?:\{["}]|\[["{\]])/

const toolKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

/** One line within the activity text limit. */
export function clipActivityText(text: string): string {
  const max = CONNECTOR_TURN_ACTIVITY_LIMITS.maxActivityTextChars
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${sliceAtCodeUnitLimit(line, max - 1).trimEnd()}…`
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

/** One read of the tool name and input the parts are made from. */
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

/** The agent's words for a command. A mention loses only what makes it notify; an email address keeps its @. */
function commandWords(description: string): string {
  return shareableText(withoutUnsafeText(description))
    .replace(/<([@!#][^<>]*)>/g, '$1')
    .replace(/(?<!\w)@(?=\w)/g, '')
}

/** A shell command a call runs, with what the agent said it is for. */
export type ConnectorTurnCommand = { description?: string }

function ownLine(line: ConnectorOwnActivity['line'], detail?: string) {
  const text = clipActivityText(detail ? `${line} ${detail}` : line)
  return { text, own: { line, ...(detail ? { detail: clipActivityText(detail) } : {}) } }
}

/** Set when the call's name or input preview would show the shell command it runs. */
export function connectorTurnCommand(
  name: string,
  input: unknown
): ConnectorTurnCommand | undefined {
  const command = toolInputCommand(input)
  const key = toolKey(name)
  const showsCommand =
    isCommandToolName(name) ||
    (TOOL_VERBS.has(key) && describeToolInput(input) === command) ||
    (!key.startsWith('mcp') && (name === command || !PLAIN_TOOL_NAME.test(name)))
  if (!command || !showsCommand) {
    return undefined
  }
  const description = nativeChatCommandDescription(input)
  return description ? { description } : {}
}

/**
 * The line a thread shows for the tool a turn is inside ("Reading slack-edge.ts"), from the status
 * row's tool name and input preview. A command is never shown, only what the agent said it is for.
 * Local paths become file names, and inputs that look like secrets are left out.
 */
export function connectorTurnActivityLine(
  toolName: string | undefined,
  toolInput: string | undefined,
  command?: ConnectorTurnCommand
): { text: string; own?: ConnectorOwnActivity } | undefined {
  const name = toolName?.trim()
  if (!name) {
    return undefined
  }
  const key = toolKey(name)
  const fixed = FIXED_LINES.get(key)
  if (fixed) {
    return ownLine(fixed)
  }
  if (command || isCommandToolName(name)) {
    const text = clipActivityText(commandWords(command?.description ?? ''))
    return text ? { text } : ownLine('Running a command')
  }
  const input = (toolInput ?? '').trim().split(/\r?\n/, 1)[0]!.trim()
  const detail = shareableText(input)
  if (PLAN_TOOLS.has(key)) {
    return ownLine('Updating the plan')
  }
  if (key.startsWith('mcp')) {
    // mcp__server__tool: the server is what a reader knows.
    const [, rawServer, rawTool] = /^mcp__/i.test(name) ? name.split('__') : []
    const server = rawServer ? shareableText(rawServer) : ''
    const tool = rawTool ? shareableText(rawTool.replaceAll('_', ' ')) : ''
    return server
      ? ownLine('Using', tool ? `${server} (${tool})` : server)
      : ownLine('Using a tool')
  }
  const verb = TOOL_VERBS.get(key)
  if (verb && detail && !SERIALIZED_INPUT.test(input)) {
    return ownLine(verb, detail)
  }
  const safeName = PLAIN_TOOL_NAME.test(name) ? shareableText(name) : ''
  return safeName ? ownLine('Using', safeName) : ownLine('Using a tool')
}
