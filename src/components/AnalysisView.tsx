import React, { useState } from 'react';
import { Trash2, FolderCode, Download, AlertTriangle, Clock } from 'lucide-react';
import type { JobRecord, JobStage, NavSection } from '../types.ts';
import { formatBytes, formatStageLabel, stageTextColor } from '../utils/format.ts';

interface AnalysisViewProps {
  jobs: JobRecord[];
  activeJob: JobRecord | null;
  onSelectJob: (jobId: string) => void;
  onDeleteJob: (jobId: string) => Promise<void>;
  onNavigate: (section: NavSection) => void;
}

const PIPELINE_STEPS: Array<{ stage: JobStage; label: string }> = [
  { stage: 'security_scanning', label: 'Scan' },
  { stage: 'identifying_format', label: 'Identify' },
  { stage: 'extracting_contents', label: 'Extract' },
  { stage: 'decompiling_binaries', label: 'Reconstruct' },
  { stage: 'indexing_workspace', label: 'Index' },
  { stage: 'completed', label: 'Complete' },
];

function stageOrder(stage: JobStage): number {
  const order: Record<JobStage, number> = {
    queued: -1,
    security_scanning: 0,
    identifying_format: 1,
    extracting_contents: 2,
    decompiling_binaries: 3,
    indexing_workspace: 4,
    completed: 5,
    failed: -2,
  };
  return order[stage] ?? -1;
}

export const AnalysisView: React.FC<AnalysisViewProps> = ({
  jobs,
  activeJob,
  onSelectJob,
  onDeleteJob,
  onNavigate,
}) => {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!activeJob) {
    return (
      <div className="mx-auto max-w-3xl rounded-xl border border-[#1F2633] bg-[#12161F] px-8 py-14 text-center">
        <h2 className="text-base font-semibold text-white">No Active Analysis</h2>
        <p className="mt-1.5 text-sm text-slate-400">
          Upload an APK, JAR, ZIP, DEX, CLASS, or SO file to monitor real-time analysis progress and
          review extracted metrics.
        </p>
        <button
          onClick={() => onNavigate('upload')}
          className="mt-5 rounded-lg bg-blue-600 px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500"
        >
          Upload Files
        </button>
      </div>
    );
  }

  const m = activeJob.metrics;
  const currentIdx = stageOrder(activeJob.stage);
  const isRunning = activeJob.stage !== 'completed' && activeJob.stage !== 'failed';

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await onDeleteJob(activeJob.job_id);
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-bold tracking-tight text-white">
            {activeJob.filename}
          </h1>
          <p className="mt-1 font-mono text-xs tabular-nums text-slate-400">
            {formatBytes(activeJob.file_size)} · SHA-256{' '}
            {activeJob.sha256 === 'pending'
              ? 'calculating…'
              : `${activeJob.sha256.slice(0, 16)}…`}{' '}
            · Job {activeJob.job_id}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {jobs.length > 1 && (
            <select
              aria-label="Select analysis job"
              value={activeJob.job_id}
              onChange={(e) => {
                setConfirmDelete(false);
                onSelectJob(e.target.value);
              }}
              className="rounded-lg border border-[#273042] bg-[#12161F] px-3 py-2 text-xs text-slate-200"
            >
              {jobs.map((j) => (
                <option key={j.job_id} value={j.job_id}>
                  {j.filename} ({formatStageLabel(j.stage)})
                </option>
              ))}
            </select>
          )}

          {!confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#273042] bg-[#12161F] px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-rose-500/50 hover:text-rose-300 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete Job
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {deleting ? 'Deleting…' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
                className="rounded-lg border border-[#273042] px-3 py-2 text-xs text-slate-300 hover:text-white whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Live Progress Panel */}
      <section className="rounded-xl border border-[#1F2633] bg-[#12161F] p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <span className={`text-sm font-semibold ${stageTextColor(activeJob.stage)}`}>
              {formatStageLabel(activeJob.stage)}
            </span>
            <span className="mx-2 text-slate-600">·</span>
            <span className="text-xs text-slate-400">{activeJob.stage_detail}</span>
          </div>
          <div className="flex items-center gap-4 text-xs tabular-nums">
            {isRunning && activeJob.eta_seconds !== null && (
              <span className="inline-flex items-center gap-1 text-slate-400">
                <Clock className="h-3.5 w-3.5" />
                Est. {activeJob.eta_seconds}s remaining
              </span>
            )}
            <span className="font-mono font-semibold text-white">{activeJob.progress}%</span>
          </div>
        </div>

        <div className="mt-3.5 h-2 w-full overflow-hidden rounded-full bg-[#1F2633]">
          <div
            className={`h-full transition-all duration-200 ${
              activeJob.stage === 'failed'
                ? 'bg-rose-500'
                : activeJob.stage === 'completed'
                  ? 'bg-emerald-500'
                  : 'bg-blue-600'
            }`}
            style={{ width: `${activeJob.progress}%` }}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
          {PIPELINE_STEPS.map((step, idx) => {
            const done = activeJob.stage === 'completed' || currentIdx > idx;
            const current = activeJob.stage === step.stage && activeJob.stage !== 'completed';
            return (
              <span
                key={step.stage}
                className={
                  done
                    ? 'font-medium text-emerald-400'
                    : current
                      ? 'font-semibold text-blue-400'
                      : 'text-slate-600'
                }
              >
                {idx + 1}. {step.label}
              </span>
            );
          })}
        </div>

        {activeJob.error && (
          <div className="mt-4 flex items-start gap-2 border-t border-[#1F2633] pt-4 text-xs text-rose-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{activeJob.error}</span>
          </div>
        )}
      </section>

      {/* Metrics Strip */}
      <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[#1F2633] bg-[#1F2633] lg:grid-cols-4">
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Detected Format</div>
          <div className="mt-1.5 text-sm font-semibold text-white">{m.detected_format}</div>
          <div className="mt-1 text-[11px] text-slate-500">{m.format_confidence}</div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Recovered Files</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-blue-400">
            {m.recovered_files.toLocaleString()}
          </div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Classes & Symbols</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-white">
            {m.class_count.toLocaleString()}
          </div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Libraries Detected</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-white">
            {m.library_count.toLocaleString()}
          </div>
        </div>
      </section>

      {/* Details Two-Column Split */}
      <section className="grid gap-6 lg:grid-cols-2">
        {/* Languages, Libraries & Reconstruction Notes */}
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-6">
          <h2 className="text-sm font-semibold text-white">Languages & Libraries</h2>

          <div className="mt-4">
            <div className="text-xs text-slate-500">Detected Languages</div>
            <p className="mt-1.5 text-sm text-slate-200">
              {m.languages_detected.length > 0
                ? m.languages_detected.join(' · ')
                : 'None detected yet'}
            </p>
          </div>

          {m.libraries.length > 0 && (
            <div className="mt-5 border-t border-[#1F2633] pt-5">
              <div className="text-xs text-slate-500">
                Linked / Embedded Libraries ({m.libraries.length})
              </div>
              <ul className="mt-2 max-h-44 space-y-1 overflow-y-auto font-mono text-xs text-slate-300">
                {m.libraries.map((lib) => (
                  <li key={lib} className="truncate">
                    {lib}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {m.reconstruction_notes.length > 0 && (
            <div className="mt-5 border-t border-[#1F2633] pt-5">
              <div className="text-xs font-medium text-amber-300">Reconstruction Notes</div>
              <ul className="mt-2 space-y-2 text-xs leading-relaxed text-slate-400">
                {m.reconstruction_notes.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Warnings & Static Security Scan */}
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-6">
          <h2 className="text-sm font-semibold text-white">Warnings & Static Safety Scan</h2>

          {m.warnings.length > 0 && (
            <div className="mt-4 space-y-2.5">
              <div className="text-xs font-medium text-amber-300">
                Analysis Warnings ({m.warnings.length})
              </div>
              <ul className="space-y-2 text-xs leading-relaxed text-amber-200/90">
                {m.warnings.map((w, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>{w}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className={m.warnings.length > 0 ? 'mt-5 border-t border-[#1F2633] pt-5' : 'mt-4'}>
            <div className="text-xs text-slate-500">
              Security Findings ({m.security_findings.length})
            </div>
            {m.security_findings.length === 0 ? (
              <p className="mt-2 text-xs text-slate-500">Waiting for scan results…</p>
            ) : (
              <ul className="mt-2 max-h-60 divide-y divide-[#1F2633] overflow-y-auto text-xs">
                {m.security_findings.map((sf, idx) => {
                  const sevColor =
                    sf.severity === 'high'
                      ? 'text-rose-400'
                      : sf.severity === 'warning'
                        ? 'text-amber-300'
                        : 'text-slate-400';
                  return (
                    <li key={idx} className="py-2.5 first:pt-0">
                      <div className="flex items-baseline gap-2">
                        <span className={`font-mono text-[11px] font-semibold ${sevColor}`}>
                          {sf.severity === 'high'
                            ? 'High'
                            : sf.severity === 'warning'
                              ? 'Warning'
                              : 'Info'}
                        </span>
                        <span className="font-medium text-slate-200">{sf.title}</span>
                      </div>
                      <p className="mt-1 leading-relaxed text-slate-400">{sf.detail}</p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </section>

      {/* Next Step Actions */}
      {activeJob.stage === 'completed' && (
        <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
          <button
            onClick={() => onNavigate('downloads')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#273042] bg-[#12161F] px-4 py-2.5 text-xs font-semibold text-slate-200 transition-colors hover:border-blue-500 hover:text-white whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4" />
            Download Center
          </button>
          <button
            onClick={() => onNavigate('explorer')}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0"
          >
            <FolderCode className="h-4 w-4" />
            Browse Source Explorer
          </button>
        </div>
      )}
    </div>
  );
};
