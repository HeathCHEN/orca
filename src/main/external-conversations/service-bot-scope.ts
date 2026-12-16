import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import type { Bot } from '../../shared/bot-types'
import type { Project } from '../../shared/project/project-types'
import { botToolsPath } from '../bots/tools/bot-tools-path'

function missing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

export type ServiceBotPolicyStore = {
  getProjects?: () => readonly Project[]
}

export type ServiceBotPolicyOptions = {
  allowFullAccess?: boolean
  store?: ServiceBotPolicyStore
}

function boundProjectRejection(
  projectId: string | undefined,
  store: ServiceBotPolicyStore | undefined
): string | null {
  if (!projectId) {
    return null
  }
  const project = store?.getProjects?.().find((entry) => entry.id === projectId)
  if (!project) {
    return `bound project ${projectId} is not resolvable on this host`
  }
  const config = project.config
  if (!config) {
    return null
  }
  const sensitive = [
    ...(config.mcpServers && Object.keys(config.mcpServers).length > 0 ? ['MCP servers'] : []),
    ...(config.secretDeclarations?.length ? ['secret declarations'] : []),
    ...(config.secretConnectors && Object.keys(config.secretConnectors).length > 0
      ? ['secret connectors']
      : []),
    ...(config.envVars && Object.keys(config.envVars).length > 0 ? ['environment variables'] : [])
  ]
  return sensitive.length > 0
    ? `bound project ${project.id} configures ${sensitive.join(', ')}`
    : null
}

/** Why a Bot may not serve the external service listener, or null when it may. */
export function serviceBotPolicyRejection(
  bot: Bot,
  options?: ServiceBotPolicyOptions
): string | null {
  if (bot.paused) {
    return 'bot is paused'
  }
  if (bot.firstRun) {
    return 'bot is in first-run setup'
  }
  if (bot.permissionMode !== 'ask' && options?.allowFullAccess !== true) {
    return 'bot permission mode requires the listener full-access opt-in'
  }
  if (bot.slack) {
    return 'bot has a Slack connection'
  }
  if (bot.slackApps?.length) {
    return 'bot has Slack workspaces'
  }
  if (bot.linear) {
    return 'bot has a Linear connection'
  }
  if (bot.linearWorkspaces?.length) {
    return 'bot has Linear workspaces'
  }
  if (bot.github) {
    return 'bot has a GitHub connection'
  }
  if (bot.discordServers?.length) {
    return 'bot has Discord servers'
  }
  if (bot.google) {
    return 'bot has Google access'
  }
  if (bot.hostMcpServers) {
    return 'bot can use host MCP servers'
  }
  if (bot.skillProjects?.length) {
    return 'bot has linked skill projects'
  }
  if (bot.projectSecretGrants?.length) {
    return 'bot has project secret grants'
  }
  const project = boundProjectRejection(bot.projectId, options?.store)
  if (project) {
    return project
  }
  if (bot.members.length) {
    return 'bot has members'
  }
  if (bot.shares) {
    return 'bot is shared'
  }
  if (bot.handedPairedWorkspaces?.length) {
    return 'bot has handed paired workspaces'
  }
  return null
}

export function allowsServiceBot(bot: Bot, options?: ServiceBotPolicyOptions): boolean {
  return serviceBotPolicyRejection(bot, options) === null
}

/** The one Bot a service listener serves: the configured target, and no other Bot sharing its folder. */
export function serviceBotTarget(
  bots: readonly Bot[],
  botId: string,
  folderWorkspaceId: string
): Bot | undefined {
  const target = bots.find((bot) => bot.id === botId)
  if (!target || target.folderWorkspaceId !== folderWorkspaceId) {
    return undefined
  }
  if (bots.some((bot) => bot.id !== botId && bot.folderWorkspaceId === folderWorkspaceId)) {
    return undefined
  }
  return target
}

/** Checks the dedicated profile account and folder before the listener accepts service work. */
export async function assertServiceBotScope(profile: string, workspace: string): Promise<void> {
  const home = await realpath(homedir())
  const uid = process.geteuid?.()
  if (!uid) {
    throw new Error('Service bot requires a dedicated non-root account')
  }
  for (const path of [home, profile, workspace]) {
    const info = await lstat(path)
    const inside = relative(home, path)
    if (
      !isAbsolute(path) ||
      (await realpath(path)) !== path ||
      !info.isDirectory() ||
      info.uid !== uid ||
      (info.mode & 0o077) !== 0 ||
      isAbsolute(inside) ||
      inside === '..' ||
      inside.startsWith('../')
    ) {
      throw new Error(
        'Service bot profile and workspace must use the dedicated account private home'
      )
    }
  }
  if (workspace === home || workspace === profile) {
    throw new Error('Service bot workspace must be distinct from its account home and profile')
  }
  for (const name of ['SOUL.md', 'MEMORY.md', 'memory']) {
    try {
      const path = join(workspace, name)
      if ((await realpath(path)) !== path) {
        throw new Error('Service bot memory path must stay in its workspace')
      }
    } catch (error) {
      if (!missing(error)) {
        throw error
      }
    }
  }
  try {
    const path = botToolsPath(workspace)
    const file = await lstat(path)
    if (!file.isFile() || file.size > 16 * 1024 || (await realpath(path)) !== path) {
      throw new Error('Service bot tools config is outside the private workspace or too large')
    }
    const config: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (
      !config ||
      typeof config !== 'object' ||
      !('servers' in config) ||
      !Array.isArray(config.servers) ||
      config.servers.length !== 0
    ) {
      throw new Error('Service bot workspace must not register private MCP tools')
    }
  } catch (error) {
    if (!missing(error)) {
      throw error
    }
  }
}
