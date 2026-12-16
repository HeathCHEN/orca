import type { BackendCoreHost } from './core-runtime'
import type { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import { describeOrcadBindExposure } from '../../shared/remote-runtime/orcad-lifecycle/orcad-bind-address'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { BackendServiceCleanup } from './service-composition'

/** Starts the external service-bot listeners and desktop push after the connector and relay. */
export async function startRelayServices(
  runtime: OrcaRuntimeService,
  runtimeUserDataPath: string,
  registerCleanup: (cleanup: BackendServiceCleanup) => void,
  {
    host,
    rpc,
    bindHost
  }: { host: BackendCoreHost; rpc: OrcaRuntimeRpcServer; bindHost: string | null }
): Promise<{ close: () => Promise<void> } | null> {
  const { startOrcadDesktopPushService } = await import('../orcad/host-runtime/orcad-desktop-push')
  // Start the service-bot listeners only after the kept-writer sources are reconciled
  // (held ingress opened, connector connected, provider relay started): the first
  // keptSessions() a listener's ready() asks for must see the real kept set, not a
  // pre-reconcile empty one.
  const serviceBotConfig = process.env.ORCA_SERVICE_BOT_CONFIG
  let serviceBot: { close: () => Promise<void> } | null = null
  if (serviceBotConfig) {
    const { serviceBotStateDirectory, startServiceBotSockets } =
      await import('../external-conversations/service-bot-socket')
    const { nativeServiceBotBackend, serviceBotMediaDirectory } =
      await import('../external-conversations/service-bot-request-native')
    const { assertServiceBotScope, serviceBotPolicyRejection, serviceBotTarget } =
      await import('../external-conversations/service-bot-scope')
    try {
      serviceBot = await startServiceBotSockets(
        serviceBotConfig,
        runtimeUserDataPath,
        async (config) => {
          const home = { botId: config.botId, folderWorkspaceId: config.folderWorkspaceId }
          const routeRejection = (): string | null => {
            const bots = runtime.parts.bots.records.list()
            const store = runtime.parts.host.requireStore()
            const workspace = store
              .getFolderWorkspaces?.()
              ?.find((entry) => entry.id === home.folderWorkspaceId)
            const target = serviceBotTarget(bots, home.botId, home.folderWorkspaceId)
            if (!runtime.parts.bots.records.enabled()) {
              return 'bots are disabled'
            }
            if (!target) {
              return 'no unique Bot matches this listener home'
            }
            const policy = serviceBotPolicyRejection(target, {
              allowFullAccess: config.allowFullAccess === true,
              store
            })
            if (policy) {
              return policy
            }
            if (workspace?.folderPath !== config.workspacePath) {
              return 'configured workspace path does not match the Bot folder'
            }
            if (workspace.connectionId) {
              return 'Bot folder is not on this local host'
            }
            return null
          }
          const routeAvailable = () => routeRejection() === null
          const rejection = routeRejection()
          if (rejection) {
            throw new Error(`Service bot workspace or access policy does not match: ${rejection}`)
          }
          await assertServiceBotScope(config.profilePath, config.workspacePath)
          return {
            routeAvailable,
            backend: nativeServiceBotBackend(
              runtime,
              () => (routeAvailable() ? home : null),
              () => assertServiceBotScope(config.profilePath, config.workspacePath),
              serviceBotMediaDirectory(serviceBotStateDirectory(config.profilePath, config.name)),
              config.channel,
              config.steer !== false
            )
          }
        }
      )
    } catch (error) {
      // A leftover or already-served socket must not block the whole runtime from starting.
      // Fail closed: no listener, the path is left as it was, and the reason is reported.
      console.error(
        '[service-bot] listener disabled:',
        error instanceof Error ? error.message : 'unknown error'
      )
      serviceBot = null
    }
    if (serviceBot) {
      registerCleanup(serviceBot.close)
    }
  }
  startOrcadDesktopPushService(runtime, rpc, host.desktopPairing?.executionHostPushCoverage)
  if (bindHost !== null) {
    console.error(`[orcad] ${describeOrcadBindExposure(bindHost)}`)
  }

  return serviceBot
}
