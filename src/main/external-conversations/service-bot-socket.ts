import { constants } from 'node:fs'
import { chmod, chown, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises'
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
    tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** State/ledger directory key; required when the config path is a directory. */
    name: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .optional(),
    /** Ledger identity; the historical single-listener name stays the default. */
    principal: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional(),
    /** Channel word the native chat shows for a message this listener passes. */
    channel: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9 _-]{0,31}$/)
      .optional(),
    /**
     * Explicit opt-in for this listener's Bot to keep a non-ask permission mode
     * (e.g. full-access). Defaults to false; every other service-bot check stays strict.
     */
    allowFullAccess: z.boolean().optional(),
    /**
     * Whether a new request may take the place of a turn already running in its conversation,
     * instead of answering busy. Defaults to true; set false to keep the old queue-only rule.
     */
    steer: z.boolean().optional()
  })
)

export type ServiceBotSocketConfig = z.infer<typeof Config>
const MAX_CONFIG_BYTES = 16 * 1024
const SOCKET_NAME = 'service-bot.sock'

/** Per-listener state, ledger and media live here; the legacy single file keeps the old path. */
export function serviceBotStateDirectory(profilePath: string, name?: string): string {
  return name ? join(profilePath, 'service-bot', name) : join(profilePath, 'service-bot')
}

/** Shared admission across every listener in this runtime, so concurrent native turns stay bounded. */
export type ServiceBotAdmission = {
  register: (gateway: { lockedCount: () => Promise<number> }) => void
  run: <T>(work: () => Promise<T>) => Promise<{ admitted: true; value: T } | { admitted: false }>
}

export function serviceBotAdmission(limit: number): ServiceBotAdmission {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('Service bot admission limit must be a positive integer')
  }
  const gateways: { lockedCount: () => Promise<number> }[] = []
  let chain: Promise<void> = Promise.resolve()
  return {
    register(gateway) {
      gateways.push(gateway)
    },
    async run(work) {
      // Serialize the whole claim (count + insert) across listeners, so two bots cannot both take
      // the last slot. Submissions are brief; a long-running turn is not held here.
      let release = (): void => {}
      const previous = chain
      chain = new Promise<void>((resolve) => {
        release = resolve
      })
      await previous
      try {
        let locked = 0
        for (const gateway of gateways) {
          locked += await gateway.lockedCount()
        }
        if (locked >= limit) {
          return { admitted: false }
        }
        return { admitted: true, value: await work() }
      } finally {
        release()
      }
    }
  }
}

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
    if (bytesRead > MAX_CONFIG_BYTES) {
      throw new Error('Service bot config exceeds the size limit')
    }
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
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return true
    }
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
    | { backend: ServiceBotBackend; routeAvailable: () => boolean },
  admission?: ServiceBotAdmission,
  requireName = false
): Promise<{ close: () => Promise<void> } | null> {
  if (!configPath) {
    return null
  }
  const uid = process.geteuid?.()
  if (process.platform !== 'linux' || uid === undefined) {
    throw new Error('Service bot socket requires a Linux host')
  }
  const config = await readConfig(configPath, uid)
  if (requireName && !config.name) {
    throw new Error('Service bot config in a directory must name its state directory')
  }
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
  const stateDirectory = serviceBotStateDirectory(config.profilePath, config.name)
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await privateDirectory(stateDirectory, uid)
  const ledgerPath = join(stateDirectory, 'requests.sqlite')
  await checkLedgerPath(ledgerPath, uid)
  let active = false
  let closePromise: Promise<void> | undefined
  const grant = {
    principal: config.principal ?? 'closecat-tg',
    botId: config.botId,
    sessionKey: config.sessionKey,
    tokenSha256: config.tokenSha256
  }
  const gateway = serviceBotRequests(
    ledgerPath,
    () => (active && routeAvailable() ? grant : null),
    backend,
    undefined,
    admission,
    config.steer !== false
  )
  admission?.register({
    lockedCount: async () => (active ? gateway.lockedCount() : 0)
  })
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

/** Starts one listener per JSON file when `configPath` is a private directory; one file otherwise. */
export async function startServiceBotSockets(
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
  if (!isAbsolute(configPath) || configPath !== normalize(configPath)) {
    throw new Error('Service bot config path must be an absolute canonical path')
  }
  const info = await lstat(configPath)
  if (!info.isDirectory()) {
    return startServiceBotSocket(configPath, profilePath, bind)
  }
  if (
    info.uid !== uid ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(configPath)) !== configPath
  ) {
    throw new Error('Service bot config directory ownership or permissions are invalid')
  }
  const files = (await readdir(configPath)).filter((name) => name.endsWith('.json')).sort()
  if (files.length === 0) {
    throw new Error('Service bot config directory has no configuration')
  }
  const names = new Set<string>()
  for (const file of files) {
    const config = await readConfig(join(configPath, file), uid)
    if (!config.name || names.has(config.name)) {
      throw new Error('Service bot config directory has missing or duplicate state names')
    }
    names.add(config.name)
  }
  const rawLimit = process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT
  const limit = rawLimit === undefined || rawLimit === '' ? 0 : Number(rawLimit)
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('ORCA_SERVICE_BOT_MAX_CONCURRENT must be a non-negative integer')
  }
  const admission = limit > 0 ? serviceBotAdmission(limit) : undefined
  const listeners: { close: () => Promise<void> }[] = []
  try {
    for (const file of files) {
      const listener = await startServiceBotSocket(
        join(configPath, file),
        profilePath,
        bind,
        admission,
        true
      )
      if (listener) {
        listeners.push(listener)
      }
    }
  } catch (error) {
    await Promise.allSettled(listeners.map((listener) => listener.close()))
    throw error
  }
  return {
    async close() {
      await Promise.allSettled(listeners.map((listener) => listener.close()))
    }
  }
}
