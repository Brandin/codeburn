/**
 * codeburn sync — OS credential storage.
 *
 * Stores refresh tokens in the OS keychain.
 * Falls back to a 0600 file when no keychain is available.
 * The backends themselves live in src/secret-store.ts.
 */

import { join } from 'path'
import { homedir } from 'os'

import { createSecretStore, type SecretStorageMethod, type SecretStoreSpec } from '../secret-store.js'

const SERVICE_NAME = 'codeburn-sync'
const ACCOUNT_NAME = 'refresh-token'

export type StorageMethod = SecretStorageMethod

export interface CredentialStore {
  store(token: string): void
  retrieve(): string | null
  delete(): void
  method(): StorageMethod
}

function syncTokenSpec(): SecretStoreSpec {
  const dir = join(homedir(), '.config', 'codeburn')
  return {
    service: SERVICE_NAME,
    account: ACCOUNT_NAME,
    dpapiPath: join(dir, '.sync-token-dpapi'),
    filePath: join(dir, '.sync-token'),
  }
}

export function createCredentialStore(): CredentialStore {
  // Test/CI escape hatch: force the file store (respects $HOME, so tests
  // can fully isolate with a temp HOME). Without this, darwin machines
  // would hit the real login keychain during the offline test suite.
  if (process.env.CODEBURN_SYNC_TOKEN_STORE === 'file') {
    return createSecretStore(syncTokenSpec(), { method: 'file' })
  }
  return createSecretStore(syncTokenSpec())
}
