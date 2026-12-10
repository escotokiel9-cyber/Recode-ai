import React from 'react';
import { ArrowRight, Upload, FolderCode } from 'lucide-react';
import type { JobRecord, NavSection } from '../types.ts';
import {
  formatBytes,
  formatRelativeTime,
  formatStageLabel,
  stageTextColor,
} from '../utils/format.ts';

interface HomeViewProps {
  jobs: JobRecord[];
  maxUploadMb: number;
  onNavigate: (section: NavSection) => void;
  onSelectJob: (jobId: string) => void;
}

const SUPPORTED_FORMATS = [
  {
    name: 'Android APK',
    ext: '.apk',
    detail:
      'Decodes binary AndroidManifest.xml and compiled XML resources, reconstructs Java skeletons and Smali from DEX tables, and inspects embedded native .so libraries.',
  },
  {
    name: 'Java Archives & Classfiles',
    ext: '.jar / .class',
    detail:
      'Safely extracts archive hierarchy, parses JVM constant pools, class inheritance, fields, and method descriptors, and preserves any original source files.',
  },
  {
    name: 'Dalvik DEX Bytecode',
    ext: '.dex',
    detail:
      'Parses DEX headers, string/type/proto/field/method tables, detects Kotlin bytecode markers, and emits structural Java and Smali disassembly previews.',
  },
  {
    name: 'Native ELF Libraries',
    ext: '.so / ELF',
    detail:
      'Inspects 32/64-bit ELF headers, architecture, section tables, DT_NEEDED dependencies, imported and exported symbols, strings, and disassembly excerpts.',
  },
];

export const HomeView: React.FC<HomeViewProps> = ({
  jobs,
  maxUploadMb,
  onNavigate,
  onSelectJob,
}) => {
  const completedCount = jobs.filter((j) => j.stage === 'completed').length;
  const totalRecovered = jobs.reduce((sum, j) => sum + j.metrics.recovered_files, 0);
  const totalClasses = jobs.reduce((sum, j) => sum + j.metrics.class_count, 0);

  return (
    <div className="mx-auto max-w-6xl space-y-10">
      {/* Primary Hero Band */}
      <section className="relative overflow-hidden rounded-xl border border-[#1F2633] bg-gradient-to-br from-[#12161F] via-[#0F131C] to-[#0B1528] p-8 lg:p-10">
        <p className="text-xs font-medium text-blue-400">
          Isolated static analysis · Non-executing sandbox · Max {maxUploadMb} MB per upload
        </p>
        <h1
          className="mt-3 max-w-2xl text-3xl font-bold tracking-tight text-white lg:text-4xl"
          style={{ textWrap: 'balance' }}
        >
          Inspect compiled software packages and recover readable structure
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          Upload Android APKs, Java archives, ZIP bundles, Dalvik DEX bytecode, or native ELF
          shared libraries. ReCode AI identifies file formats, extracts contents safely, reconstructs
          readable representations where possible, and flags what cannot be losslessly recovered.
        </p>

        <div className="mt-7 flex flex-wrap items-center gap-3">
          <button
            onClick={() => onNavigate('upload')}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0"
          >
            <Upload className="h-4 w-4" />
            Upload Files
          </button>
          {jobs.length > 0 && (
            <button
              onClick={() => onNavigate('explorer')}
              className="inline-flex items-center gap-2 rounded-lg border border-[#2A3346] bg-[#12161F] px-5 py-2.5 text-sm font-medium text-slate-200 transition-colors hover:border-blue-500/60 hover:text-white whitespace-nowrap shrink-0"
            >
              <FolderCode className="h-4 w-4" />
              Open Explorer
            </button>
          )}
        </div>
      </section>

      {/* Workspace Summary Strip */}
      <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[#1F2633] bg-[#1F2633] lg:grid-cols-4">
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Analysis Jobs</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-white">
            {jobs.length}
          </div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Completed</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-emerald-400">
            {completedCount}
          </div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Recovered Files</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-blue-400">
            {totalRecovered.toLocaleString()}
          </div>
        </div>
        <div className="bg-[#12161F] px-6 py-5">
          <div className="text-xs text-slate-400">Classes & Symbols</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-slate-100">
            {totalClasses.toLocaleString()}
          </div>
        </div>
      </section>

      {/* Supported Formats Grid */}
      <section className="space-y-4">
        <div className="flex items-baseline justify-between">
          <h2 className="text-base font-semibold text-white">Supported Package Formats</h2>
          <span className="text-xs text-slate-500">Modular analyzer pipeline · ZIP fallback supported</span>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {SUPPORTED_FORMATS.map((fmt) => (
            <div
              key={fmt.name}
              className="rounded-xl border border-[#1F2633] bg-[#12161F] p-5"
            >
              <div className="flex items-baseline justify-between gap-4">
                <h3 className="text-sm font-semibold text-white">{fmt.name}</h3>
                <span className="font-mono text-xs text-blue-400">{fmt.ext}</span>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-400">{fmt.detail}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Recent Jobs Table + Transparency Notice */}
      <section className="grid gap-6 lg:grid-cols-3">
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] lg:col-span-2">
          <div className="flex items-center justify-between border-b border-[#1F2633] px-5 py-4">
            <h2 className="text-sm font-semibold text-white">Recent Analysis Jobs</h2>
            {jobs.length > 0 && (
              <button
                onClick={() => onNavigate('analysis')}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-400 hover:text-blue-300"
              >
                View Dashboard
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {jobs.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm text-slate-300">No software packages analyzed yet.</p>
              <p className="mt-1 text-xs text-slate-500">
                Upload an APK, JAR, ZIP, DEX, CLASS, or SO file to inspect its structure and
                export recovered artifacts.
              </p>
              <button
                onClick={() => onNavigate('upload')}
                className="mt-4 inline-flex items-center gap-2 rounded-lg border border-[#2A3346] px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white"
              >
                Upload First File
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2633] text-slate-500">
                    <th className="px-5 py-3 font-medium">File</th>
                    <th className="px-4 py-3 font-medium">Format</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 text-right font-medium">Files</th>
                    <th className="px-5 py-3 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2633]">
                  {jobs.slice(0, 6).map((job) => (
                    <tr
                      key={job.job_id}
                      className="transition-colors hover:bg-[#171C28]"
                    >
                      <td className="px-5 py-3">
                        <div className="max-w-[200px] truncate font-mono font-medium text-slate-200">
                          {job.filename}
                        </div>
                        <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                          {formatBytes(job.file_size)} · {formatRelativeTime(job.created_at)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-400">
                        {job.metrics.detected_format}
                      </td>
                      <td className={`px-4 py-3 font-medium tabular-nums ${stageTextColor(job.stage)}`}>
                        {formatStageLabel(job.stage)}
                        {job.stage !== 'completed' && job.stage !== 'failed'
                          ? ` · ${job.progress}%`
                          : ''}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-300">
                        {job.metrics.recovered_files}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <button
                          onClick={() => {
                            onSelectJob(job.job_id);
                            onNavigate('analysis');
                          }}
                          className="text-xs font-medium text-blue-400 hover:text-blue-300"
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-5">
          <h2 className="text-sm font-semibold text-white">Accuracy & Isolation Policy</h2>
          <div className="mt-4 space-y-3.5 text-xs leading-relaxed text-slate-400">
            <p>
              Uploaded artifacts are stored in isolated per-job directories with execution bits
              stripped and are never launched or run.
            </p>
            <div className="border-t border-[#1F2633] pt-3.5">
              Decompiled or reconstructed source files reflect bytecode tables and metadata. They
              never guarantee an exact match to original developer source code, comments, or local
              variable names.
            </div>
            <div className="border-t border-[#1F2633] pt-3.5">
              Only analyze software packages that you own or have explicit authorization to
              inspect.
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
