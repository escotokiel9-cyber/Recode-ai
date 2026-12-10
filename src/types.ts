export type NavSection =
  | 'home'
  | 'upload'
  | 'analysis'
  | 'explorer'
  | 'downloads'
  | 'settings';

export type JobStage =
  | 'queued'
  | 'security_scanning'
  | 'identifying_format'
  | 'extracting_contents'
  | 'decompiling_binaries'
  | 'indexing_workspace'
  | 'completed'
  | 'failed';

export interface SecurityFinding {
  severity: 'info' | 'warning' | 'high';
  title: string;
  detail: string;
}

export interface AnalysisMetrics {
  detected_format: string;
  format_confidence: string;
  languages_detected: string[];
  recovered_files: number;
  class_count: number;
  library_count: number;
  libraries: string[];
  warnings: string[];
  security_findings: SecurityFinding[];
  reconstruction_notes: string[];
}

export interface JobRecord {
  job_id: string;
  filename: string;
  file_size: number;
  sha256: string;
  authorized_attested: boolean;
  stage: JobStage;
  stage_detail: string;
  progress: number;
  eta_seconds: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  metrics: AnalysisMetrics;
}

export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  language?: string;
  reconstructed: boolean;
  children?: FileNode[];
}

export interface FileContentResponse {
  path: string;
  language: string;
  size: number;
  reconstructed: boolean;
  notice: string | null;
  content: string;
  truncated: boolean;
  is_binary: boolean;
}

export interface SearchMatch {
  path: string;
  line_number: number;
  line_preview: string;
  match_type: 'filename' | 'class' | 'method' | 'string';
}

export interface AIKeyFunction {
  name: string;
  role: string;
}

export interface AIExplainResponse {
  mode: string;
  model: string;
  confirmed_findings: string[];
  educated_guesses: string[];
  key_functions: AIKeyFunction[];
  summary: string;
}

export interface RuntimeSettings {
  max_upload_mb: number;
  max_archive_mb?: number;
  max_extracted_mb: number;
  max_entry_count?: number;
  max_single_file_mb?: number;
  max_nesting_depth?: number;
  max_zip_ratio?: number;
  analysis_timeout_sec: number;
  auto_cleanup_hours: number;
  storage_driver?: 'local' | 'gcs';
  storage_persistent?: boolean;
  storage_configured?: boolean;
  storage_fallback_active?: boolean;
  direct_resumable_enabled?: boolean;
  max_configurable_upload_mb?: number;
  ai_available: boolean;
  available_tools: string[];
  toolchains?: {
    jadx: { installed: boolean; version: string | null; reason?: string };
    apktool: { installed: boolean; version: string | null; reason?: string };
    java: { installed: boolean; version: string | null; reason?: string };
    javac?: { installed: boolean; version: string | null; reason?: string };
    gradle?: { installed: boolean; version: string | null; reason?: string };
    android_sdk?: {
      installed: boolean;
      version: string | null;
      platforms?: string[];
      build_tools?: string[];
      sdkmanager_installed?: boolean;
      reason?: string;
    };
  };
}

export interface ProjectArtifactEntry {
  name: string;
  category: string;
  key: string;
  sizeBytes: number;
  contentType: string;
}

export interface ProjectReportEntry {
  name: string;
  key: string;
  sizeBytes: number;
}

export interface ProjectManifestSummary {
  project_id: string;
  job_id: string;
  filename: string;
  file_size: number;
  sha256: string;
  detected_format: string;
  languages_detected: string[];
  class_count: number;
  recovered_files: number;
  library_count: number;
  storage_driver: 'local' | 'gcs';
  persistent: boolean;
  status: 'completed' | 'failed';
  created_at: number;
  completed_at: number;
  updated_at: number;
  original_key: string | null;
  category_counts: Record<string, number>;
  artifacts: ProjectArtifactEntry[];
  reports: ProjectReportEntry[];
  warnings_count: number;
  has_android_studio_project: boolean;
}
