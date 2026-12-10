import path from 'node:path';
import { config } from '../server/config.ts';
import { ProjectStore } from './projectStore.ts';
import {
  createConfiguredStorage,
  StorageConfigurationError,
  type StorageHealthResult,
} from './providers.ts';

export * from './paths.ts';
export * from './providers.ts';
export * from './projectStore.ts';
export * from './cleanup.ts';

const runtimeState = createConfiguredStorage({
  requestedDriver: config.requestedStorageDriver,
  gcsBucket: config.gcsBucket,
  gcsPrefix: config.gcsPrefix,
  localRootDir: path.join(config.uploadDir, 'store'),
  requirePersistent: config.requirePersistentStorage,
});

export const objectStorage = runtimeState.storage;
export const storageRuntime = runtimeState;
export const projectStore = new ProjectStore(objectStorage);

/**
 * Throws StorageConfigurationError (HTTP 503) when persistent cloud storage is required
 * (`RECODE_REQUIRE_PERSISTENT_STORAGE=true`) but GCS is not configured — preventing
 * silent fallback to ephemeral local `/tmp` storage.
 */
export function assertStorageWriteAllowed(): void {
  if (runtimeState.requirePersistent && !runtimeState.configured) {
    throw new StorageConfigurationError(
      'PERSISTENT_STORAGE_REQUIRED',
      runtimeState.configError ||
        'Persistent GCS storage is required by configuration, but RECODE_GCS_BUCKET is not configured.'
    );
  }
}

export async function getStorageHealthStatus(): Promise<StorageHealthResult> {
  const checkedAt = new Date().toISOString();
  if (runtimeState.requirePersistent && !runtimeState.configured) {
    return {
      healthy: false,
      driver: runtimeState.requestedDriver,
      persistent: false,
      required: true,
      configured: false,
      fallbackActive: false,
      directResumableSupported: false,
      location: 'unconfigured',
      error: runtimeState.configError,
      checkedAt,
    };
  }

  const probe = await objectStorage.verifyHealth();
  return {
    healthy: probe.ok,
    driver: objectStorage.driver,
    persistent: objectStorage.isPersistent,
    required: runtimeState.requirePersistent,
    configured: runtimeState.configured,
    fallbackActive: runtimeState.fallbackActive,
    directResumableSupported: objectStorage.supportsDirectResumable && probe.ok,
    location: objectStorage.locationLabel,
    error: probe.error ?? runtimeState.configError,
    checkedAt,
  };
}
