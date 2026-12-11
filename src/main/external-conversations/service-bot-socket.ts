import { constants } from 'node:fs'
import { chmod, chown, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { serviceBotRequestListener } from './service-bot-request-http'
import { serviceBotRequests, type ServiceBotBackend } from './service-bot-requests'

const Config = lazyZodSchema(() =>
  z.strictObject({
    profilePath: z.string().min(1),
    socketDirectory: z.string().min(1),
    socketGid: z
      .number()
      .int()
      .min(0)
      .max(2 ** 31 - 1),
    botId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    folderWorkspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    workspacePath: z.string().min(1),
    sessionKey: z.string().min(1).max(2048),
    tokenSha256: z.string().regex(/^[a-f0-9]{64}$/)
  })
)

export type ServiceBotSocketConfig = z.infer<typeof Config>
const MAX_CONFIG_BYTES = 16 * 1024
const SOCKET_NAME = 'service-bot.sock'

async function privateDirectory(path: string, uid: number, gid?: number): Promise<void> {
  if (!isAbsolute(path) || path !== normalize(path) || (await realpath(path)) !== path) {
    throw new Error('Service bot directory must be an absolute canonical path')
  }
  const info = await lstat(path)
  const mask = gid === undefined ? 0o077 : 0o027
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    (info.mode & mask) !== 0 ||
    (gid !== undefined && info.gid !== gid)
  ) {
    throw new Error('Service bot directory ownership or permissions are invalid')
  }
}

async function readConfig(path: string, uid: number): Promise<ServiceBotSocketConfig> {
  if (!isAbsolute(path)) {
    throw new Error('Service bot config path must be absolute')
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (
      !info.isFile() ||
      info.uid !== uid ||
      info.nlink !== 1 ||
      (info.mode & 0o077) !== 0 ||
      info.size > MAX_CONFIG_BYTES
    ) {
      throw new Error('Service bot config ownership, permissions or size is invalid')
    }
    const data = Buffer.alloc(MAX_CONFIG_BYTES + 1)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    if (bytesRead > MAX_CONFIG_BYTES) throw new Error('Service bot config exceeds the size limit')
    const parsed = Config.safeParse(JSON.parse(data.subarray(0, bytesRead).toString('utf8')))
    if (!parsed.success) {
      throw new Error('Service bot config schema is invalid')
    }
    return parsed.data
  } catch {
    // Neither parser diagnostics nor input values belong in a startup log.
    throw new Error('Service bot config could not be loaded')
  } finally {
    await file.close()
  }
}

async function checkLedgerPath(path: string, uid: number): Promise<void> {
  const file = await open(
    path,
    constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDWR,
    0o600
  )
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new Error('Service bot ledger ownership or permissions are invalid')
    }
  } finally {
    await file.close()
  }
}

async function socketUnoccupied(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return true
    throw error
  }
}

/** Whether a live process answers on this socket, which must never be removed under it. */
function socketIsLive(path: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const probe = connect({ path })
    const settle = (live: boolean) => {
      probe.destroy()
      resolve(live)
    }
    probe.setTimeout(500)
    probe.once('connect', () => settle(true))
    // No answer and no refusal inside the probe window is not proof of a crash: leave it alone.
    probe.once('timeout', () => settle(true))
    probe.once('error', (error) => {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
      ) {
        settle(false)
        return
      }
      reject(error)
    })
  })
}

/** Recovers a socket a crashed gateway left behind, without ever touching one in use. */
async function prepareSocketPath(path: string, uid: number): Promise<void> {
  if (await socketUnoccupied(path)) {
    return
  }
  const info = await lstat(path)
  if (!info.isSocket() || info.uid !== uid) {
    throw new Error('Service bot socket path is occupied by a path this gateway does not own')
  }
  if (await socketIsLive(path)) {
    throw new Error('Service bot socket is already served by a live gateway')
  }
  // The failed connect is the authoritative proof it is stale; only then remove our own socket.
  await unlink(path)
}

/** A private Linux socket, wholly separate from the regular desktop/remote RPC listeners. */
export async function startServiceBotSocket(
  configPath: string | undefined,
  profilePath: string,
  bind: (
    config: ServiceBotSocketConfig
  ) =>
    | Promise<{ backend: ServiceBotBackend; routeAvailable: () => boolean }>
    | { backend: ServiceBotBackend; routeAvailable: () => boolean }
): Promise<{ close: () => Promise<void> } | null> {
  if (!configPath) {
    return null
  }
  const uid = process.geteuid?.()
  if (process.platform !== 'linux' || uid === undefined) {
    throw new Error('Service bot socket requires a Linux host')
  }
  const config = await readConfig(configPath, uid)
  if ((await realpath(profilePath)) !== config.profilePath) {
    throw new Error('Service bot config does not match this profile')
  }
  await privateDirectory(config.profilePath, uid)
  await privateDirectory(config.socketDirectory, uid, config.socketGid)
  if (!process.getgroups?.().includes(config.socketGid)) {
    throw new Error('Service bot socket group is not available to this process')
  }
  const socketPath = join(config.socketDirectory, SOCKET_NAME)
  if (Buffer.byteLength(socketPath) > 107) {
    throw new Error('Service bot socket path is invalid')
  }
  await prepareSocketPath(socketPath, uid)
  const { backend, routeAvailable } = await bind(config)
  if (!routeAvailable()) {
    throw new Error('Service bot profile has no dedicated matching Bot')
  }
  const stateDirectory = join(config.profilePath, 'service-bot')
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await privateDirectory(stateDirectory, uid)
  const ledgerPath = join(stateDirectory, 'requests.sqlite')
  await checkLedgerPath(ledgerPath, uid)
  let active = false
  let closePromise: Promise<void> | undefined
  const grant = {
    principal: 'closecat-tg',
    botId: config.botId,
    sessionKey: config.sessionKey,
    tokenSha256: config.tokenSha256
  }
  const gateway = serviceBotRequests(
    ledgerPath,
    () => (active && routeAvailable() ? grant : null),
    backend
  )
  let server: ReturnType<typeof createServer> | undefined
  const close = () =>
    (closePromise ??= (async () => {
      // Refuse new work, then give admitted reads a bounded window to finish before the ledger closes.
      const drained = await gateway.drain(5_000)
      active = false
      try {
        if (server?.listening) {
          const stopped = new Promise<void>((resolve, reject) => {
            server!.close((error) => (error ? reject(error) : resolve()))
          })
          server.closeIdleConnections()
          // A request that ignores the drain is cut off at the socket, so shutdown stays bounded.
          const force = setTimeout(() => server!.closeAllConnections(), 2_000)
          await stopped
          clearTimeout(force)
        }
      } finally {
        await gateway.close()
      }
      if (!drained) {
        console.warn('[service-bot] shutdown finished with requests still in flight')
      }
    })())
  try {
    await gateway.ready()
    server = createServer(
      { requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 },
      serviceBotRequestListener(gateway)
    )
    server.maxConnections = 8
    server.timeout = 15_000
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(socketPath, () => {
        server!.off('error', reject)
        resolve()
      })
    })
    await chown(socketPath, uid, config.socketGid)
    await chmod(socketPath, 0o660)
    active = true
    return { close }
  } catch (error) {
    await close()
    throw error
  }
}
