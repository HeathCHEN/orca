// Plugin host for the pure-Node orcad runtime. Reuses the desktop PluginService, approval store,
// trusted-worker host and hook runner without Electron windows or protocols. Only installed/approved
// plugins run here; the server core stays free of plugin business logic.
import { join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { PluginConsentRequest } from '../../../shared/plugins/approval/plugin-consent-request'
import {
  normalizePluginConsents,
  normalizePluginIdList
} from '../../../shared/plugins/approval/plugin-consent-state'
import { pluginHostVersion } from '../../../shared/plugins/installation/plugin-host-version'
import { agentHookServer } from '../../agent-hooks/server/agent-hook-server'
import { setAgentToolHookTerminalResolver } from '../../agent-hooks/tool-events/agent-tool-call-reader'
import type { BackendServiceCleanup } from '../../backend/service-composition'
import {
  applyPluginConsent,
  applyPluginEnablement
} from '../../plugins/activation/plugin-enablement'
import type { PluginCliCatalogs } from '../../plugins/cli/plugin-cli-catalog-candidates'
import { getUserPluginsDir } from '../../plugins/discovery/plugin-discovery'
import { setPluginHookRunner } from '../../plugins/hooks/plugin-hook-dispatch'
import { readPluginLockfile } from '../../plugins/installation/plugin-install-lockfile-store'
import { PluginService } from '../../plugins/plugin-service'
import { bindPluginRuntime } from '../../plugins/runtime/plugin-runtime-binding'
import type { Store } from '../../persistence/loading-store/store'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  setPluginInstallServicesForRpc,
  setPluginRuntimeLoaderForRpc,
  setPluginServiceForRpc,
  setPluginViewForRpc
} from '../../runtime/rpc/methods/plugins/plugin-rpc-slots'
import { resolveOrcadInstallRoot } from './orcad-app-paths'

export const ORCAD_PLUGIN_HOST_ENTRY_FILENAME = 'plugin-host-entry.js'

type OrcadPluginHostInput = {
  runtime: OrcaRuntimeService
  store: Store
  userDataPath: string
  registerCleanup: (cleanup: BackendServiceCleanup) => void
}

function unavailableCatalog(): Promise<never> {
  return Promise.reject(new Error('Plugin catalogs are not available on the headless Orca server'))
}

// Local-folder installs and the plugin list/logs/consent/restart RPCs only need the install
// lockfile; remote catalogs stay desktop-only on this headless host.
function createOrcadPluginCatalogs(userDataPath: string): PluginCliCatalogs {
  return {
    marketplace: {
      listSources: async () => [],
      listPlugins: async () => [],
      findPlugin: async () => null,
      refreshSource: unavailableCatalog,
      refreshAll: unavailableCatalog,
      addSource: unavailableCatalog,
      removeSource: unavailableCatalog
    },
    installer: {
      preview: unavailableCatalog,
      install: unavailableCatalog,
      previewInstalledUpdate: unavailableCatalog,
      readInstallLockfile: () => readPluginLockfile(getUserPluginsDir(userDataPath))
    }
  }
}

/** Headless RPC writes for plugin consent, enablement and system toggle (no desktop frame DevTools). */
function bindOrcadPluginRpc(
  store: Store,
  pluginService: PluginService,
  catalogs: PluginCliCatalogs
): void {
  const applyConsent = (request: PluginConsentRequest): Promise<void> =>
    applyPluginConsent({ store, pluginService, ...request })
  setPluginServiceForRpc(pluginService, {
    applyConsent,
    applyEnablement: (pluginKey, enabled) =>
      applyPluginEnablement({ store, pluginService, pluginKey, enabled }),
    setPluginSystemEnabled: (pluginSystemEnabled) =>
      store.updateSettings({ pluginSystemEnabled }, { notifyListeners: true }),
    setDevPluginPaths: (devPluginPaths) =>
      store.updateSettings({ devPluginPaths }, { notifyListeners: true })
  })
  setPluginInstallServicesForRpc({
    pluginService,
    catalogs,
    applyConsent,
    store
  })
}

/**
 * Installs the plugin service and `agent.prompt.before` hook runner on the orcad server.
 * When plugins are enabled in the profile, initialization completes before RPC and service-bot
 * listeners open, so no first prompt races the hook runner. Turning plugins on later initializes
 * the service on demand through the same RPC path the desktop uses.
 */
export async function installOrcadPluginHost(input: OrcadPluginHostInput): Promise<void> {
  const { runtime, store, userDataPath, registerCleanup } = input
  const catalogs = createOrcadPluginCatalogs(userDataPath)
  let disposed = false
  let service: PluginService | null = null
  let inFlight: Promise<PluginService | null> | null = null
  let unsubscribeSettings: (() => void) | null = null

  const clearRpc = (): void => {
    setPluginRuntimeLoaderForRpc(null)
    setPluginServiceForRpc(null)
    setPluginInstallServicesForRpc(null)
    setPluginViewForRpc(null)
  }

  const ensureInitialized = (): Promise<PluginService | null> => {
    if (disposed) {
      return Promise.resolve(null)
    }
    if (service) {
      return Promise.resolve(service)
    }
    if (inFlight) {
      return inFlight
    }
    const pending = (async (): Promise<PluginService | null> => {
      const created = new PluginService({
        userDataPath,
        hostVersion: pluginHostVersion(getAppEnvironment().getVersion()),
        isPluginSystemEnabled: () => store.getSettings().pluginSystemEnabled === true,
        getDisabledPlugins: () => normalizePluginIdList(store.getSettings().disabledPlugins),
        getPluginConsents: () => normalizePluginConsents(store.getSettings().pluginConsents),
        getDevPluginPaths: () => normalizePluginIdList(store.getSettings().devPluginPaths),
        getKeybindings: () => ({}),
        hostEntryPath: join(resolveOrcadInstallRoot(), ORCAD_PLUGIN_HOST_ENTRY_FILENAME)
      })
      service = created
      bindPluginRuntime(created, runtime, agentHookServer, undefined, undefined, registerCleanup)
      bindOrcadPluginRpc(store, created, catalogs)
      await created.initialize()
      return created
    })()
    inFlight = pending
    void pending.then(
      () => {
        if (inFlight === pending) {
          inFlight = null
        }
      },
      (error: unknown) => {
        if (inFlight === pending) {
          inFlight = null
        }
        if (service !== null) {
          const failed = service
          service = null
          clearRpc()
          setPluginHookRunner(null)
          setAgentToolHookTerminalResolver(null)
          void failed.dispose().catch(() => undefined)
        }
        console.warn('[plugins] failed to initialize orcad plugin host:', error)
      }
    )
    return pending
  }

  registerCleanup(async () => {
    disposed = true
    unsubscribeSettings?.()
    unsubscribeSettings = null
    clearRpc()
    setPluginHookRunner(null)
    setAgentToolHookTerminalResolver(null)
    const current = service
    service = null
    await current?.dispose()
  })

  setPluginRuntimeLoaderForRpc(async () => {
    await ensureInitialized()
  })

  unsubscribeSettings = store.onSettingsChanged((updates) => {
    const enabledNow = updates.pluginSystemEnabled === true
    const devPathsAdded = Array.isArray(updates.devPluginPaths) && updates.devPluginPaths.length > 0
    if (enabledNow || devPathsAdded) {
      void ensureInitialized().catch(() => undefined)
    }
    if (service && ('pluginSystemEnabled' in updates || 'devPluginPaths' in updates)) {
      void service.refresh().catch((error: unknown) => {
        console.warn('[plugins] failed to apply plugin settings change:', error)
      })
    }
  })

  const settings = store.getSettings()
  const hasDevPaths = normalizePluginIdList(settings.devPluginPaths).length > 0
  if (settings.pluginSystemEnabled === true || hasDevPaths) {
    // Fail open: a plugin host fault must not keep the server or its service bots from starting.
    await ensureInitialized().catch((error: unknown) => {
      console.warn('[plugins] failed to initialize plugin host at startup:', error)
    })
  }
}
