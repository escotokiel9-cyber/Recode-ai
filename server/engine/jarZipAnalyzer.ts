import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { logger } from '../logger.ts';
import { safeExtractZip } from '../security.ts';
import type { AnalysisMetrics, SecurityFinding } from '../../src/types.ts';
import { inspectResourcesArsc } from './arscInspector.ts';
import { decodeBinaryAndroidXml, isBinaryAndroidXml } from './axmlDecoder.ts';
import type { BaseAnalyzer, ProgressCallback } from './base.ts';
import {
  classifyFilePath,
  isUnsupportedBinaryExt,
  type InventoryEntry,
} from './classifier.ts';
import { parseJvmClassBuffer } from './classParser.ts';
import { parseAndReconstructDexFile } from './dexParser.ts';
import { inspectElfBinary } from './elfAnalyzer.ts';
import { writeReconstructionReport } from './reportGenerator.ts';

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

export class JarZipAnalyzer implements BaseAnalyzer {
  readonly name = 'jar_zip';
  readonly supportedFormats = [
    'Java Archive (.jar)',
    'Android Library Archive (.aar)',
    'ZIP Archive (.zip)',
  ];

  canHandle(filePath: string, detectedFormat: string): boolean {
    if (detectedFormat === 'Corrupted ZIP Archive') return false;
    const ext = path.extname(filePath).toLowerCase();
    return (
      detectedFormat.includes('.jar') ||
      detectedFormat.includes('.zip') ||
      detectedFormat.includes('.aar') ||
      detectedFormat.includes('.war') ||
      ext === '.jar' ||
      ext === '.zip' ||
      ext === '.war' ||
      ext === '.aar'
    );
  }

  private async inspectNestedArchives(
    parentDir: string,
    outputDir: string,
    workDir: string,
    depth: number,
    state: {
      reconstructedClasses: number;
      reconstructedJavaFiles: number;
      kotlinDetected: boolean;
      kotlinMetadataSources: string[];
      unrecoverableItems: Array<{ path: string; reason: string }>;
      libraries: Set<string>;
      languages: Set<string>;
      warnings: string[];
      securityFindings: SecurityFinding[];
    }
  ): Promise<void> {
    const nested = walkFiles(parentDir).filter((f) => /\.(jar|zip|war|aar)$/i.test(f));
    if (nested.length === 0) return;

    if (depth > config.maxNestingDepth) {
      state.warnings.push(
        `Skipped ${nested.length} nested archive(s) because maximum nesting depth (${config.maxNestingDepth}) was reached.`
      );
      state.securityFindings.push({
        severity: 'warning',
        title: 'Nesting Depth Limit Reached',
        detail: `Stopped recursive archive inspection at depth ${config.maxNestingDepth} (${nested.length} nested archive(s) left unextracted).`,
      });
      for (const n of nested) {
        state.unrecoverableItems.push({
          path: path.basename(n),
          reason: `Nested archive skipped at depth ${depth} (max_nesting_depth=${config.maxNestingDepth}).`,
        });
      }
      return;
    }

    for (const archivePath of nested.slice(0, 15)) {
      const archiveName = path.basename(archivePath);
      if (/\.(jar|aar)$/i.test(archiveName)) {
        state.libraries.add(archiveName);
      }
      const safeFolder = archiveName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const tmpDir = path.join(workDir, `nested_d${depth}_${safeFolder}`);
      try {
        const nRes = await safeExtractZip(archivePath, tmpDir, {
          maxEntries: Math.min(config.maxEntryCount, 1500),
        });
        state.securityFindings.push(...nRes.findings);

        const nFiles = walkFiles(tmpDir);
        const nKotlinMeta = nFiles.filter((f) => /\.(kotlin_module|kotlin_builtins)$/i.test(f));
        for (const km of nKotlinMeta) {
          state.kotlinDetected = true;
          state.kotlinMetadataSources.push(
            `Nested ${archiveName}: \`${path.relative(tmpDir, km).replace(/\\/g, '/')}\``
          );
        }

        const nClasses = nFiles.filter((f) => f.endsWith('.class'));
        const classLimit = Math.min(nClasses.length, 150);
        for (let i = 0; i < classLimit; i++) {
          const cf = nClasses[i];
          const parsed = parseJvmClassBuffer(fs.readFileSync(cf));
          if (!parsed) {
            state.unrecoverableItems.push({
              path: `${archiveName}!/${path.relative(tmpDir, cf).replace(/\\/g, '/')}`,
              reason: 'Could not parse JVM .class constant pool or bytecode header.',
            });
            continue;
          }
          const safeRel = parsed.internalName.replace(/[^a-zA-Z0-9_$/-]/g, '_');
          const outFile = path.join(
            outputDir,
            'src',
            'java',
            archiveName.replace(/\.(jar|zip|war|aar)$/i, ''),
            `${safeRel}.java`
          );
          fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o755 });
          fs.writeFileSync(outFile, parsed.reconstructedJava, { encoding: 'utf8', mode: 0o644 });
          state.reconstructedClasses++;
          state.reconstructedJavaFiles++;
          if (parsed.kotlinDetected) {
            state.kotlinDetected = true;
            state.kotlinMetadataSources.push(
              `Nested ${archiveName}: Kotlin bytecode marker in \`${parsed.internalName.replace(/\//g, '.')}\``
            );
          }
        }
        if (nClasses.length > classLimit) {
          state.warnings.push(
            `Nested archive ${archiveName} contains ${nClasses.length} .class files; reconstructed the first ${classLimit}.`
          );
        }
        if (classLimit > 0) state.languages.add('Java (Reconstructed Structure)');

        await this.inspectNestedArchives(tmpDir, outputDir, workDir, depth + 1, state);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        state.warnings.push(`Skipped nested archive ${archiveName}: ${msg}`);
        state.unrecoverableItems.push({
          path: archiveName,
          reason: `Nested archive extraction failed: ${msg}`,
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

  async analyze(
    inputFile: string,
    outputDir: string,
    workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics> {
    const warnings: string[] = [];
    const securityFindings: SecurityFinding[] = [];
    const languages = new Set<string>();
    const libraries = new Set<string>();
    const inventory: InventoryEntry[] = [];
    const kotlinMetadataSources: string[] = [];
    const unrecoverableItems: Array<{ path: string; reason: string }> = [];

    progress(24, 'Streaming and safely extracting archive contents');
    const extractedRoot = path.join(outputDir, 'extracted');
    const res = await safeExtractZip(inputFile, extractedRoot);
    securityFindings.push(...res.findings);

    if (res.blockedTraversalCount > 0) {
      warnings.push(
        `Blocked ${res.blockedTraversalCount} unsafe path traversal archive entry/entries during extraction.`
      );
      unrecoverableItems.push({
        path: `<${res.blockedTraversalCount} blocked entry/entries>`,
        reason: 'Blocked by ZIP Slip / path traversal security policy.',
      });
    }

    progress(38, 'Classifying extracted project files and decoding binary XML');
    const files = walkFiles(extractedRoot);
    let decodedXmlCount = 0;
    let kotlinDetected = false;
    let originalJavaCount = 0;
    let originalKotlinCount = 0;

    for (const full of files) {
      const rel = path.relative(extractedRoot, full).replace(/\\/g, '/');
      const stat = fs.statSync(full);
      const { category, language } = classifyFilePath(rel);
      if (language) languages.add(language);

      if (category === 'java_source') originalJavaCount++;
      if (category === 'kotlin_source') {
        originalKotlinCount++;
        kotlinDetected = true;
      }
      if (category === 'kotlin_metadata') {
        kotlinDetected = true;
        kotlinMetadataSources.push(`Kotlin compiler metadata file: \`${rel}\``);
      }

      // Decode compiled binary Android XML if present inside ZIP/AAR
      if (
        (category === 'android_manifest' || category === 'xml') &&
        stat.size <= 16 * 1024 * 1024
      ) {
        const fd = fs.openSync(full, 'r');
        const probe = Buffer.alloc(Math.min(8, stat.size));
        try {
          fs.readSync(fd, probe, 0, probe.length, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (isBinaryAndroidXml(probe)) {
          const decoded = decodeBinaryAndroidXml(fs.readFileSync(full));
          fs.writeFileSync(full, decoded.xml, { encoding: 'utf8', mode: 0o644 });
          decodedXmlCount++;
          languages.add('Android XML');
          inventory.push({
            sourcePath: rel,
            outputPath: `extracted/${rel}`,
            sizeBytes: stat.size,
            category,
            status: decoded.decoded ? 'decoded' : 'reconstructed_partial',
            language: 'Android XML',
            note: decoded.decoded ? 'Decoded from binary AXML.' : 'Partial binary AXML decode.',
          });
          continue;
        }
      }

      // Inspect compiled resources.arsc if present
      if (path.basename(rel).toLowerCase() === 'resources.arsc') {
        const arscReport = path.join(outputDir, 'reports', 'resources_arsc_summary.txt');
        const arscSummary = inspectResourcesArsc(full, arscReport);
        warnings.push(...arscSummary.warnings);
        inventory.push({
          sourcePath: rel,
          outputPath: `extracted/${rel}`,
          sizeBytes: stat.size,
          category: 'resources',
          status: arscSummary.valid ? 'analyzed_report_only' : 'unrecoverable',
          language: 'Android Compiled Resource Table',
          note: arscSummary.valid
            ? `${arscSummary.globalStringCount} global strings; see reports/resources_arsc_summary.txt`
            : 'Invalid RES_TABLE header.',
        });
        unrecoverableItems.push({
          path: rel,
          reason:
            'Compiled binary Android resource table; summarized in reports/resources_arsc_summary.txt.',
        });
        continue;
      }

      // Defer detailed status for .class, .dex, .so until analyzed below
      if (category === 'jvm_bytecode' || category === 'dex_bytecode' || category === 'native_library') {
        continue;
      }

      const unsupported = category === 'other_or_unsupported' && isUnsupportedBinaryExt(rel);
      inventory.push({
        sourcePath: rel,
        outputPath: `extracted/${rel}`,
        sizeBytes: stat.size,
        category,
        status: unsupported ? 'unrecoverable' : 'extracted_verbatim',
        language,
      });
      if (unsupported) {
        unrecoverableItems.push({
          path: rel,
          reason: 'Binary or non-source file extracted verbatim without source conversion.',
        });
      }
    }

    // Parse JVM .class bytecode files
    const classFiles = files.filter((f) => f.endsWith('.class'));
    let reconstructedClasses = 0;
    let reconstructedJavaFiles = 0;
    let reconstructedKotlinFiles = 0;
    let reconstructedSmaliFiles = 0;

    if (classFiles.length > 0) {
      progress(52, `Inspecting ${classFiles.length} JVM .class file(s)`);
      const limit = Math.min(classFiles.length, 500);
      if (classFiles.length > limit) {
        warnings.push(
          `Archive contains ${classFiles.length} .class files; reconstructed structural Java for the first ${limit}.`
        );
        unrecoverableItems.push({
          path: `<${classFiles.length - limit} additional .class file(s)>`,
          reason: `Omitted by JVM class emission cap (${limit}).`,
        });
      }
      for (let i = 0; i < classFiles.length; i++) {
        const cf = classFiles[i];
        const rel = path.relative(extractedRoot, cf).replace(/\\/g, '/');
        const size = fs.statSync(cf).size;
        if (i >= limit) {
          inventory.push({
            sourcePath: rel,
            outputPath: `extracted/${rel}`,
            sizeBytes: size,
            category: 'jvm_bytecode',
            status: 'skipped',
            language: 'JVM Bytecode (.class)',
          });
          continue;
        }
        const parsed = parseJvmClassBuffer(fs.readFileSync(cf));
        if (!parsed) {
          inventory.push({
            sourcePath: rel,
            outputPath: `extracted/${rel}`,
            sizeBytes: size,
            category: 'jvm_bytecode',
            status: 'unrecoverable',
            language: 'JVM Bytecode (.class)',
            note: 'Failed to parse classfile constant pool.',
          });
          unrecoverableItems.push({
            path: rel,
            reason: 'Malformed or unsupported JVM .class bytecode file.',
          });
          continue;
        }
        const safeRel = parsed.internalName.replace(/[^a-zA-Z0-9_$/-]/g, '_');
        const outFile = path.join(outputDir, 'src', 'java', `${safeRel}.java`);
        fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o755 });
        fs.writeFileSync(outFile, parsed.reconstructedJava, { encoding: 'utf8', mode: 0o644 });
        reconstructedClasses++;
        reconstructedJavaFiles++;
        if (parsed.kotlinDetected) {
          kotlinDetected = true;
          kotlinMetadataSources.push(
            `JVM classfile Kotlin marker: \`${parsed.internalName.replace(/\//g, '.')}\``
          );
        }
        inventory.push({
          sourcePath: rel,
          outputPath: `src/java/${safeRel}.java`,
          sizeBytes: size,
          category: 'jvm_bytecode',
          status: 'reconstructed_partial',
          language: `JVM Bytecode (${parsed.javaVersion})`,
        });
      }
      if (reconstructedJavaFiles > 0) languages.add('Java (Reconstructed Structure)');
    }

    // Inspect nested .jar/.zip/.war/.aar archives honoring configurable maxNestingDepth
    progress(64, 'Inspecting nested archives within depth limit');
    const nestedState = {
      reconstructedClasses,
      reconstructedJavaFiles,
      kotlinDetected,
      kotlinMetadataSources,
      unrecoverableItems,
      libraries,
      languages,
      warnings,
      securityFindings,
    };
    await this.inspectNestedArchives(extractedRoot, outputDir, workDir, 1, nestedState);
    reconstructedClasses = nestedState.reconstructedClasses;
    reconstructedJavaFiles = nestedState.reconstructedJavaFiles;
    kotlinDetected = nestedState.kotlinDetected;

    // Inspect embedded .dex files
    const dexFiles = files.filter((f) => /\.dex$/i.test(f));
    for (let i = 0; i < dexFiles.length; i++) {
      const df = dexFiles[i];
      const rel = path.relative(extractedRoot, df).replace(/\\/g, '/');
      const size = fs.statSync(df).size;
      if (i >= 8) {
        inventory.push({
          sourcePath: rel,
          outputPath: `extracted/${rel}`,
          sizeBytes: size,
          category: 'dex_bytecode',
          status: 'skipped',
          language: 'Dalvik Bytecode (DEX)',
          note: 'Skipped beyond embedded 8-DEX inspection limit.',
        });
        continue;
      }
      progress(74, `Parsing embedded ${path.basename(df)}`);
      const dSum = parseAndReconstructDexFile(df, path.basename(df), outputDir, 250);
      reconstructedClasses += dSum.classCount;
      reconstructedJavaFiles += dSum.generatedJavaFiles;
      reconstructedKotlinFiles += dSum.generatedKotlinFiles;
      reconstructedSmaliFiles += dSum.generatedSmaliFiles;
      languages.add('Dalvik Bytecode (DEX)');
      if (dSum.generatedJavaFiles > 0) languages.add('Java (Reconstructed Structure)');
      if (dSum.generatedSmaliFiles > 0) languages.add('Smali');
      if (dSum.kotlinDetected) {
        kotlinDetected = true;
        kotlinMetadataSources.push(...dSum.kotlinMetadataSources);
      }
      unrecoverableItems.push(...dSum.unrecoverableItems);
      warnings.push(...dSum.warnings);
      inventory.push({
        sourcePath: rel,
        outputPath: `extracted/${rel}`,
        sizeBytes: size,
        category: 'dex_bytecode',
        status: dSum.valid ? 'reconstructed_partial' : 'unrecoverable',
        language: 'Dalvik Bytecode (DEX)',
        note: dSum.valid
          ? `${dSum.classCount} classes (${dSum.generatedJavaFiles} Java, ${dSum.generatedKotlinFiles} Kotlin, ${dSum.generatedSmaliFiles} Smali)`
          : 'Invalid or skipped DEX file.',
      });
    }

    if (kotlinDetected && originalKotlinCount === 0) {
      languages.add(
        reconstructedKotlinFiles > 0
          ? 'Kotlin (Metadata Detected; Reconstructed Signatures)'
          : 'Kotlin (Compiled Bytecode Metadata Detected)'
      );
    }

    // Inspect embedded native .so libraries
    const soFiles = files.filter((f) => /\.so(\.\d+)?$/i.test(f));
    let nativeReportCount = 0;
    if (soFiles.length > 0) {
      progress(84, `Inspecting ${soFiles.length} embedded native .so file(s)`);
      languages.add('Native C/C++ (.so ELF)');
      for (let i = 0; i < soFiles.length; i++) {
        const so = soFiles[i];
        const rel = path.relative(extractedRoot, so).replace(/\\/g, '/');
        const size = fs.statSync(so).size;
        libraries.add(rel);
        if (i < 25) {
          const reportOut = path.join(outputDir, 'native_reports', `${rel}.analysis.txt`);
          const elfInfo = inspectElfBinary(so, reportOut);
          nativeReportCount++;
          for (const dep of elfInfo.neededLibs) libraries.add(dep);
          warnings.push(...elfInfo.warnings);
          inventory.push({
            sourcePath: rel,
            outputPath: `extracted/${rel}`,
            sizeBytes: size,
            category: 'native_library',
            status: 'analyzed_report_only',
            language: `Native ELF (${elfInfo.architecture})`,
            note: `Static report: native_reports/${rel}.analysis.txt`,
          });
          unrecoverableItems.push({
            path: rel,
            reason:
              'Compiled native ELF/.so machine code cannot be converted back into original C/C++ source; static inspection report generated.',
          });
        } else {
          inventory.push({
            sourcePath: rel,
            outputPath: `extracted/${rel}`,
            sizeBytes: size,
            category: 'native_library',
            status: 'skipped',
            language: 'Native C/C++ (.so ELF)',
          });
        }
      }
    }

    const notes: string[] = [];
    if (originalJavaCount > 0 || originalKotlinCount > 0) {
      notes.push(
        `Extracted ${originalJavaCount} original .java and ${originalKotlinCount} original .kt/.kts source file(s) verbatim under extracted/ preserving folder hierarchy.`
      );
    }
    if (reconstructedJavaFiles > 0 || reconstructedKotlinFiles > 0) {
      notes.push(
        'Reconstructed Java/Kotlin files under src/ are derived strictly from verified JVM .class or DEX bytecode tables without fabricating unrecoverable method bodies.'
      );
    }
    if (decodedXmlCount > 0) {
      notes.push(`Decoded ${decodedXmlCount} compiled Android Binary XML (AXML) file(s).`);
    }
    notes.push(
      'See RECONSTRUCTION_REPORT.md (and reports/reconstruction_report.json) for categorized file counts and unrecoverable items.'
    );

    progress(90, 'Writing reconstruction report');
    writeReconstructionReport(outputDir, {
      archiveFilename: path.basename(inputFile),
      detectedFormat,
      availableTools: config.availableTools,
      toolchains: config.toolchains,
      externalDecompilerUsed: null,
      inventory,
      reconstructedJavaCount: reconstructedJavaFiles,
      reconstructedKotlinCount: reconstructedKotlinFiles,
      reconstructedSmaliCount: reconstructedSmaliFiles,
      decodedXmlCount,
      nativeReportCount,
      totalClassesDiscovered: Math.max(classFiles.length, reconstructedClasses),
      kotlinMetadataSources: Array.from(new Set(kotlinMetadataSources)),
      unrecoverableItems,
      warnings,
      notes,
    });

    const totalRecovered = walkFiles(outputDir).length;
    logger.info('analyzer.archive_completed', {
      filename: path.basename(inputFile),
      format: detectedFormat,
      entries: inventory.length,
      originalJava: originalJavaCount,
      originalKotlin: originalKotlinCount,
      reconstructedJava: reconstructedJavaFiles,
      reconstructedKotlin: reconstructedKotlinFiles,
      decodedXml: decodedXmlCount,
      nativeReports: nativeReportCount,
      unrecoverableCount: unrecoverableItems.length,
    });

    return {
      detected_format: detectedFormat,
      format_confidence: `Confirmed archive (${res.extractedPaths.length} entries)`,
      languages_detected:
        languages.size > 0 ? Array.from(languages).sort() : ['Generic Archive Contents'],
      recovered_files: totalRecovered,
      class_count: Math.max(classFiles.length, reconstructedClasses),
      library_count: libraries.size,
      libraries: Array.from(libraries).sort().slice(0, 120),
      warnings,
      security_findings: securityFindings,
      reconstruction_notes: notes,
    };
  }
}
