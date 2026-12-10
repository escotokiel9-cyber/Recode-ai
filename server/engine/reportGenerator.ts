import fs from 'node:fs';
import path from 'node:path';
import {
  CATEGORY_LABELS,
  type ArchiveFileCategory,
  type InventoryEntry,
  type RecoveryStatus,
} from './classifier.ts';
import type { ToolchainStatus } from './toolchains.ts';

export interface ReconstructionReportInput {
  archiveFilename: string;
  detectedFormat: string;
  availableTools: string[];
  toolchains?: ToolchainStatus;
  externalDecompilerUsed: string | null;
  resourceDecoderUsed?: string | null;
  smaliExtractorUsed?: string | null;
  inventory: InventoryEntry[];
  reconstructedJavaCount: number;
  reconstructedJavaCleanCount?: number;
  reconstructedJavaPartialCount?: number;
  reconstructedKotlinCount: number;
  reconstructedSmaliCount: number;
  decodedXmlCount: number;
  decodedValuesXmlCount?: number;
  nativeReportCount: number;
  totalClassesDiscovered: number;
  kotlinMetadataSources: string[];
  partiallyRecoveredItems?: Array<{ path: string; reason: string }>;
  unrecoverableItems: Array<{ path: string; reason: string }>;
  warnings: string[];
  notes: string[];
  androidProjectSummary?: {
    projectDir: string;
    packageName: string | null;
    javaFiles: number;
    excludedGeneratedJavaFiles: number;
    verifiedDependenciesCount: number;
    unresolvedPackagesCount: number;
    missingFilesCount: number;
    gradleValidationStatus: 'success' | 'failed' | 'skipped' | 'not_run';
    gradleValidationErrorCount: number;
  };
}

export interface ReconstructionReportSummary {
  markdownPath: string;
  jsonPath: string;
  categoryCounts: Record<ArchiveFileCategory, number>;
  statusCounts: Record<RecoveryStatus, number>;
}

const ALL_CATEGORIES: ArchiveFileCategory[] = [
  'android_manifest',
  'java_source',
  'kotlin_source',
  'kotlin_metadata',
  'xml',
  'resources',
  'assets',
  'native_library',
  'dex_bytecode',
  'jvm_bytecode',
  'smali',
  'build_config',
  'project_source',
  'documentation',
  'signing_metadata',
  'archive_nested',
  'other_or_unsupported',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function writeReconstructionReport(
  outputDir: string,
  input: ReconstructionReportInput
): ReconstructionReportSummary {
  const categoryCounts = {} as Record<ArchiveFileCategory, number>;
  const categoryBytes = {} as Record<ArchiveFileCategory, number>;
  for (const cat of ALL_CATEGORIES) {
    categoryCounts[cat] = 0;
    categoryBytes[cat] = 0;
  }

  const statusCounts: Record<RecoveryStatus, number> = {
    extracted_verbatim: 0,
    decoded: 0,
    reconstructed_partial: 0,
    analyzed_report_only: 0,
    unrecoverable: 0,
    skipped: 0,
  };

  const fullyRecoveredPaths: string[] = [];
  const derivedPartialItems: Array<{ path: string; reason: string }> = [
    ...(input.partiallyRecoveredItems ?? []),
  ];

  for (const item of input.inventory) {
    categoryCounts[item.category] = (categoryCounts[item.category] ?? 0) + 1;
    categoryBytes[item.category] = (categoryBytes[item.category] ?? 0) + item.sizeBytes;
    statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;

    if (item.status === 'extracted_verbatim' || item.status === 'decoded') {
      fullyRecoveredPaths.push(item.outputPath ?? item.sourcePath);
    } else if (item.status === 'reconstructed_partial') {
      derivedPartialItems.push({
        path: item.outputPath ?? item.sourcePath,
        reason: item.note ?? 'Partially reconstructed from compiled bytecode or binary format.',
      });
    }
  }

  const md: string[] = [
    `# ReCode AI Reconstruction Report`,
    '',
    `- **Archive**: \`${input.archiveFilename}\``,
    `- **Detected Format**: ${input.detectedFormat}`,
    `- **Java/DEX Decompiler Used**: ${input.externalDecompilerUsed ?? 'Built-in static DEX/JVM parser (fallback)'}`,
    `- **Resource Decoder Used**: ${input.resourceDecoderUsed ?? 'Built-in AXML/ARSC parser'}`,
    `- **Smali Extractor Used**: ${input.smaliExtractorUsed ?? 'Built-in format-aware Dalvik decoder'}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    '',
    '> **Honesty & Fidelity Notice**: Compiled binaries (DEX, JVM `.class`, `.so` ELF, and `resources.arsc`) cannot be guaranteed to recover exact original author formatting, comments, or local variable names. Files are classified strictly below as **successfully recovered**, **partially recovered**, or **unrecoverable**. Unrecoverable sections are never replaced with fabricated source code.',
    '',
  ];

  if (input.toolchains) {
    const tc = input.toolchains;
    const rows = [
      tc.jadx,
      tc.apktool,
      tc.java,
      tc.javac,
      tc.gradle,
      tc.androidSdk,
      tc.readelf,
      tc.objdump,
    ];
    md.push(
      '## External Toolchain Detection',
      '',
      '| Tool | Status | Version / Details |',
      '| --- | --- | --- |'
    );
    for (const t of rows) {
      const status = t.installed ? 'Installed' : 'Missing';
      const detail = t.installed
        ? t.version || t.path || 'Available'
        : t.reason || 'Not found in PATH';
      md.push(`| \`${t.name}\` | ${status} | ${detail} |`);
    }
    md.push('');
  }

  const javaClean = input.reconstructedJavaCleanCount ?? 0;
  const javaPartial =
    input.reconstructedJavaPartialCount ??
    (input.externalDecompilerUsed ? 0 : input.reconstructedJavaCount);

  md.push(
    '## Recovery Summary',
    '',
    '| Metric | Count |',
    '| --- | ---: |',
    `| Archive entries inspected | ${input.inventory.length.toLocaleString()} |`,
    `| Successfully recovered (verbatim + decoded) | ${(statusCounts.extracted_verbatim + statusCounts.decoded).toLocaleString()} |`,
    `| Partially recovered (bytecode / partial decode) | ${derivedPartialItems.length.toLocaleString()} |`,
    `| Static inspection report only (ELF / ARSC) | ${statusCounts.analyzed_report_only.toLocaleString()} |`,
    `| Unrecoverable / unsupported | ${statusCounts.unrecoverable.toLocaleString()} |`,
    `| Skipped (limits / safety policy) | ${statusCounts.skipped.toLocaleString()} |`,
    `| Classes discovered in bytecode | ${input.totalClassesDiscovered.toLocaleString()} |`,
    `| Java files emitted (\`src/java/\`) | ${input.reconstructedJavaCount.toLocaleString()} (${javaClean.toLocaleString()} clean, ${javaPartial.toLocaleString()} partial) |`,
    `| Kotlin files emitted (\`src/kotlin/\`) | ${input.reconstructedKotlinCount.toLocaleString()} |`,
    `| Smali files emitted (\`smali/\`) | ${input.reconstructedSmaliCount.toLocaleString()} |`,
    `| Decoded XML files | ${input.decodedXmlCount.toLocaleString()} |`,
    ...(input.decodedValuesXmlCount !== undefined
      ? [`| Rebuilt \`res/values/*.xml\` files (APKTool) | ${input.decodedValuesXmlCount.toLocaleString()} |`]
      : []),
    `| Native ELF analysis reports | ${input.nativeReportCount.toLocaleString()} |`,
    '',
    '## Categorized Archive Inventory',
    '',
    '| Category | Files | Total Size |',
    '| --- | ---: | ---: |'
  );

  for (const cat of ALL_CATEGORIES) {
    if (categoryCounts[cat] === 0) continue;
    md.push(
      `| ${CATEGORY_LABELS[cat]} | ${categoryCounts[cat].toLocaleString()} | ${formatBytes(categoryBytes[cat])} |`
    );
  }
  md.push('');

  if (input.androidProjectSummary) {
    const ap = input.androidProjectSummary;
    md.push(
      '## Android Studio Project & Dependencies',
      '',
      `- **Project Directory**: \`${ap.projectDir}/\``,
      `- **Detected Package / Namespace**: ${ap.packageName ? `\`${ap.packageName}\`` : 'Unverified (see `reports/android_project_report.md`)'}`,
      `- **Java Source Files Included**: ${ap.javaFiles.toLocaleString()} (${ap.excludedGeneratedJavaFiles.toLocaleString()} generated \`R\`/\`BuildConfig\` file(s) excluded from \`app/src/main/java/\`)`,
      `- **Verified Maven Dependencies**: ${ap.verifiedDependenciesCount.toLocaleString()} (extracted strictly from real APK metadata)`,
      `- **Unresolved External Package Prefixes**: ${ap.unresolvedPackagesCount.toLocaleString()} (not fabricated in \`app/build.gradle\`)`,
      `- **Missing / Unrecoverable Project Files**: ${ap.missingFilesCount.toLocaleString()}`,
      `- **Gradle Build Validation**: \`${ap.gradleValidationStatus}\`${ap.gradleValidationStatus === 'failed' ? ` (${ap.gradleValidationErrorCount} parsed error(s))` : ''}`,
      `- **Detailed Report**: \`reports/android_project_report.md\` & \`reports/android_project_report.json\``,
      ''
    );
  }

  if (input.kotlinMetadataSources.length > 0) {
    md.push('## Kotlin Metadata & Compilation Indicators', '');
    for (const src of input.kotlinMetadataSources.slice(0, 60)) {
      md.push(`- ${src}`);
    }
    if (input.kotlinMetadataSources.length > 60) {
      md.push(`- *(+${input.kotlinMetadataSources.length - 60} additional Kotlin indicators)*`);
    }
    md.push('');
  }

  md.push('## Successfully Recovered Files', '');
  if (fullyRecoveredPaths.length === 0 && javaClean === 0) {
    md.push('No verbatim source or cleanly decoded files were produced.');
  } else {
    md.push(
      `Recovered **${fullyRecoveredPaths.length.toLocaleString()}** archive file(s) verbatim or cleanly decoded` +
        (javaClean > 0 ? `, plus **${javaClean.toLocaleString()}** cleanly decompiled Java class file(s) under \`src/java/\`.` : '.'),
      ''
    );
    for (const p of fullyRecoveredPaths.slice(0, 80)) {
      md.push(`- \`${p}\``);
    }
    if (fullyRecoveredPaths.length > 80) {
      md.push(`- *(+${fullyRecoveredPaths.length - 80} additional files; see \`reports/reconstruction_report.json\`)*`);
    }
  }
  md.push('');

  md.push('## Partially Recovered Files', '');
  if (derivedPartialItems.length === 0) {
    md.push('No files required partial-only reconstruction.');
  } else {
    md.push(
      `Flagged **${derivedPartialItems.length.toLocaleString()}** partially recovered item(s):`,
      ''
    );
    for (const item of derivedPartialItems.slice(0, 120)) {
      md.push(`- \`${item.path}\` — ${item.reason}`);
    }
    if (derivedPartialItems.length > 120) {
      md.push(`- *(+${derivedPartialItems.length - 120} additional items; see \`reports/reconstruction_report.json\`)*`);
    }
  }
  md.push('');

  md.push('## Unrecoverable, Missing, or Unsupported Files', '');
  if (input.unrecoverableItems.length === 0) {
    md.push('No unrecoverable or unsupported entries were flagged beyond standard bytecode limitations.');
  } else {
    md.push(
      `Flagged **${input.unrecoverableItems.length.toLocaleString()}** item(s) that could not be converted into source code:`,
      ''
    );
    for (const item of input.unrecoverableItems.slice(0, 150)) {
      md.push(`- \`${item.path}\` — ${item.reason}`);
    }
    if (input.unrecoverableItems.length > 150) {
      md.push(`- *(+${input.unrecoverableItems.length - 150} additional items omitted; see \`reports/reconstruction_report.json\`)*`);
    }
  }
  md.push('');

  if (input.warnings.length > 0) {
    md.push('## Analysis Warnings', '');
    for (const w of input.warnings) {
      md.push(`- ${w}`);
    }
    md.push('');
  }

  if (input.notes.length > 0) {
    md.push('## Reconstruction Notes', '');
    for (const n of input.notes) {
      md.push(`- ${n}`);
    }
    md.push('');
  }

  const markdownPath = path.join(outputDir, 'RECONSTRUCTION_REPORT.md');
  fs.writeFileSync(markdownPath, md.join('\n'), { encoding: 'utf8', mode: 0o644 });

  const reportsDir = path.join(outputDir, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o755 });
  const jsonPath = path.join(reportsDir, 'reconstruction_report.json');
  const jsonPayload = {
    archive_filename: input.archiveFilename,
    detected_format: input.detectedFormat,
    generated_at: new Date().toISOString(),
    external_decompiler_used: input.externalDecompilerUsed,
    resource_decoder_used: input.resourceDecoderUsed ?? null,
    smali_extractor_used: input.smaliExtractorUsed ?? null,
    available_tools: input.availableTools,
    toolchains: input.toolchains
      ? {
          jadx: {
            installed: input.toolchains.jadx.installed,
            version: input.toolchains.jadx.version,
            reason: input.toolchains.jadx.reason ?? null,
          },
          apktool: {
            installed: input.toolchains.apktool.installed,
            version: input.toolchains.apktool.version,
            reason: input.toolchains.apktool.reason ?? null,
          },
          java: {
            installed: input.toolchains.java.installed,
            version: input.toolchains.java.version,
            reason: input.toolchains.java.reason ?? null,
          },
          javac: {
            installed: input.toolchains.javac.installed,
            version: input.toolchains.javac.version,
            reason: input.toolchains.javac.reason ?? null,
          },
          gradle: {
            installed: input.toolchains.gradle.installed,
            version: input.toolchains.gradle.version,
            reason: input.toolchains.gradle.reason ?? null,
          },
          android_sdk: {
            installed: input.toolchains.androidSdk.installed,
            version: input.toolchains.androidSdk.version,
            platforms: input.toolchains.androidSdkDetails.platforms,
            build_tools: input.toolchains.androidSdkDetails.buildTools,
            reason: input.toolchains.androidSdk.reason ?? null,
          },
        }
      : null,
    android_project_summary: input.androidProjectSummary ?? null,
    totals: {
      archive_entries: input.inventory.length,
      successfully_recovered: statusCounts.extracted_verbatim + statusCounts.decoded,
      partially_recovered: derivedPartialItems.length,
      unrecoverable: input.unrecoverableItems.length,
      classes_discovered: input.totalClassesDiscovered,
      reconstructed_java_files: input.reconstructedJavaCount,
      reconstructed_java_clean: javaClean,
      reconstructed_java_partial: javaPartial,
      reconstructed_kotlin_files: input.reconstructedKotlinCount,
      reconstructed_smali_files: input.reconstructedSmaliCount,
      decoded_xml_files: input.decodedXmlCount,
      decoded_values_xml_files: input.decodedValuesXmlCount ?? 0,
      native_reports: input.nativeReportCount,
    },
    status_counts: statusCounts,
    category_counts: categoryCounts,
    category_bytes: categoryBytes,
    kotlin_metadata_sources: input.kotlinMetadataSources.slice(0, 500),
    successfully_recovered_sample: fullyRecoveredPaths.slice(0, 500),
    partially_recovered_items: derivedPartialItems.slice(0, 1000),
    unrecoverable_items: input.unrecoverableItems.slice(0, 1000),
    warnings: input.warnings,
    notes: input.notes,
    inventory_sample: input.inventory.slice(0, 1500),
    inventory_truncated: input.inventory.length > 1500,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(jsonPayload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o644,
  });

  return {
    markdownPath,
    jsonPath,
    categoryCounts,
    statusCounts,
  };
}
