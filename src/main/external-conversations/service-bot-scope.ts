import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import type { Bot } from '../../shared/bot-types'
import { botToolsPath } from '../bots/tools/bot-tools-path'

function missing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

export function allowsServiceBot(bot: Bot, options?: { allowFullAccess?: boolean }): boolean {
  return (
    !bot.paused &&
    !bot.firstRun &&
    (bot.permissionMode === 'ask' || options?.allowFullAccess === true) &&
    !bot.slack &&
    !bot.slackApps?.length &&
    !bot.linear &&
    !bot.linearWorkspaces?.length &&
    !bot.github &&
    !bot.discordServers?.length &&
    !bot.google &&
    !bot.hostMcpServers &&
    !bot.skillProjects?.length &&
    !bot.projectId &&
    !bot.projectSecretGrants?.length &&
    !bot.members.length &&
    !bot.shares &&
    !bot.handedPairedWorkspaces?.length
  )
}

/** The one Bot a service listener serves: the configured target, and no other Bot sharing its folder. */
export function serviceBotTarget(
  bots: readonly Bot[],
  botId: string,
  folderWorkspaceId: string
): Bot | undefined {
  const target = bots.find(bot => bot.id === botId)
  if (!target || target.folderWorkspaceId !== folderWorkspaceId) return undefined
  if (bots.some(bot => bot.id !== botId && bot.folderWorkspaceId === folderWorkspaceId)) {
    return undefined
  }
  return target
}

/** Checks the dedicated profile account and folder before the listener accepts service work. */
export async function assertServiceBotScope(profile: string, workspace: string): Promise<void> {
  const home = await realpath(homedir())
  const uid = process.geteuid?.()
  if (!uid) throw new Error('Service bot requires a dedicated non-root account')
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
      if ((await realpath(path)) !== path)
        throw new Error('Service bot memory path must stay in its workspace')
    } catch (error) {
      if (!missing(error)) throw error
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
    if (!missing(error)) throw error
  }
}
