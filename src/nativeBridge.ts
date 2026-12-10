/**
 * Optional typed wrapper around the native Android WebView JavaScript bridge (`window.ReCodeNative`).
 * Safely no-ops when ReCode AI runs in a standard desktop or mobile browser.
 */

export interface ReCodeNativeAppInfo {
  platform: 'android';
  bridgeVersion: number;
  appVersion: string;
  versionCode: number;
  androidApi: number;
  debug: boolean;
}

export interface NativeStorageStats {
  availableBytes: number;
  totalBytes: number;
  permanentUsedBytes: number;
  tempCacheUsedBytes: number;
  maxUploadMb: number;
  minFreeHeadroomBytes: number;
  permanentRoot?: string;
  tempCacheRoot?: string;
  [key: string]: unknown;
}

export interface NativeSpaceCheckResult {
  ok: boolean;
  reason?: string | null;
  availableBytes?: number;
  requiredBytes?: number;
  headroomBytes?: number;
}

export interface NativeLocalProjectEntry {
  id: string;
  name?: string;
  sizeBytes?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

interface RawReCodeNativeBridge {
  getAppInfo?: () => string;
  getBackendUrl?: () => string;
  downloadFile?: (url: string, filename: string | null, mimeType: string | null) => boolean;
  openServerSettings?: () => void;
  showToast?: (message: string) => void;
  shareText?: (title: string, text: string) => void;
  getStorageStats?: () => string;
  checkStorageForUpload?: (fileSizeBytes: number, estimatedExtractedBytes: number) => string;
  listLocalProjects?: () => string;
  clearTempCache?: () => string;
}

declare global {
  interface Window {
    ReCodeNative?: RawReCodeNativeBridge;
  }
}

function getBridge(): RawReCodeNativeBridge | null {
  if (typeof window === 'undefined') return null;
  return window.ReCodeNative ?? null;
}

export function isAndroidWebView(): boolean {
  return getBridge() !== null;
}

export function getNativeAppInfo(): ReCodeNativeAppInfo | null {
  const bridge = getBridge();
  if (!bridge?.getAppInfo) return null;
  try {
    const raw = bridge.getAppInfo();
    if (!raw || raw === '{}') return null;
    const parsed = JSON.parse(raw) as Partial<ReCodeNativeAppInfo>;
    if (parsed.platform !== 'android') return null;
    return parsed as ReCodeNativeAppInfo;
  } catch {
    return null;
  }
}

/**
 * Delegates a file download to Android's native DownloadManager when running inside the Android
 * WebView shell. Returns true if the native layer accepted the request; returns false in regular
 * browsers (or if the bridge rejects an untrusted origin) so the caller falls back cleanly.
 */
export function requestNativeDownload(
  url: string,
  filename?: string,
  mimeType?: string
): boolean {
  const bridge = getBridge();
  if (!bridge?.downloadFile) return false;
  try {
    return Boolean(bridge.downloadFile(url, filename ?? null, mimeType ?? null));
  } catch {
    return false;
  }
}

export function openNativeServerSettings(): boolean {
  const bridge = getBridge();
  if (!bridge?.openServerSettings) return false;
  try {
    bridge.openServerSettings();
    return true;
  } catch {
    return false;
  }
}

export function showNativeToast(message: string): boolean {
  const bridge = getBridge();
  if (!bridge?.showToast) return false;
  try {
    bridge.showToast(message);
    return true;
  } catch {
    return false;
  }
}

export function getNativeStorageStats(): NativeStorageStats | null {
  const bridge = getBridge();
  if (!bridge?.getStorageStats) return null;
  try {
    const raw = bridge.getStorageStats();
    if (!raw || raw === '{}') return null;
    return JSON.parse(raw) as NativeStorageStats;
  } catch {
    return null;
  }
}

export function checkNativeStorageForUpload(
  fileSizeBytes: number,
  estimatedExtractedBytes = 0
): NativeSpaceCheckResult | null {
  const bridge = getBridge();
  if (!bridge?.checkStorageForUpload) return null;
  try {
    const raw = bridge.checkStorageForUpload(
      Math.max(0, Math.floor(fileSizeBytes)),
      Math.max(0, Math.floor(estimatedExtractedBytes))
    );
    if (!raw) return null;
    return JSON.parse(raw) as NativeSpaceCheckResult;
  } catch {
    return null;
  }
}

export function listNativeLocalProjects(): NativeLocalProjectEntry[] {
  const bridge = getBridge();
  if (!bridge?.listLocalProjects) return [];
  try {
    const raw = bridge.listLocalProjects();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as NativeLocalProjectEntry[]) : [];
  } catch {
    return [];
  }
}

export function clearNativeTempCache(): Record<string, unknown> | null {
  const bridge = getBridge();
  if (!bridge?.clearTempCache) return null;
  try {
    const raw = bridge.clearTempCache();
    if (!raw || raw === '{}') return null;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}
