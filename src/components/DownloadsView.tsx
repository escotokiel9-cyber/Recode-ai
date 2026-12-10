import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode,
  Folder,
  FolderOpen,
  PackageCheck,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  fetchDownloadSummary,
  fetchFileTree,
  fetchProjectManifest,
  streamDownloadToFile,
  type DownloadProgressInfo,
} from '../api.ts';
import { isAndroidWebView, requestNativeDownload } from '../nativeBridge.ts';
import type { FileNode, JobRecord, NavSection, ProjectManifestSummary } from '../types.ts';
import { formatBytes } from '../utils/format.ts';

interface DownloadsViewProps {
  activeJob: JobRecord | null;
  onNavigate: (section: NavSection) => void;
}

interface FolderStats {
  paths: string[];
  totalSize: number;
}

const EXPORT_CATEGORIES = [
  {
    key: 'android_project',
    title: 'Android Studio Project (.zip)',
    description:
      'Reconstructed Gradle project (settings.gradle, app/build.gradle, sources, res, assets, jniLibs) plus dependency and validation reports.',
  },
  {
    key: 'recovered_source',
    title: 'Recovered Source Code (.zip)',
    description: 'Combined Java, Kotlin, C/C++, and script source files preserving folder hierarchy.',
  },
  {
    key: 'java',
    title: 'Java Files (.zip)',
    description: 'Reconstructed and original .java files organized by package directory.',
  },
  {
    key: 'kotlin',
    title: 'Kotlin Files & Metadata (.zip)',
    description:
      'Original .kt/.kts files, reconstructed Kotlin signatures (when metadata is present), and .kotlin_module files.',
  },
  {
    key: 'smali',
    title: 'Smali Files (.zip)',
    description: 'Format-aware Dalvik Smali disassembly tree extracted from classes*.dex files.',
  },
  {
    key: 'xml',
    title: 'XML Resources (.zip)',
    description: 'Decoded AndroidManifest.xml and extracted res/ XML layouts and configs.',
  },
  {
    key: 'resources',
    title: 'Android Resources (.zip)',
    description: 'Full res/ directory tree, resources.arsc, and compiled resource table summary.',
  },
  {
    key: 'assets',
    title: 'Assets (.zip)',
    description: 'Extracted assets/ directory preserving original folder paths and filenames.',
  },
  {
    key: 'native_libs',
    title: 'Native Libraries (.zip)',
    description: 'Extracted .so shared libraries preserving ABI directory structure (lib/ / jni/).',
  },
  {
    key: 'native_reports',
    title: 'Native Analysis Reports (.zip)',
    description: 'ELF / .so header metadata, linked libraries, symbols, strings, and disassembly excerpts.',
  },
  {
    key: 'dex',
    title: 'DEX Bytecode & Summaries (.zip)',
    description: 'Extracted classes*.dex files and Dalvik header/string-pool summaries.',
  },
  {
    key: 'reports',
    title: 'Reconstruction Reports (.zip)',
    description: 'RECONSTRUCTION_REPORT.md, JSON inventory, DEX summaries, ARSC summary, and ELF reports.',
  },
  {
    key: 'complete',
    title: 'Complete Extracted Project (.zip)',
    description:
      'Full workspace archive with Android Studio/Gradle project, sources, resources, assets, native libs, and reconstruction reports.',
  },
];

function sanitizeDownloadStem(filename: string, fallbackId: string): string {
  const stem = filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return stem || fallbackId;
}

function buildFolderStats(nodes: FileNode[]): {
  folderStats: Map<string, FolderStats>;
  allFiles: FileNode[];
  totalFolders: number;
} {
  const folderStats = new Map<string, FolderStats>();
  const allFiles: FileNode[] = [];
  let totalFolders = 0;

  const walk = (node: FileNode): FolderStats => {
    if (!node.is_dir) {
      allFiles.push(node);
      return { paths: [node.path], totalSize: node.size };
    }
    totalFolders++;
    const paths: string[] = [];
    let totalSize = 0;
    for (const child of node.children ?? []) {
      const childStats = walk(child);
      for (const p of childStats.paths) paths.push(p);
      totalSize += childStats.totalSize;
    }
    const stats = { paths, totalSize };
    folderStats.set(node.path, stats);
    return stats;
  };

  for (const n of nodes) {
    walk(n);
  }

  return { folderStats, allFiles, totalFolders };
}

function collectAllDirPaths(nodes: FileNode[]): string[] {
  const dirs: string[] = [];
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        dirs.push(node.path);
        if (node.children) walk(node.children);
      }
    }
  };
  walk(nodes);
  return dirs;
}

function filterFileTree(nodes: FileNode[], queryLower: string): FileNode[] {
  if (!queryLower) return nodes;
  const filtered: FileNode[] = [];
  for (const node of nodes) {
    const selfMatches =
      node.name.toLowerCase().includes(queryLower) ||
      node.path.toLowerCase().includes(queryLower);

    if (node.is_dir) {
      const childHits = filterFileTree(node.children ?? [], queryLower);
      if (selfMatches && childHits.length === 0) {
        filtered.push(node);
      } else if (childHits.length > 0) {
        filtered.push({ ...node, children: childHits });
      }
    } else if (selfMatches) {
      filtered.push(node);
    }
  }
  return filtered;
}

function getCompactSelectionPaths(
  nodes: FileNode[],
  selectedFiles: Set<string>,
  folderStats: Map<string, FolderStats>
): string[] {
  const paths: string[] = [];
  const visit = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        const stats = folderStats.get(node.path);
        if (!stats || stats.paths.length === 0) continue;
        if (stats.paths.every((p) => selectedFiles.has(p))) {
          paths.push(node.path);
        } else if (node.children) {
          visit(node.children);
        }
      } else if (selectedFiles.has(node.path)) {
        paths.push(node.path);
      }
    }
  };
  visit(nodes);
  return paths;
}

interface IndeterminateCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: () => void;
}

const IndeterminateCheckbox: React.FC<IndeterminateCheckboxProps> = ({
  checked,
  indeterminate = false,
  disabled = false,
  ariaLabel,
  onChange,
}) => {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
      className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border border-[#2D374B] bg-[#090B10] accent-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
    />
  );
};

interface FileTreeRowsProps {
  nodes: FileNode[];
  depth?: number;
  openDirs: Record<string, boolean>;
  forceExpand: boolean;
  selectedFiles: Set<string>;
  folderStats: Map<string, FolderStats>;
  busy: boolean;
  onToggleDir: (dirPath: string) => void;
  onToggleFile: (filePath: string) => void;
  onToggleFolderSelection: (folderPath: string) => void;
  onDownloadFile: (node: FileNode) => void;
  onDownloadFolder: (node: FileNode) => void;
}

const FileTreeRows: React.FC<FileTreeRowsProps> = ({
  nodes,
  depth = 0,
  openDirs,
  forceExpand,
  selectedFiles,
  folderStats,
  busy,
  onToggleDir,
  onToggleFile,
  onToggleFolderSelection,
  onDownloadFile,
  onDownloadFolder,
}) => {
  return (
    <>
      {nodes.map((node) => {
        const padLeft = 16 + depth * 18;
        if (node.is_dir) {
          const stats = folderStats.get(node.path) ?? { paths: [], totalSize: 0 };
          const selectedInside = stats.paths.reduce(
            (acc, p) => (selectedFiles.has(p) ? acc + 1 : acc),
            0
          );
          const allChecked = stats.paths.length > 0 && selectedInside === stats.paths.length;
          const indeterminate = selectedInside > 0 && selectedInside < stats.paths.length;
          const isOpen = forceExpand || Boolean(openDirs[node.path]);

          return (
            <React.Fragment key={node.path}>
              <div
                style={{ paddingLeft: `${padLeft}px` }}
                className="flex items-center justify-between gap-3 pr-5 py-2.5 transition-colors hover:bg-[#171C28]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <IndeterminateCheckbox
                    checked={allChecked}
                    indeterminate={indeterminate}
                    disabled={stats.paths.length === 0}
                    ariaLabel={`Select folder ${node.path}`}
                    onChange={() => onToggleFolderSelection(node.path)}
                  />
                  <button
                    type="button"
                    onClick={() => onToggleDir(node.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    )}
                    {isOpen ? (
                      <FolderOpen className="h-4 w-4 shrink-0 text-blue-400" />
                    ) : (
                      <Folder className="h-4 w-4 shrink-0 text-blue-400/80" />
                    )}
                    <span className="truncate font-mono text-xs font-medium text-white">
                      {node.name}/
                    </span>
                    <span className="hidden truncate text-[11px] text-slate-500 sm:inline">
                      {node.path !== node.name ? node.path : ''}
                    </span>
                  </button>
                </div>

                <div className="flex shrink-0 items-center gap-4">
                  <span className="font-mono text-[11px] tabular-nums text-slate-400 whitespace-nowrap">
                    {stats.paths.length.toLocaleString()} {stats.paths.length === 1 ? 'file' : 'files'} ·{' '}
                    {formatBytes(stats.totalSize)}
                  </span>
                  <button
                    type="button"
                    disabled={busy || stats.paths.length === 0}
                    onClick={() => onDownloadFolder(node)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3 w-3" />
                    Download ZIP
                  </button>
                </div>
              </div>

              {isOpen && node.children && node.children.length > 0 && (
                <FileTreeRows
                  nodes={node.children}
                  depth={depth + 1}
                  openDirs={openDirs}
                  forceExpand={forceExpand}
                  selectedFiles={selectedFiles}
                  folderStats={folderStats}
                  busy={busy}
                  onToggleDir={onToggleDir}
                  onToggleFile={onToggleFile}
                  onToggleFolderSelection={onToggleFolderSelection}
                  onDownloadFile={onDownloadFile}
                  onDownloadFolder={onDownloadFolder}
                />
              )}
            </React.Fragment>
          );
        }

        const checked = selectedFiles.has(node.path);
        const dirLabel = node.path.includes('/')
          ? node.path.slice(0, node.path.lastIndexOf('/'))
          : 'root';
        const originLabel = node.reconstructed ? 'Reconstructed' : 'Extracted';
        const metaParts = [node.language || 'File', originLabel].filter(Boolean).join(' · ');

        return (
          <div
            key={node.path}
            style={{ paddingLeft: `${padLeft + 18}px` }}
            className={`flex items-center justify-between gap-3 pr-5 py-2.5 transition-colors hover:bg-[#171C28] ${
              checked ? 'bg-blue-600/5' : ''
            }`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <IndeterminateCheckbox
                checked={checked}
                ariaLabel={`Select file ${node.path}`}
                onChange={() => onToggleFile(node.path)}
              />
              <FileCode className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="truncate font-mono text-xs text-slate-200">{node.name}</span>
                  <span className="hidden truncate font-mono text-[11px] text-slate-500 md:inline">
                    {dirLabel}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500">{metaParts}</div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-4">
              <span className="font-mono text-xs tabular-nums text-slate-400 whitespace-nowrap">
                {formatBytes(node.size)}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => onDownloadFile(node)}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Download className="h-3 w-3" />
                Download
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
};

export const DownloadsView: React.FC<DownloadsViewProps> = ({ activeJob, onNavigate }) => {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [tree, setTree] = useState<FileNode[]>([]);
  const [manifest, setManifest] = useState<ProjectManifestSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [filterText, setFilterText] = useState('');

  const [downloadProgress, setDownloadProgress] = useState<DownloadProgressInfo | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadWorkspaceData = useCallback(async (job: JobRecord) => {
    setLoading(true);
    setLoadError(null);
    try {
      const [summaryRes, treeRes, manifestRes] = await Promise.all([
        fetchDownloadSummary(job.job_id),
        fetchFileTree(job.job_id),
        fetchProjectManifest(job.job_id).catch(() => null),
      ]);
      setCounts(summaryRes);
      setTree(treeRes);
      setManifest(manifestRes);

      const initialOpen: Record<string, boolean> = {};
      for (const node of treeRes) {
        if (
          node.is_dir &&
          (node.name === 'android_studio_project' ||
            node.name === 'src' ||
            node.name === 'reports' ||
            node.name === 'res' ||
            treeRes.length <= 6)
        ) {
          initialOpen[node.path] = true;
        }
      }
      setOpenDirs(initialOpen);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Failed to load reconstructed files and export bundles.'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setSelectedFiles(new Set());
    setFilterText('');
    setDownloadError(null);
    setDownloadProgress(null);
    abortRef.current?.abort();
    abortRef.current = null;

    if (!activeJob || activeJob.stage !== 'completed') {
      setCounts({});
      setTree([]);
      setManifest(null);
      setLoadError(null);
      return;
    }

    void loadWorkspaceData(activeJob);
  }, [activeJob?.job_id, activeJob?.stage, loadWorkspaceData]);

  const { folderStats, allFiles, totalFolders } = useMemo(() => buildFolderStats(tree), [tree]);
  const allFilePaths = useMemo(() => allFiles.map((f) => f.path), [allFiles]);
  const filteredTree = useMemo(
    () => filterFileTree(tree, filterText.trim().toLowerCase()),
    [tree, filterText]
  );

  const selectedBytes = useMemo(() => {
    let sum = 0;
    for (const file of allFiles) {
      if (selectedFiles.has(file.path)) sum += file.size;
    }
    return sum;
  }, [allFiles, selectedFiles]);

  const compactSelectedPaths = useMemo(
    () => getCompactSelectionPaths(tree, selectedFiles, folderStats),
    [tree, selectedFiles, folderStats]
  );

  const runStreamDownload = useCallback(
    async (opts: {
      url: string;
      method?: 'GET' | 'POST';
      body?: unknown;
      filename: string;
      mimeType?: string;
      expectedTotalBytes?: number | null;
    }) => {
      setDownloadError(null);

      // Inside Android WebView, GET endpoints stream natively through Android DownloadManager
      if ((opts.method ?? 'GET') === 'GET' && isAndroidWebView()) {
        const absoluteUrl = opts.url.startsWith('http')
          ? opts.url
          : `${window.location.origin}${opts.url}`;
        if (requestNativeDownload(absoluteUrl, opts.filename, opts.mimeType)) {
          return;
        }
      }

      if (opts.method === 'POST' && isAndroidWebView()) {
        setDownloadError(
          'Multi-item custom ZIP downloads require a desktop/mobile browser session. In the Android app, download an individual file, an archive bundle below, or Export Project ZIP.'
        );
        return;
      }

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      try {
        await streamDownloadToFile({
          url: opts.url,
          method: opts.method,
          body: opts.body,
          filename: opts.filename,
          expectedTotalBytes: opts.expectedTotalBytes,
          signal: ac.signal,
          onProgress: (info) => setDownloadProgress(info),
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setDownloadError(
          err instanceof Error ? err.message : `Failed to download ${opts.filename}.`
        );
      } finally {
        if (abortRef.current === ac) {
          abortRef.current = null;
          setDownloadProgress(null);
        }
      }
    },
    []
  );

  const handleToggleDir = useCallback((dirPath: string) => {
    setOpenDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  }, []);

  const handleToggleFile = useCallback((filePath: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  }, []);

  const handleToggleFolderSelection = useCallback(
    (folderPath: string) => {
      const stats = folderStats.get(folderPath);
      if (!stats || stats.paths.length === 0) return;
      setSelectedFiles((prev) => {
        const next = new Set(prev);
        const allSelected = stats.paths.every((p) => next.has(p));
        if (allSelected) {
          for (const p of stats.paths) next.delete(p);
        } else {
          for (const p of stats.paths) next.add(p);
        }
        return next;
      });
    },
    [folderStats]
  );

  const handleSelectAll = () => {
    if (selectedFiles.size === allFilePaths.length) {
      setSelectedFiles(new Set());
    } else {
      setSelectedFiles(new Set(allFilePaths));
    }
  };

  const handleExpandCollapseAll = (expand: boolean) => {
    if (!expand) {
      setOpenDirs({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const dir of collectAllDirPaths(tree)) {
      next[dir] = true;
    }
    setOpenDirs(next);
  };

  if (!activeJob) {
    return (
      <div className="mx-auto max-w-3xl rounded-xl border border-[#1F2633] bg-[#12161F] px-8 py-14 text-center">
        <h2 className="text-base font-semibold text-white">No Completed Analysis</h2>
        <p className="mt-1.5 text-sm text-slate-400">
          Finish analyzing a package to export reconstructed files and ZIP bundles from the Download
          Center.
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

  const ready = activeJob.stage === 'completed';
  const busyDownloading = downloadProgress !== null;
  const stem = sanitizeDownloadStem(activeJob.filename, activeJob.job_id);
  const allSelected = allFilePaths.length > 0 && selectedFiles.size === allFilePaths.length;

  const handleDownloadFile = (node: FileNode) => {
    void runStreamDownload({
      url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/file/download?path=${encodeURIComponent(node.path)}`,
      filename: node.name,
      expectedTotalBytes: node.size,
    });
  };

  const handleDownloadFolder = (node: FileNode) => {
    const folderStem = node.name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'folder';
    void runStreamDownload({
      url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/downloads/selected`,
      method: 'POST',
      body: { paths: [node.path] },
      filename: `${stem}_${folderStem}.zip`,
      mimeType: 'application/zip',
    });
  };

  const handleDownloadSelected = () => {
    if (compactSelectedPaths.length === 0) return;

    // Inside Android WebView, DownloadManager requires a GET URL for 1-file fallback
    if (selectedFiles.size === 1 && isAndroidWebView()) {
      const onlyPath = Array.from(selectedFiles)[0];
      const match = allFiles.find((f) => f.path === onlyPath);
      if (match) {
        handleDownloadFile(match);
        return;
      }
    }

    // Selecting everything uses complete project export stream
    if (allSelected && !isAndroidWebView()) {
      void runStreamDownload({
        url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/downloads/complete`,
        filename: `${stem}_complete.zip`,
        mimeType: 'application/zip',
      });
      return;
    }

    void runStreamDownload({
      url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/downloads/selected`,
      method: 'POST',
      body: { paths: compactSelectedPaths },
      filename: `${stem}_selected.zip`,
      mimeType: 'application/zip',
    });
  };

  const handleDownloadAllZip = () => {
    void runStreamDownload({
      url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/downloads/complete`,
      filename: `${stem}_complete.zip`,
      mimeType: 'application/zip',
    });
  };

  const handleDownloadCategory = (categoryKey: string) => {
    void runStreamDownload({
      url: `/api/jobs/${encodeURIComponent(activeJob.job_id)}/downloads/${encodeURIComponent(categoryKey)}`,
      filename: `${stem}_${categoryKey}.zip`,
      mimeType: 'application/zip',
    });
  };

  const handleDownloadArtifact = (name: string, sizeBytes?: number, mimeType?: string) => {
    if (!manifest) return;
    const baseName = name.split('/').pop() || name;
    void runStreamDownload({
      url: `/api/projects/${encodeURIComponent(manifest.project_id)}/artifacts/${encodeURIComponent(name)}`,
      filename: baseName,
      mimeType,
      expectedTotalBytes: sizeBytes ?? null,
    });
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Header + Primary Export Actions */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Download Center</h1>
          <p className="mt-1 text-sm text-slate-400">
            Browse reconstructed files, download custom selections, or export the complete Android
            Studio project, resources, and reports for{' '}
            <span className="font-mono text-slate-200">{activeJob.filename}</span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={!ready || loading || selectedFiles.size === 0 || busyDownloading}
            onClick={handleDownloadSelected}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#273042] bg-[#12161F] px-3.5 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <PackageCheck className="h-3.5 w-3.5" />
            Download Selected ({selectedFiles.size.toLocaleString()})
          </button>

          <button
            type="button"
            disabled={!ready || loading || busyDownloading}
            onClick={handleDownloadAllZip}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Archive className="h-3.5 w-3.5" />
            Download All / Export Project ZIP
          </button>
        </div>
      </div>

      {!ready && (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] px-5 py-4 text-xs text-amber-200">
          This job is currently <span className="font-semibold">{activeJob.stage}</span>. File
          listings and export archives will become available once processing finishes.
        </div>
      )}

      {/* Streaming Download Progress */}
      {downloadProgress && (
        <div className="rounded-xl border border-blue-500/30 bg-[#12161F] px-5 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="min-w-0">
              <span className="font-medium text-white">{downloadProgress.statusText}</span>
              <span className="ml-2 font-mono tabular-nums text-slate-400">
                {formatBytes(downloadProgress.loadedBytes)}
                {downloadProgress.totalBytes
                  ? ` / ${formatBytes(downloadProgress.totalBytes)}`
                  : ''}
              </span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {downloadProgress.percent !== null && (
                <span className="font-mono font-semibold tabular-nums text-blue-400">
                  {downloadProgress.percent}%
                </span>
              )}
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="rounded-md border border-[#273042] px-2.5 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-rose-500/50 hover:text-rose-300 whitespace-nowrap"
              >
                Cancel
              </button>
            </div>
          </div>
          <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#1C2331]">
            <div
              className="h-full rounded-full bg-blue-500 transition-all duration-150"
              style={{ width: `${downloadProgress.percent ?? 100}%` }}
            />
          </div>
        </div>
      )}

      {/* Download or Fetch Error Banner */}
      {(downloadError || loadError) && (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-5 py-3.5 text-xs text-rose-200">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{downloadError || loadError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {loadError && ready && (
              <button
                type="button"
                onClick={() => void loadWorkspaceData(activeJob)}
                className="inline-flex items-center gap-1 rounded-md border border-rose-400/40 px-2.5 py-1 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20 whitespace-nowrap"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => {
                setDownloadError(null);
                setLoadError(null);
              }}
              className="rounded p-1 text-rose-300 hover:bg-rose-500/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 1. Interactive Reconstructed Files & Folders */}
      {ready && (
        <section className="overflow-hidden rounded-xl border border-[#1F2633] bg-[#12161F]">
          <div className="flex flex-col gap-3 border-b border-[#1F2633] px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h2 className="text-sm font-semibold text-white">Reconstructed Files & Folders</h2>
              <p className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-400">
                {loading
                  ? 'Loading workspace tree…'
                  : `${allFiles.length.toLocaleString()} files · ${totalFolders.toLocaleString()} folders · ${selectedFiles.size.toLocaleString()} selected (${formatBytes(selectedBytes)})`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 rounded-lg border border-[#273042] bg-[#090B10] px-2.5 py-1.5">
                <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="Filter files or folders…"
                  className="w-44 bg-transparent text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none sm:w-52"
                />
                {filterText && (
                  <button
                    type="button"
                    aria-label="Clear file filter"
                    onClick={() => setFilterText('')}
                    className="text-slate-500 hover:text-slate-200"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={loading || allFilePaths.length === 0}
                onClick={handleSelectAll}
                className="rounded-lg border border-[#273042] px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                {allSelected ? 'Clear Selection' : 'Select All'}
              </button>

              <button
                type="button"
                disabled={loading || totalFolders === 0}
                onClick={() => handleExpandCollapseAll(true)}
                className="rounded-lg border border-[#273042] px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                Expand All
              </button>

              <button
                type="button"
                disabled={loading || totalFolders === 0}
                onClick={() => handleExpandCollapseAll(false)}
                className="rounded-lg border border-[#273042] px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                Collapse
              </button>
            </div>
          </div>

          <div className="max-h-[460px] divide-y divide-[#1F2633]/70 overflow-y-auto">
            {loading ? (
              <div className="space-y-2.5 p-5">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="h-8 rounded bg-[#1A202D]" />
                ))}
              </div>
            ) : filteredTree.length === 0 ? (
              <div className="px-6 py-10 text-center text-xs text-slate-500">
                {tree.length === 0
                  ? 'No extracted workspace files are present for this job.'
                  : 'No files or folders match the current filter.'}
              </div>
            ) : (
              <FileTreeRows
                nodes={filteredTree}
                openDirs={openDirs}
                forceExpand={filterText.trim().length > 0}
                selectedFiles={selectedFiles}
                folderStats={folderStats}
                busy={busyDownloading}
                onToggleDir={handleToggleDir}
                onToggleFile={handleToggleFile}
                onToggleFolderSelection={handleToggleFolderSelection}
                onDownloadFile={handleDownloadFile}
                onDownloadFolder={handleDownloadFolder}
              />
            )}
          </div>
        </section>
      )}

      {/* 2. Stored Project Manifest Artifacts & Reports (/api/projects/:projectId) */}
      {ready && manifest && (manifest.artifacts.length > 0 || manifest.reports.length > 0) && (
        <section className="overflow-hidden rounded-xl border border-[#1F2633] bg-[#12161F]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2633] px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Persisted Project Artifacts & Reports
              </h2>
              <p className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-400">
                Driver: {manifest.storage_driver.toUpperCase()} · SHA-256:{' '}
                {manifest.sha256.slice(0, 12)}…
                {manifest.has_android_studio_project ? ' · Android Studio Gradle Project Included' : ''}
              </p>
            </div>
          </div>

          <div className="divide-y divide-[#1F2633]/70">
            {manifest.artifacts.map((artifact) => (
              <div
                key={artifact.key}
                className="flex items-center justify-between gap-4 px-5 py-3 transition-colors hover:bg-[#171C28]"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-medium text-white">
                    {artifact.name}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Stored Artifact · {artifact.category} · {artifact.contentType}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-4">
                  <span className="font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                    {formatBytes(artifact.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    disabled={busyDownloading}
                    onClick={() =>
                      handleDownloadArtifact(
                        artifact.name,
                        artifact.sizeBytes,
                        artifact.contentType
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </button>
                </div>
              </div>
            ))}

            {manifest.reports.map((report) => (
              <div
                key={report.key}
                className="flex items-center justify-between gap-4 px-5 py-3 transition-colors hover:bg-[#171C28]"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-medium text-white">
                    {report.name}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Persisted Reconstruction Report
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-4">
                  <span className="font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                    {formatBytes(report.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    disabled={busyDownloading}
                    onClick={() => handleDownloadArtifact(report.name, report.sizeBytes)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. Category Export Bundles (.zip) */}
      <div className="overflow-hidden rounded-xl border border-[#1F2633] bg-[#12161F]">
        <div className="border-b border-[#1F2633] px-6 py-4">
          <h2 className="text-sm font-semibold text-white">Category Export Bundles (.zip)</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Stream pre-grouped workspace archives with original package paths intact.
          </p>
        </div>

        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[#1F2633] text-slate-500">
              <th className="px-6 py-3.5 font-medium">Archive Bundle</th>
              <th className="px-4 py-3.5 text-right font-medium">Files</th>
              <th className="px-6 py-3.5 text-right font-medium">Export</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1F2633]">
            {EXPORT_CATEGORIES.map((cat) => {
              const count = counts[cat.key] ?? 0;
              const disabled = !ready || loading || count === 0 || busyDownloading;
              return (
                <tr key={cat.key} className="transition-colors hover:bg-[#171C28]">
                  <td className="px-6 py-4">
                    <div className="text-sm font-semibold text-white">{cat.title}</div>
                    <div className="mt-0.5 text-xs text-slate-400">{cat.description}</div>
                  </td>
                  <td className="px-4 py-4 text-right font-mono text-xs tabular-nums text-slate-300">
                    {loading ? '…' : count.toLocaleString()}
                  </td>
                  <td className="px-6 py-4 text-right">
                    {disabled && !busyDownloading ? (
                      <span className="text-xs text-slate-600">
                        {ready && !loading ? 'None' : 'Pending'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => handleDownloadCategory(cat.key)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
