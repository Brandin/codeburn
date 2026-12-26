import { basename, dirname } from 'node:path'

import { acquireCacheRefreshLock } from '../cache-refresh-lock.js'
import { SECRET_PROMPT_TIMEOUT_MS } from '../secret-store.js'

const LOCK_WAIT_MS = 10_000
// Keychain.store can run both an update and a lookup synchronously. Leave
// room for both prompts before a blocked heartbeat can look abandoned.
const LOCK_STALE_MS = 3 * SECRET_PROMPT_TIMEOUT_MS

export type KeyStoreMutation<T> = (assertOwner: () => Promise<void>) => Promise<T>

/** Serialize saves and removals in this process and across CLI processes.
 *  Keep the lock beside the metadata even when the CLIs use different caches. */
export async function withKeyStoreLock<T>(metadataPath: string, busy: Error, change: KeyStoreMutation<T>): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS
  do {
    const lock = await acquireCacheRefreshLock({
      cacheDir: dirname(metadataPath),
      lockFile: `${basename(metadataPath)}.lock`,
      waitMs: deadline - Date.now(),
      pollMs: 50,
      staleMs: LOCK_STALE_MS,
      signalCleanup: false,
    })
    // Another writer finishing never satisfies this writer's request.
    if (lock.outcome === 'completed-by-other') continue
    if (lock.outcome === 'unavailable') throw new Error('Could not lock the key metadata file.')
    if (lock.outcome !== 'acquired') throw busy
    try {
      return await change(async () => {
        if (!await lock.handle.verifyStillOwner()) throw busy
      })
    } finally {
      await lock.handle.release()
    }
  } while (Date.now() < deadline)
  throw busy
}
