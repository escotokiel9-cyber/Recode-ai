import type { JobStage } from '../types.ts';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(timestampMs).toLocaleDateString();
}

export function formatStageLabel(stage: JobStage): string {
  const labels: Record<JobStage, string> = {
    queued: 'Queued',
    security_scanning: 'Scanning',
    identifying_format: 'Identifying',
    extracting_contents: 'Extracting',
    decompiling_binaries: 'Reconstructing',
    indexing_workspace: 'Indexing',
    completed: 'Completed',
    failed: 'Failed',
  };
  return labels[stage] ?? stage;
}

export function stageTextColor(stage: JobStage): string {
  if (stage === 'completed') return 'text-emerald-400';
  if (stage === 'failed') return 'text-rose-400';
  return 'text-blue-400';
}

export function fileExtensionLabel(filename: string): string {
  const parts = filename.split('.');
  if (parts.length < 2) return 'Binary';
  return parts[parts.length - 1].toUpperCase();
}
