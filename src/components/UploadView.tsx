import React, { useRef, useState } from 'react';
import { UploadCloud, X, AlertTriangle, FileCode } from 'lucide-react';
import { uploadPackages, type UploadProgressInfo } from '../api.ts';
import { checkNativeStorageForUpload, isAndroidWebView } from '../nativeBridge.ts';
import type { JobRecord, NavSection } from '../types.ts';
import { fileExtensionLabel, formatBytes } from '../utils/format.ts';

interface UploadViewProps {
  maxUploadMb: number;
  onUploaded: (jobs: JobRecord[]) => void;
  onNavigate: (section: NavSection) => void;
}

export const UploadView: React.FC<UploadViewProps> = ({
  maxUploadMb,
  onUploaded,
  onNavigate,
}) => {
  const [files, setFiles] = useState<File[]>([]);
  const [authorized, setAuthorized] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progressInfo, setProgressInfo] = useState<UploadProgressInfo | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const maxBytes = maxUploadMb * 1024 * 1024;

  const addFiles = (incoming: FileList | null) => {
    if (!incoming || incoming.length === 0) return;
    setError(null);
    const list = Array.from(incoming);
    const oversized = list.find((f) => f.size > maxBytes);
    if (oversized) {
      setError(
        `"${oversized.name}" (${formatBytes(oversized.size)}) exceeds the configured ${maxUploadMb} MB limit. Adjust the limit in Settings if needed.`
      );
      return;
    }
    if (isAndroidWebView()) {
      for (const file of list) {
        const space = checkNativeStorageForUpload(file.size);
        if (space && !space.ok) {
          setError(
            space.reason ||
              `Insufficient local device storage for "${file.name}" (${formatBytes(file.size)}).`
          );
          return;
        }
      }
    }
    setFiles((prev) => {
      const next = [...prev];
      for (const file of list) {
        const exists = next.some(
          (existing) => existing.name === file.name && existing.size === file.size
        );
        if (!exists) next.push(file);
      }
      return next.slice(0, 12);
    });
  };

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleStartUpload = async () => {
    if (files.length === 0 || !authorized || uploading) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setUploading(true);
    setCanResume(false);
    setProgressInfo(null);
    setError(null);
    try {
      const created = await uploadPackages(
        files,
        authorized,
        (info) => setProgressInfo(info),
        controller.signal
      );
      setFiles([]);
      setProgressInfo(null);
      onUploaded(created);
      onNavigate('analysis');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError('Upload paused. Already uploaded 4 MB chunks are saved and can be resumed.');
        setCanResume(true);
      } else {
        setError(err instanceof Error ? err.message : 'Upload failed.');
        setCanResume(true);
      }
    } finally {
      abortRef.current = null;
      setUploading(false);
    }
  };

  const handleCancelUpload = () => {
    abortRef.current?.abort();
  };

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-white">Upload Files</h1>
        <p className="mt-1 text-sm text-slate-400">
          APK · JAR · ZIP · DEX · CLASS · SO · XML · Up to {maxUploadMb} MB per file · Max 12 files
          per batch
        </p>
      </div>

      {/* Drop Zone */}
      <div
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          addFiles(e.dataTransfer.files);
        }}
        onClick={() => inputRef.current?.click()}
        className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-14 text-center transition-colors ${
          dragActive
            ? 'border-blue-500 bg-blue-600/10'
            : 'border-[#273042] bg-[#12161F] hover:border-blue-500/60 hover:bg-[#151A26]'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <UploadCloud className="h-10 w-10 text-blue-400" />
        <p className="mt-4 text-sm font-semibold text-white">
          Drop software packages here, or click to select files
        </p>
        <p className="mt-1.5 text-xs text-slate-500">
          Files are scanned statically with Zip-Slip and Zip-Bomb protections before extraction
        </p>
      </div>

      {/* Selected Files List */}
      {files.length > 0 && (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F]">
          <div className="flex items-center justify-between border-b border-[#1F2633] px-5 py-3">
            <span className="text-xs font-semibold text-white">
              Selected Files ({files.length}) ·{' '}
              <span className="font-mono font-normal tabular-nums text-slate-400">
                {formatBytes(totalSize)}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setFiles([])}
              disabled={uploading}
              className="text-xs text-slate-400 hover:text-slate-200 disabled:opacity-40"
            >
              Clear all
            </button>
          </div>
          <ul className="divide-y divide-[#1F2633]">
            {files.map((file, idx) => (
              <li
                key={`${file.name}-${file.size}-${idx}`}
                className="flex items-center justify-between gap-4 px-5 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <FileCode className="h-4 w-4 shrink-0 text-blue-400" />
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs font-medium text-slate-200">
                      {file.name}
                    </div>
                    <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                      {formatBytes(file.size)} · {fileExtensionLabel(file.name)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  disabled={uploading}
                  onClick={() => removeFile(idx)}
                  className="rounded p-1.5 text-slate-500 transition-colors hover:bg-[#1B2230] hover:text-rose-400 disabled:opacity-40"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Authorization Attestation */}
      <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[#1F2633] bg-[#12161F] p-4">
        <input
          type="checkbox"
          checked={authorized}
          onChange={(e) => setAuthorized(e.target.checked)}
          className="mt-0.5 h-4 w-4 rounded border-[#334155] bg-[#090B10] accent-blue-600"
        />
        <span className="text-xs leading-relaxed text-slate-300">
          <strong className="font-semibold text-white">Authorization confirmation:</strong> I own
          these files or have explicit permission to inspect and reverse-engineer their contents.
        </span>
      </label>

      {/* Upload Progress */}
      {uploading && (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-5">
          <div className="flex items-center justify-between gap-4 text-xs">
            <span className="truncate font-medium text-slate-200">
              {progressInfo?.statusText || 'Initializing chunked upload…'}
            </span>
            <span className="font-mono font-semibold tabular-nums text-blue-400 shrink-0">
              {progressInfo?.overallPercent ?? 0}%
            </span>
          </div>
          <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-[#1F2633]">
            <div
              className={`h-full transition-all duration-150 ${
                progressInfo?.phase === 'retrying' ? 'bg-amber-400' : 'bg-blue-600'
              }`}
              style={{ width: `${progressInfo?.overallPercent ?? 0}%` }}
            />
          </div>
          {progressInfo && (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-slate-500">
              <span className="truncate font-mono">
                File {progressInfo.currentFileIndex + 1}/{progressInfo.totalFiles}:{' '}
                {progressInfo.currentFileName}
                {progressInfo.resumedChunks > 0
                  ? ` · Resumed ${progressInfo.resumedChunks} chunk${progressInfo.resumedChunks === 1 ? '' : 's'}`
                  : ''}
              </span>
              <span className="font-mono shrink-0">
                {formatBytes(progressInfo.uploadedBytes)} / {formatBytes(progressInfo.totalBytes)}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Error Message */}
      {error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {/* Submit Action */}
      <div className="flex items-center justify-between gap-4">
        <span className="text-xs text-slate-500">
          Files upload in resumable 4 MB chunks · Analysis runs in the background.
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {uploading && (
            <button
              type="button"
              onClick={handleCancelUpload}
              className="rounded-lg border border-[#273042] px-4 py-2.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-500 hover:text-white whitespace-nowrap"
            >
              Pause
            </button>
          )}
          <button
            type="button"
            disabled={files.length === 0 || !authorized || uploading}
            onClick={handleStartUpload}
            className="rounded-lg bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
          >
            {uploading
              ? progressInfo?.phase === 'assembling'
                ? 'Finalizing…'
                : `Uploading (${progressInfo?.overallPercent ?? 0}%)…`
              : canResume
                ? 'Resume Upload'
                : 'Start Analysis'}
          </button>
        </div>
      </div>
    </div>
  );
};
