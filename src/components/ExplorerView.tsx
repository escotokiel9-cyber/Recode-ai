import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  Download,
  FileCode,
  Folder,
  FolderOpen,
  Search,
  MessageSquareCode,
  AlertTriangle,
  X,
} from 'lucide-react';
import {
  fetchFileContent,
  fetchFileTree,
  requestAIExplain,
  searchWorkspace,
} from '../api.ts';
import type {
  AIExplainResponse,
  FileContentResponse,
  FileNode,
  JobRecord,
  NavSection,
  SearchMatch,
} from '../types.ts';
import { formatBytes } from '../utils/format.ts';
import { highlightLine } from '../utils/syntaxHighlight.tsx';

interface ExplorerViewProps {
  activeJob: JobRecord | null;
  onNavigate: (section: NavSection) => void;
}

interface TreeBranchProps {
  nodes: FileNode[];
  selectedPath: string | null;
  openDirs: Record<string, boolean>;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
  depth?: number;
}

const TreeBranch: React.FC<TreeBranchProps> = ({
  nodes,
  selectedPath,
  openDirs,
  onToggleDir,
  onSelectFile,
  depth = 0,
}) => {
  return (
    <ul className="space-y-0.5">
      {nodes.map((node) => {
        const padLeft = 8 + depth * 14;
        if (node.is_dir) {
          const isOpen = Boolean(openDirs[node.path]);
          return (
            <li key={node.path}>
              <button
                type="button"
                onClick={() => onToggleDir(node.path)}
                style={{ paddingLeft: `${padLeft}px` }}
                className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs text-slate-300 transition-colors hover:bg-[#171C28] hover:text-white"
              >
                {isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                )}
                {isOpen ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-blue-400/80" />
                )}
                <span className="truncate">{node.name}</span>
              </button>
              {isOpen && node.children && node.children.length > 0 && (
                <TreeBranch
                  nodes={node.children}
                  selectedPath={selectedPath}
                  openDirs={openDirs}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                  depth={depth + 1}
                />
              )}
            </li>
          );
        }

        const active = selectedPath === node.path;
        return (
          <li key={node.path}>
            <button
              type="button"
              onClick={() => onSelectFile(node.path)}
              style={{ paddingLeft: `${padLeft + 18}px` }}
              className={`flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left font-mono text-[11px] transition-colors ${
                active
                  ? 'bg-blue-600/20 text-blue-300'
                  : 'text-slate-400 hover:bg-[#171C28] hover:text-slate-200'
              }`}
            >
              <FileCode className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">{node.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
};

function findFirstReadableFile(nodes: FileNode[]): string | null {
  for (const n of nodes) {
    if (!n.is_dir && /\.(xml|java|kt|smali|txt|json|md|c|cpp|h|py|js|ts)$/i.test(n.name)) {
      return n.path;
    }
  }
  for (const n of nodes) {
    if (n.is_dir && n.children) {
      const found = findFirstReadableFile(n.children);
      if (found) return found;
    }
  }
  return null;
}

export const ExplorerView: React.FC<ExplorerViewProps> = ({ activeJob, onNavigate }) => {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState(false);

  const [selectedFile, setSelectedFile] = useState<FileContentResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [highlightLineNum, setHighlightLineNum] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [searchRan, setSearchRan] = useState(false);

  const [aiOpen, setAiOpen] = useState(true);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<AIExplainResponse | null>(null);
  const [question, setQuestion] = useState('');

  useEffect(() => {
    if (!activeJob) {
      setTree([]);
      setSelectedFile(null);
      return;
    }
    let cancelled = false;
    setTreeLoading(true);
    setMatches([]);
    setSearchRan(false);
    setAiResult(null);
    setAiError(null);

    fetchFileTree(activeJob.job_id)
      .then((nodes) => {
        if (cancelled) return;
        setTree(nodes);
        const initialOpen: Record<string, boolean> = {};
        for (const n of nodes) {
          if (n.is_dir && (n.name === 'src' || n.name === 'native_reports' || n.name === 'extracted')) {
            initialOpen[n.path] = true;
          }
        }
        setOpenDirs(initialOpen);
        const first = findFirstReadableFile(nodes);
        if (first) {
          openFile(first, null, activeJob.job_id);
        } else {
          setSelectedFile(null);
        }
      })
      .catch(() => {
        if (!cancelled) setTree([]);
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeJob?.job_id, activeJob?.stage]);

  const openFile = async (relPath: string, lineNum: number | null = null, overrideJobId?: string) => {
    const jobId = overrideJobId ?? activeJob?.job_id;
    if (!jobId) return;
    setFileLoading(true);
    setFileError(null);
    setHighlightLineNum(lineNum);
    try {
      const data = await fetchFileContent(jobId, relPath);
      setSelectedFile(data);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Unable to load file.');
    } finally {
      setFileLoading(false);
    }
  };

  const handleToggleDir = (dirPath: string) => {
    setOpenDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeJob || !searchQuery.trim()) return;
    setSearching(true);
    setSearchRan(true);
    try {
      const res = await searchWorkspace(activeJob.job_id, searchQuery.trim());
      setMatches(res);
    } finally {
      setSearching(false);
    }
  };

  const handleCopy = async () => {
    if (!selectedFile) return;
    await navigator.clipboard.writeText(selectedFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const runAI = async (mode: 'explain_file' | 'architecture' | 'report' | 'question') => {
    if (!activeJob || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    setAiOpen(true);
    try {
      const res = await requestAIExplain({
        job_id: activeJob.job_id,
        mode,
        file_path: selectedFile?.path,
        question: mode === 'question' ? question.trim() : undefined,
      });
      setAiResult(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI explanation request failed.');
    } finally {
      setAiLoading(false);
    }
  };

  const codeLines = useMemo(() => {
    if (!selectedFile) return [];
    return selectedFile.content.split('\n');
  }, [selectedFile]);

  if (!activeJob) {
    return (
      <div className="mx-auto max-w-3xl rounded-xl border border-[#1F2633] bg-[#12161F] px-8 py-14 text-center">
        <h2 className="text-base font-semibold text-white">No Workspace Selected</h2>
        <p className="mt-1.5 text-sm text-slate-400">
          Upload and analyze a software package to browse recovered folders, search code, and ask
          the AI assistant.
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

  return (
    <div className="grid h-[calc(100vh-7.25rem)] min-h-[540px] grid-cols-12 gap-4">
      {/* Left Pane: Search + File Tree */}
      <aside className="col-span-12 flex flex-col overflow-hidden rounded-xl border border-[#1F2633] bg-[#12161F] lg:col-span-3">
        <form onSubmit={handleSearch} className="border-b border-[#1F2633] p-3">
          <div className="flex items-center gap-2 rounded-lg border border-[#273042] bg-[#090B10] px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search classes, methods, strings…"
              className="w-full bg-transparent text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setSearchQuery('');
                  setMatches([]);
                  setSearchRan(false);
                }}
                className="text-slate-500 hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </form>

        {searchRan && (
          <div className="max-h-56 overflow-y-auto border-b border-[#1F2633] bg-[#0E1117] p-2">
            <div className="flex items-center justify-between px-2 py-1 text-[11px] text-slate-500">
              <span className="tabular-nums">
                {searching ? 'Searching…' : `${matches.length} match(es)`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setMatches([]);
                  setSearchRan(false);
                }}
                className="text-blue-400 hover:text-blue-300"
              >
                Close
              </button>
            </div>
            {!searching && matches.length === 0 && (
              <p className="px-2 py-2 text-xs text-slate-500">No matches found.</p>
            )}
            <ul className="space-y-0.5">
              {matches.map((m, idx) => (
                <li key={`${m.path}-${m.line_number}-${idx}`}>
                  <button
                    type="button"
                    onClick={() => openFile(m.path, m.line_number > 0 ? m.line_number : null)}
                    className="block w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[#171C28]"
                  >
                    <div className="truncate font-mono text-[10px] text-blue-400">
                      {m.path}
                      {m.line_number > 0 ? `:${m.line_number}` : ''} · {m.match_type}
                    </div>
                    <div className="truncate font-mono text-[10px] text-slate-400">
                      {m.line_preview}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-2">
          {treeLoading ? (
            <div className="space-y-2 p-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="h-5 rounded bg-[#1A202D]" />
              ))}
            </div>
          ) : tree.length === 0 ? (
            <p className="p-4 text-xs text-slate-500">
              No extracted files available yet for this job.
            </p>
          ) : (
            <TreeBranch
              nodes={tree}
              selectedPath={selectedFile?.path ?? null}
              openDirs={openDirs}
              onToggleDir={handleToggleDir}
              onSelectFile={(p) => openFile(p, null)}
            />
          )}
        </div>
      </aside>

      {/* Center Pane: Code Viewer */}
      <section
        className={`col-span-12 flex flex-col overflow-hidden rounded-xl border border-[#1F2633] bg-[#0B0E14] ${
          aiOpen ? 'lg:col-span-6' : 'lg:col-span-9'
        }`}
      >
        {selectedFile ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2633] bg-[#12161F] px-4 py-2.5">
              <div className="min-w-0">
                <div className="truncate font-mono text-xs font-medium text-white">
                  {selectedFile.path}
                </div>
                <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                  {selectedFile.language} · {formatBytes(selectedFile.size)}
                  {selectedFile.reconstructed ? ' · Reconstructed from bytecode' : ''}
                  {selectedFile.truncated ? ' · Preview truncated at 512 KB' : ''}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:border-blue-500 hover:text-white whitespace-nowrap"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
                <a
                  href={`/api/jobs/${encodeURIComponent(activeJob.job_id)}/file/download?path=${encodeURIComponent(selectedFile.path)}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#273042] px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:border-blue-500 hover:text-white whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                </a>
                <button
                  type="button"
                  onClick={() => setAiOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    aiOpen
                      ? 'bg-blue-600 text-white'
                      : 'border border-[#273042] text-slate-300 hover:border-blue-500 hover:text-white'
                  }`}
                >
                  <MessageSquareCode className="h-3.5 w-3.5" />
                  AI Assistant
                </button>
              </div>
            </div>

            {selectedFile.notice && (
              <div className="border-b border-[#1F2633] bg-[#161B26] px-4 py-2 text-[11px] text-amber-200/90">
                {selectedFile.notice}
              </div>
            )}

            <div className="flex-1 overflow-auto font-mono text-xs leading-6">
              {fileLoading ? (
                <div className="p-6 text-slate-500">Loading file…</div>
              ) : fileError ? (
                <div className="p-6 text-rose-400">{fileError}</div>
              ) : (
                <table className="w-full border-collapse">
                  <tbody>
                    {codeLines.map((line, idx) => {
                      const num = idx + 1;
                      const isHit = highlightLineNum === num;
                      return (
                        <tr
                          key={num}
                          className={isHit ? 'bg-blue-600/20' : 'hover:bg-[#12161F]/70'}
                        >
                          <td className="w-12 select-none border-r border-[#1F2633]/70 px-3 text-right align-top text-[11px] tabular-nums text-slate-600">
                            {num}
                          </td>
                          <td className="whitespace-pre px-4 text-slate-200">
                            {highlightLine(line, selectedFile.language)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-sm text-slate-500">
            <FileCode className="mb-3 h-8 w-8 text-slate-700" />
            Select a file from the tree to inspect recovered source, XML, or native reports.
          </div>
        )}
      </section>

      {/* Right Pane: AI Code Explanation Assistant */}
      {aiOpen && (
        <aside className="col-span-12 flex flex-col overflow-hidden rounded-xl border border-[#1F2633] bg-[#12161F] lg:col-span-3">
          <div className="flex items-center justify-between border-b border-[#1F2633] px-4 py-3">
            <div>
              <h2 className="text-xs font-semibold text-white">AI Code Assistant</h2>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Separates confirmed facts from guesses
              </p>
            </div>
            <button
              type="button"
              aria-label="Close AI panel"
              onClick={() => setAiOpen(false)}
              className="rounded p-1 text-slate-500 hover:bg-[#171C28] hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-2.5 border-b border-[#1F2633] p-3">
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                disabled={!selectedFile || aiLoading}
                onClick={() => runAI('explain_file')}
                className="rounded-md bg-blue-600 px-2 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap"
              >
                Explain
              </button>
              <button
                type="button"
                disabled={aiLoading}
                onClick={() => runAI('architecture')}
                className="rounded-md border border-[#273042] px-2 py-1.5 text-[11px] font-medium text-slate-300 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap"
              >
                Architecture
              </button>
              <button
                type="button"
                disabled={aiLoading}
                onClick={() => runAI('report')}
                className="rounded-md border border-[#273042] px-2 py-1.5 text-[11px] font-medium text-slate-300 transition-colors hover:border-blue-500 hover:text-white disabled:opacity-40 whitespace-nowrap"
              >
                Report
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (question.trim()) runAI('question');
              }}
              className="flex gap-1.5"
            >
              <input
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask about this file or app…"
                className="min-w-0 flex-1 rounded-md border border-[#273042] bg-[#090B10] px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={aiLoading || !question.trim()}
                className="rounded-md border border-[#273042] bg-[#171C28] px-3 py-1.5 text-xs font-medium text-blue-400 transition-colors hover:border-blue-500 disabled:opacity-40 whitespace-nowrap"
              >
                Ask
              </button>
            </form>
          </div>

          <div className="flex-1 overflow-y-auto p-4 text-xs leading-relaxed">
            {aiLoading && (
              <div className="space-y-3">
                <p className="text-blue-400">Analyzing artifact with Gemini…</p>
                <div className="h-3 w-5/6 rounded bg-[#1A202D]" />
                <div className="h-3 w-full rounded bg-[#1A202D]" />
                <div className="h-3 w-3/4 rounded bg-[#1A202D]" />
              </div>
            )}

            {aiError && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-rose-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <span>{aiError}</span>
              </div>
            )}

            {!aiLoading && !aiError && !aiResult && (
              <p className="text-slate-500">
                Choose Explain, Architecture, or Report above to inspect classes, methods, and
                component interactions. Output separates verified static facts from inferences.
              </p>
            )}

            {!aiLoading && aiResult && (
              <div className="space-y-5">
                <div>
                  <div className="text-[11px] font-semibold text-white">Summary</div>
                  <p className="mt-1.5 text-slate-300">{aiResult.summary}</p>
                </div>

                {aiResult.key_functions.length > 0 && (
                  <div className="border-t border-[#1F2633] pt-4">
                    <div className="text-[11px] font-semibold text-blue-400">
                      Key Classes & Functions
                    </div>
                    <ul className="mt-2 space-y-2">
                      {aiResult.key_functions.map((kf, i) => (
                        <li key={i}>
                          <div className="font-mono text-[11px] text-slate-200">{kf.name}</div>
                          <div className="text-[11px] text-slate-400">{kf.role}</div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="border-t border-[#1F2633] pt-4">
                  <div className="text-[11px] font-semibold text-emerald-400">
                    Confirmed Findings
                  </div>
                  <ul className="mt-2 space-y-1.5 text-slate-300">
                    {aiResult.confirmed_findings.length === 0 ? (
                      <li className="text-slate-500">None listed.</li>
                    ) : (
                      aiResult.confirmed_findings.map((item, i) => (
                        <li key={i}>· {item}</li>
                      ))
                    )}
                  </ul>
                </div>

                <div className="border-t border-[#1F2633] pt-4">
                  <div className="text-[11px] font-semibold text-amber-300">
                    Educated Guesses & Inferences
                  </div>
                  <ul className="mt-2 space-y-1.5 text-slate-400">
                    {aiResult.educated_guesses.length === 0 ? (
                      <li className="text-slate-500">None listed.</li>
                    ) : (
                      aiResult.educated_guesses.map((item, i) => (
                        <li key={i}>· {item}</li>
                      ))
                    )}
                  </ul>
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};
