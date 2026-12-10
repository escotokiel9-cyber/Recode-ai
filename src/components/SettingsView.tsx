import React, { useEffect, useState } from 'react';
import { Save, Trash2 } from 'lucide-react';
import { fetchSettings, updateSettings, wipeWorkspace } from '../api.ts';
import type { RuntimeSettings } from '../types.ts';

interface SettingsViewProps {
  onSettingsUpdated: (settings: RuntimeSettings) => void;
  onWorkspaceWiped: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  onSettingsUpdated,
  onWorkspaceWiped,
}) => {
  const [form, setForm] = useState<RuntimeSettings>({
    max_upload_mb: 150,
    max_archive_mb: 250,
    max_extracted_mb: 512,
    max_entry_count: 10000,
    max_single_file_mb: 128,
    max_nesting_depth: 2,
    max_zip_ratio: 100,
    analysis_timeout_sec: 180,
    auto_cleanup_hours: 24,
    storage_driver: 'local',
    ai_available: false,
    available_tools: [],
  });
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wiping, setWiping] = useState(false);

  useEffect(() => {
    fetchSettings()
      .then((s) => setForm(s))
      .catch(() => {});
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const updated = await updateSettings({
        max_upload_mb: Number(form.max_upload_mb),
        max_archive_mb: Number(form.max_archive_mb ?? 250),
        max_extracted_mb: Number(form.max_extracted_mb),
        max_entry_count: Number(form.max_entry_count ?? 10000),
        max_single_file_mb: Number(form.max_single_file_mb ?? 128),
        max_nesting_depth: Number(form.max_nesting_depth ?? 2),
        analysis_timeout_sec: Number(form.analysis_timeout_sec),
        auto_cleanup_hours: Number(form.auto_cleanup_hours),
      });
      setForm(updated);
      onSettingsUpdated(updated);
      setSavedNotice('Settings updated.');
      setTimeout(() => setSavedNotice(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleWipe = async () => {
    setWiping(true);
    try {
      await wipeWorkspace();
      setConfirmWipe(false);
      onWorkspaceWiped();
      setSavedNotice('All uploaded files and analysis workspaces deleted.');
      setTimeout(() => setSavedNotice(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clear workspace.');
    } finally {
      setWiping(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-white">Settings</h1>
        <p className="mt-1 text-sm text-slate-400">
          Configure upload limits, extraction safeguards, and automatic workspace retention.
        </p>
      </div>

      <form
        onSubmit={handleSave}
        className="space-y-6 rounded-xl border border-[#1F2633] bg-[#12161F] p-6"
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-xs text-slate-300">
            Max Upload Size (MB)
            <input
              type="number"
              min={1}
              max={form.max_configurable_upload_mb ?? 2048}
              value={form.max_upload_mb}
              onChange={(e) => setForm({ ...form, max_upload_mb: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Max Extracted Archive Size (MB)
            <input
              type="number"
              min={10}
              max={16384}
              value={form.max_extracted_mb}
              onChange={(e) => setForm({ ...form, max_extracted_mb: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Max Archive Size (MB)
            <input
              type="number"
              min={1}
              max={form.max_configurable_upload_mb ?? 2048}
              value={form.max_archive_mb ?? 250}
              onChange={(e) => setForm({ ...form, max_archive_mb: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Max Single File Size (MB)
            <input
              type="number"
              min={1}
              max={form.max_configurable_upload_mb ?? 2048}
              value={form.max_single_file_mb ?? 128}
              onChange={(e) => setForm({ ...form, max_single_file_mb: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Max Archive Entries
            <input
              type="number"
              min={10}
              max={100000}
              value={form.max_entry_count ?? 10000}
              onChange={(e) => setForm({ ...form, max_entry_count: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Max Nesting Depth
            <input
              type="number"
              min={0}
              max={5}
              value={form.max_nesting_depth ?? 2}
              onChange={(e) => setForm({ ...form, max_nesting_depth: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Analysis Timeout (Seconds)
            <input
              type="number"
              min={30}
              max={1800}
              value={form.analysis_timeout_sec}
              onChange={(e) => setForm({ ...form, analysis_timeout_sec: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>

          <label className="block text-xs text-slate-300">
            Auto-Cleanup Retention (Hours)
            <input
              type="number"
              min={1}
              max={720}
              value={form.auto_cleanup_hours}
              onChange={(e) => setForm({ ...form, auto_cleanup_hours: Number(e.target.value) })}
              className="mt-1.5 w-full rounded-lg border border-[#273042] bg-[#090B10] px-3 py-2 font-mono text-sm tabular-nums text-white"
            />
          </label>
        </div>

        <div className="border-t border-[#1F2633] pt-5 text-xs">
          <div className="font-medium text-white">Environment Capabilities</div>
          <p className="mt-1.5 text-slate-400">
            Upload storage:{' '}
            {form.storage_driver === 'gcs'
              ? 'Google Cloud Storage (persistent)'
              : 'Local filesystem (ephemeral)'}
            {form.direct_resumable_enabled ? ' · Direct resumable: enabled' : ''} · Streaming ZIP:
            enabled (yauzl / archiver)
            {form.available_tools.length > 0
              ? ` · Host tools: ${form.available_tools.join(', ')}`
              : ''}
          </p>
          {form.toolchains && (
            <p className="mt-1 text-slate-400">
              JADX:{' '}
              {form.toolchains.jadx.installed
                ? `v${form.toolchains.jadx.version ?? 'installed'}`
                : 'not installed (using built-in DEX fallback)'}{' '}
              · APKTool:{' '}
              {form.toolchains.apktool.installed
                ? `v${form.toolchains.apktool.version ?? 'installed'}`
                : 'not installed (using built-in AXML parser)'}
              {form.toolchains.gradle && (
                <>
                  {' '}
                  · Gradle:{' '}
                  {form.toolchains.gradle.installed
                    ? `v${form.toolchains.gradle.version ?? 'installed'}`
                    : 'not installed'}
                </>
              )}
              {form.toolchains.android_sdk && (
                <>
                  {' '}
                  · Android SDK:{' '}
                  {form.toolchains.android_sdk.installed
                    ? form.toolchains.android_sdk.platforms &&
                      form.toolchains.android_sdk.platforms.length > 0
                      ? form.toolchains.android_sdk.platforms.join(', ')
                      : 'configured (no platforms)'
                    : 'not configured'}
                </>
              )}
            </p>
          )}
          <p className="mt-1 text-slate-500">
            AI Code Explanation is managed server-side via platform secrets.
          </p>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-[#1F2633] pt-5">
          <div className="text-xs">
            {savedNotice && <span className="text-emerald-400">{savedNotice}</span>}
            {error && <span className="text-rose-400">{error}</span>}
          </div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving…' : 'Save Settings'}
          </button>
        </div>
      </form>

      {/* Data Erasure */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#1F2633] bg-[#12161F] p-6">
        <div>
          <h2 className="text-sm font-semibold text-white">Erase Workspace Data</h2>
          <p className="mt-1 text-xs text-slate-400">
            Permanently delete all uploaded files, extracted directories, and analysis reports.
          </p>
        </div>
        {!confirmWipe ? (
          <button
            type="button"
            onClick={() => setConfirmWipe(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-300 transition-colors hover:bg-rose-500/20 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete All Data
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={wiping}
              onClick={handleWipe}
              className="rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
            >
              {wiping ? 'Deleting…' : 'Confirm Erase'}
            </button>
            <button
              type="button"
              disabled={wiping}
              onClick={() => setConfirmWipe(false)}
              className="rounded-lg border border-[#273042] px-3 py-2 text-xs text-slate-300 hover:text-white whitespace-nowrap"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
