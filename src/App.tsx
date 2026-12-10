/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Download,
  FolderCode,
  Home,
  Menu,
  Settings,
  Upload,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { deleteJob, fetchJobs, fetchSettings } from './api.ts';
import type { JobRecord, NavSection, RuntimeSettings } from './types.ts';
import { formatStageLabel, stageTextColor } from './utils/format.ts';
import { HomeView } from './components/HomeView.tsx';
import { UploadView } from './components/UploadView.tsx';
import { AnalysisView } from './components/AnalysisView.tsx';
import { ExplorerView } from './components/ExplorerView.tsx';
import { DownloadsView } from './components/DownloadsView.tsx';
import { SettingsView } from './components/SettingsView.tsx';

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: React.FC<{ className?: string }>;
}> = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'upload', label: 'Upload Files', icon: Upload },
  { id: 'analysis', label: 'Analysis', icon: Activity },
  { id: 'explorer', label: 'Source Explorer', icon: FolderCode },
  { id: 'downloads', label: 'Download Center', icon: Download },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const [section, setSection] = useState<NavSection>('home');
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [maxUploadMb, setMaxUploadMb] = useState(150);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const refreshJobs = useCallback(async () => {
    try {
      const list = await fetchJobs();
      setJobs(list);
      setActiveJobId((prev) => {
        if (prev && list.some((j) => j.job_id === prev)) return prev;
        return list[0]?.job_id ?? null;
      });
    } catch {
      // Ignore transient network errors during polling
    }
  }, []);

  useEffect(() => {
    refreshJobs();
    fetchSettings()
      .then((s: RuntimeSettings) => setMaxUploadMb(s.max_upload_mb))
      .catch(() => {});
  }, [refreshJobs]);

  useEffect(() => {
    const hasActive = jobs.some((j) => j.stage !== 'completed' && j.stage !== 'failed');
    if (!hasActive) return;
    const timer = window.setInterval(refreshJobs, 1000);
    return () => window.clearInterval(timer);
  }, [jobs, refreshJobs]);

  const activeJob = jobs.find((j) => j.job_id === activeJobId) ?? jobs[0] ?? null;
  const activeNav = NAV_ITEMS.find((item) => item.id === section)!;

  const navigate = (next: NavSection) => {
    setSection(next);
    setMobileMenuOpen(false);
  };

  const handleUploaded = (created: JobRecord[]) => {
    setJobs((prev) => [...created, ...prev]);
    if (created[0]) setActiveJobId(created[0].job_id);
  };

  const handleDeleteJob = async (jobId: string) => {
    await deleteJob(jobId);
    setJobs((prev) => {
      const next = prev.filter((j) => j.job_id !== jobId);
      setActiveJobId((curr) => (curr === jobId ? next[0]?.job_id ?? null : curr));
      return next;
    });
  };

  return (
    <div className="flex h-screen overflow-hidden bg-[#090B10] text-slate-100">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar Navigation */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col border-r border-[#1F2633] bg-[#0E1117] transition-transform duration-150 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-14 items-center justify-between border-b border-[#1F2633] px-5">
          <button
            type="button"
            onClick={() => navigate('home')}
            className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            ReCode <span className="text-blue-400">AI</span>
          </button>
          <button
            type="button"
            aria-label="Close navigation"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded p-1 text-slate-400 hover:text-white lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.id)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-[#171E2E] text-blue-400'
                    : 'text-slate-400 hover:bg-[#141923] hover:text-slate-200'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {activeJob && (
          <div className="border-t border-[#1F2633] px-5 py-4 text-xs">
            <div className="text-[11px] text-slate-500">Active Workspace</div>
            <button
              type="button"
              onClick={() => navigate('analysis')}
              className="mt-1 block w-full truncate text-left font-mono text-xs font-medium text-slate-200 hover:text-blue-400"
            >
              {activeJob.filename}
            </button>
            <div className={`mt-1 text-[11px] tabular-nums ${stageTextColor(activeJob.stage)}`}>
              {formatStageLabel(activeJob.stage)} · {activeJob.progress}%
            </div>
          </div>
        )}
      </aside>

      {/* Main Workspace Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top Bar (Contextual Breadcrumb + 1 Primary Action) */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-8 border-b border-[#1F2633] bg-[#0E1117] px-5 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              aria-label="Open navigation"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded p-1.5 text-slate-400 hover:bg-[#171C28] hover:text-white lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <span className="text-slate-500 whitespace-nowrap shrink-0">Workspace</span>
              <span className="text-slate-600" aria-hidden="true">/</span>
              <span className="font-medium text-slate-200 whitespace-nowrap shrink-0">
                {activeNav.label}
              </span>
              {activeJob && section !== 'home' && section !== 'upload' && section !== 'settings' && (
                <>
                  <span className="hidden text-slate-600 sm:inline" aria-hidden="true">/</span>
                  <span className="hidden max-w-[220px] truncate font-mono text-slate-400 sm:inline">
                    {activeJob.filename}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => navigate('upload')}
              className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0"
            >
              Upload Files
            </button>
          </div>
        </header>

        {/* Scrollable Content Viewport */}
        <main className="flex-1 overflow-y-auto p-5 lg:p-8">
          <AnimatePresence mode="wait">
            <motion.div
              key={section}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
              className="h-full"
            >
              {section === 'home' && (
                <HomeView
                  jobs={jobs}
                  maxUploadMb={maxUploadMb}
                  onNavigate={navigate}
                  onSelectJob={setActiveJobId}
                />
              )}
              {section === 'upload' && (
                <UploadView
                  maxUploadMb={maxUploadMb}
                  onUploaded={handleUploaded}
                  onNavigate={navigate}
                />
              )}
              {section === 'analysis' && (
                <AnalysisView
                  jobs={jobs}
                  activeJob={activeJob}
                  onSelectJob={setActiveJobId}
                  onDeleteJob={handleDeleteJob}
                  onNavigate={navigate}
                />
              )}
              {section === 'explorer' && (
                <ExplorerView activeJob={activeJob} onNavigate={navigate} />
              )}
              {section === 'downloads' && (
                <DownloadsView activeJob={activeJob} onNavigate={navigate} />
              )}
              {section === 'settings' && (
                <SettingsView
                  onSettingsUpdated={(s) => setMaxUploadMb(s.max_upload_mb)}
                  onWorkspaceWiped={() => {
                    setJobs([]);
                    setActiveJobId(null);
                  }}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
