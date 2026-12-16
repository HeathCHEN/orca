import type { Repo } from '../../../shared/repository/repo-types'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { collectWorktreeTrashSweepRoots, sweepStaleWorktreeTrash } from './worktree-trash'

/** Sweeps leftover worktree trash at startup, reporting failures without blocking startup. */
export function sweepStaleWorktreeTrashForStore(
  repos: readonly Repo[],
  settings: Pick<GlobalSettings, 'workspaceDir' | 'nestWorkspaces'>,
  signal: AbortSignal
): void {
  void collectWorktreeTrashSweepRoots(repos, settings, { signal })
    .then((roots) => sweepStaleWorktreeTrash(roots, { signal }))
    .catch((error) => {
      console.warn('[worktrees] Failed to sweep leftover worktree directories:', error)
    })
}
