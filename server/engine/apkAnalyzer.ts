import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { logger } from '../logger.ts';
import { safeExtractZip } from '../security.ts';
import type { AnalysisMetrics } from '../../src/types.ts';
import { inspectResourcesArsc } from './arscInspector.ts';
import { decodeBinaryAndroidXml, isBinaryAndroidXml } from './axmlDecoder.ts';
import type { BaseAnalyzer, ProgressCallback } from './base.ts';
import {
  classifyFilePath,
  isUnsupportedBinaryExt,
  type InventoryEntry,
} from './classifier.ts';
import { parseAndReconstructDexFile } from './dexParser.ts';
import { inspectElfBinary } from './elfAnalyzer.ts';
import {
  buildAndroidStudioProject,
  validateAndroidProjectBuild,
} from './androidProjectBuilder.ts';
import { writeReconstructionReport } from './reportGenerator.ts';
import { runApktoolDecode, runJadxDecompile } from './toolchains.ts';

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

function moveOrCopyFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
  try {
    fs.renameSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

export class APKAnalyzer implements BaseAnalyzer {
  readonly name = 'apk';
  readonly supportedFormats = ['Android Package (.apk)'];

  canHandle(filePath: string, detectedFormat: string): boolean {
    if (detectedFormat === 'Corrupted ZIP Archive') return false;
    if (detectedFormat.includes('.aar')) return false;
    return detectedFormat.includes('.apk') || path.extname(filePath).toLowerCase() === '.apk';
  }

  async analyze(
    inputFile: string,
    outputDir: string,
    workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics> {
    const warnings: string[] = [];
    const languages = new Set<string>();
    const libraries = new Set<string>();
    const inventory: InventoryEntry[] = [];
    const kotlinMetadataSources: string[] = [];
    const partiallyRecoveredItems: Array<{ path: string; reason: string }> = [];
    const unrecoverableItems: Array<{ path: string; reason: string }> = [];
    const rawDir = path.join(workDir, 'apk_raw');

    try {
      // 1. Streaming security-hardened archive extraction (ZIP Slip, symlink, bomb, & size limits)
      progress(18, 'Streaming and safely extracting APK archive entries');
      const extractRes = await safeExtractZip(inputFile, rawDir);

      if (extractRes.blockedTraversalCount > 0) {
        warnings.push(
          `Blocked ${extractRes.blockedTraversalCount} unsafe path traversal archive entry/entries during extraction.`
        );
        unrecoverableItems.push({
          path: `<${extractRes.blockedTraversalCount} blocked entry/entries>`,
          reason: 'Blocked by ZIP Slip / path traversal security policy.',
        });
      }

      const allRaw = walkFiles(rawDir);
      let manifestFound = false;
      let xmlDecodedCount = 0;
      const dexTargets: Array<{ rel: string; path: string; size: number }> = [];
      const soTargets: Array<{ rel: string; path: string; size: number }> = [];
      let arscTarget: { rel: string; path: string; size: number } | null = null;
      let kotlinFound = false;

      progress(30, 'Classifying entries, decoding AndroidManifest.xml and resources');

      for (const full of allRaw) {
        const rel = path.relative(rawDir, full).replace(/\\/g, '/');
        const stat = fs.statSync(full);
        const { category, language } = classifyFilePath(rel);
        if (language) languages.add(language);

        // AndroidManifest.xml (built-in decode first; upgraded by APKTool below if it succeeds)
        if (rel === 'AndroidManifest.xml') {
          manifestFound = true;
          const mBuf = fs.readFileSync(full);
          const isBin = isBinaryAndroidXml(mBuf);
          const { decoded, xml } = decodeBinaryAndroidXml(mBuf);
          const dst = path.join(outputDir, 'AndroidManifest.xml');
          fs.writeFileSync(dst, xml, { encoding: 'utf8', mode: 0o644 });
          languages.add('Android XML');
          if (isBin && decoded) {
            xmlDecodedCount++;
            inventory.push({
              sourcePath: rel,
              outputPath: 'AndroidManifest.xml',
              sizeBytes: stat.size,
              category: 'android_manifest',
              status: 'decoded',
              language: 'Android XML',
              note: 'Decoded from compiled Android Binary XML (AXML).',
            });
          } else if (isBin && !decoded) {
            inventory.push({
              sourcePath: rel,
              outputPath: 'AndroidManifest.xml',
              sizeBytes: stat.size,
              category: 'android_manifest',
              status: 'reconstructed_partial',
              language: 'Android XML',
              note: 'Partial built-in AXML decode.',
            });
          } else {
            inventory.push({
              sourcePath: rel,
              outputPath: 'AndroidManifest.xml',
              sizeBytes: stat.size,
              category: 'android_manifest',
              status: 'extracted_verbatim',
              language: 'Android XML',
            });
          }
          continue;
        }

        // DEX bytecode files (preserve under dex/ including multidex classes2.dex, classes3.dex, ...)
        if (/\.dex$/i.test(rel)) {
          const dexDst = path.join(outputDir, 'dex', rel);
          moveOrCopyFile(full, dexDst);
          dexTargets.push({ rel, path: dexDst, size: stat.size });
          continue;
        }

        // Compiled resources.arsc
        if (rel.toLowerCase() === 'resources.arsc') {
          const arscDst = path.join(outputDir, 'resources.arsc');
          moveOrCopyFile(full, arscDst);
          arscTarget = { rel, path: arscDst, size: stat.size };
          continue;
        }

        // Native shared libraries (.so)
        if (/\.so(\.\d+)?$/i.test(rel)) {
          const soDst = path.join(outputDir, rel);
          moveOrCopyFile(full, soDst);
          soTargets.push({ rel, path: soDst, size: stat.size });
          continue;
        }

        // Original Java / Kotlin source files if packaged directly in APK
        if (category === 'java_source' || category === 'kotlin_source') {
          const srcDst = path.join(outputDir, 'original_sources', rel);
          moveOrCopyFile(full, srcDst);
          inventory.push({
            sourcePath: rel,
            outputPath: `original_sources/${rel}`,
            sizeBytes: stat.size,
            category,
            status: 'extracted_verbatim',
            language,
            note: 'Original source file packaged inside APK.',
          });
          if (category === 'kotlin_source') {
            kotlinFound = true;
            kotlinMetadataSources.push(`Original Kotlin source packaged in APK: \`${rel}\``);
          }
          continue;
        }

        // Standard APK trees: res/, assets/, META-INF/, kotlin/
        if (
          rel.startsWith('res/') ||
          rel.startsWith('assets/') ||
          rel.startsWith('META-INF/') ||
          rel.startsWith('kotlin/')
        ) {
          const dst = path.join(outputDir, rel);
          if (rel.toLowerCase().endsWith('.xml') && stat.size <= 16 * 1024 * 1024) {
            const buf = fs.readFileSync(full);
            fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
            if (isBinaryAndroidXml(buf)) {
              const res = decodeBinaryAndroidXml(buf);
              fs.writeFileSync(dst, res.xml, { encoding: 'utf8', mode: 0o644 });
              xmlDecodedCount++;
              inventory.push({
                sourcePath: rel,
                outputPath: rel,
                sizeBytes: stat.size,
                category: 'xml',
                status: res.decoded ? 'decoded' : 'reconstructed_partial',
                language: 'Android XML',
                note: res.decoded ? 'Decoded from binary AXML.' : 'Partial binary AXML decode.',
              });
            } else {
              moveOrCopyFile(full, dst);
              inventory.push({
                sourcePath: rel,
                outputPath: rel,
                sizeBytes: stat.size,
                category: 'xml',
                status: 'extracted_verbatim',
                language: 'Android XML',
              });
            }
            languages.add('Android XML');
          } else {
            moveOrCopyFile(full, dst);
            if (category === 'kotlin_metadata') {
              kotlinFound = true;
              kotlinMetadataSources.push(`Kotlin compiler metadata file: \`${rel}\``);
            }
            inventory.push({
              sourcePath: rel,
              outputPath: rel,
              sizeBytes: stat.size,
              category,
              status: 'extracted_verbatim',
              language,
              note: isUnsupportedBinaryExt(rel)
                ? 'Binary asset/resource extracted verbatim.'
                : undefined,
            });
          }
          continue;
        }

        // Preserve all remaining project / config / misc files under other/
        const otherDst = path.join(outputDir, 'other', rel);
        moveOrCopyFile(full, otherDst);
        if (category === 'kotlin_metadata') {
          kotlinFound = true;
          kotlinMetadataSources.push(`Kotlin compiler metadata file: \`${rel}\``);
        }
        const unsupported = category === 'other_or_unsupported' || isUnsupportedBinaryExt(rel);
        inventory.push({
          sourcePath: rel,
          outputPath: `other/${rel}`,
          sizeBytes: stat.size,
          category,
          status: unsupported ? 'unrecoverable' : 'extracted_verbatim',
          language,
          note: unsupported
            ? 'Binary or unrecognized format preserved verbatim under other/; not decompilable to source.'
            : 'Additional archive file preserved verbatim under other/.',
        });
        if (unsupported) {
          unrecoverableItems.push({
            path: rel,
            reason:
              'Unrecognized or compiled binary file; extracted verbatim under other/ without source conversion.',
          });
        }
      }

      if (!manifestFound) {
        warnings.push('AndroidManifest.xml was not found at the root of the APK.');
        unrecoverableItems.push({
          path: 'AndroidManifest.xml',
          reason: 'Missing from APK root directory.',
        });
      }

      // 2. Run APKTool (when installed & no traversal entries blocked) to decode AndroidManifest.xml,
      //    resources.arsc -> res/values/*.xml, layouts, and baksmali Smali tree.
      let resourceDecoderUsed = 'Built-in AXML/ARSC parser';
      let smaliExtractorUsed = 'Built-in format-aware Dalvik decoder';
      let apktoolSucceeded = false;
      let apktoolSmaliCount = 0;
      let apktoolValuesXmlCount = 0;

      if (config.toolchains.apktool.installed) {
        if (extractRes.blockedTraversalCount > 0) {
          warnings.push(
            'Skipped external APKTool invocation because this archive contained blocked path traversal entries; using isolated built-in decoder instead.'
          );
        } else {
          progress(
            42,
            `Decoding manifest, resources.arsc, and Smali with APKTool ${config.toolchains.apktool.version ?? ''}`.trim()
          );
          const atRes = await runApktoolDecode(
            config.toolchains.apktool,
            inputFile,
            outputDir,
            workDir,
            config.analysisTimeoutSec,
            { decodeSmali: dexTargets.length > 0 }
          );
          warnings.push(...atRes.warnings);
          if (atRes.succeeded) {
            apktoolSucceeded = true;
            resourceDecoderUsed = `apktool ${config.toolchains.apktool.version ?? ''}`.trim();
            xmlDecodedCount = Math.max(xmlDecodedCount, atRes.xmlFilesCount);
            apktoolValuesXmlCount = atRes.valuesXmlCount;
            if (atRes.manifestDecoded) {
              const mEntry = inventory.find((e) => e.sourcePath === 'AndroidManifest.xml');
              if (mEntry) {
                mEntry.status = 'decoded';
                mEntry.note = `Decoded with ${resourceDecoderUsed}.`;
              }
            }
            if (atRes.smaliFilesCount > 0) {
              apktoolSmaliCount = atRes.smaliFilesCount;
              smaliExtractorUsed = `${resourceDecoderUsed} (baksmali)`;
            }
            languages.add('Android XML');
          }
        }
      } else {
        warnings.push(
          `APKTool is not installed (${config.toolchains.apktool.reason ?? 'missing'}); decoded binary XML with built-in AXML parser. Install APKTool to rebuild res/values/*.xml from resources.arsc.`
        );
      }

      // Inspect compiled resources.arsc summary (bounded memory)
      if (arscTarget) {
        progress(50, 'Inspecting compiled resources.arsc table');
        const arscReportPath = path.join(outputDir, 'reports', 'resources_arsc_summary.txt');
        const arscSummary = inspectResourcesArsc(arscTarget.path, arscReportPath);
        warnings.push(...arscSummary.warnings);
        if (apktoolSucceeded && apktoolValuesXmlCount > 0) {
          inventory.push({
            sourcePath: arscTarget.rel,
            outputPath: 'resources.arsc',
            sizeBytes: arscTarget.size,
            category: 'resources',
            status: 'decoded',
            language: 'Android Compiled Resource Table',
            note: `Decoded into ${apktoolValuesXmlCount} res/values/*.xml file(s) via ${resourceDecoderUsed}; summary in reports/resources_arsc_summary.txt.`,
          });
        } else {
          inventory.push({
            sourcePath: arscTarget.rel,
            outputPath: 'resources.arsc',
            sizeBytes: arscTarget.size,
            category: 'resources',
            status: arscSummary.valid ? 'analyzed_report_only' : 'unrecoverable',
            language: 'Android Compiled Resource Table',
            note: arscSummary.valid
              ? `${arscSummary.globalStringCount} global strings, ${arscSummary.packages.length} package(s); see reports/resources_arsc_summary.txt`
              : 'Invalid RES_TABLE header.',
          });
          unrecoverableItems.push({
            path: 'resources.arsc',
            reason: apktoolSucceeded
              ? 'Compiled binary resource table contained no rebuildable values/*.xml entries; header summary saved in reports/resources_arsc_summary.txt.'
              : 'Compiled binary resource table; summarized in reports/resources_arsc_summary.txt (install/run APKTool for full values/*.xml decoding).',
          });
        }
      }

      // 3. Run JADX for full Java decompilation (supports single-DEX and multidex APKs)
      let externalDecompilerUsed: string | null = null;
      let totalJava = 0;
      let javaCleanCount = 0;
      let javaPartialCount = 0;
      let totalKotlin = 0;
      let totalSmali = apktoolSmaliCount;
      let totalClasses = 0;
      let totalSimpleBodies = 0;

      if (dexTargets.length > 0) {
        if (config.toolchains.jadx.installed) {
          if (extractRes.blockedTraversalCount > 0) {
            warnings.push(
              'Skipped external JADX invocation because this archive contained blocked path traversal entries; using built-in DEX parser instead.'
            );
          } else {
            progress(
              58,
              `Decompiling ${dexTargets.length} DEX file(s) with JADX ${config.toolchains.jadx.version ?? ''}`.trim()
            );
            const jadxRes = await runJadxDecompile(
              config.toolchains.jadx,
              inputFile,
              outputDir,
              workDir,
              config.analysisTimeoutSec
            );
            warnings.push(...jadxRes.warnings);
            if (jadxRes.succeeded) {
              externalDecompilerUsed = `jadx ${config.toolchains.jadx.version ?? ''}`.trim();
              totalJava = jadxRes.javaFilesTotal;
              javaCleanCount = jadxRes.javaFilesClean;
              javaPartialCount = jadxRes.javaFilesPartial;
              totalKotlin += jadxRes.kotlinFilesTotal;
              for (const p of jadxRes.partialFilePaths) {
                partiallyRecoveredItems.push({
                  path: p,
                  reason:
                    'Decompiled by JADX with warning/bad-code markers; inspect matching .smali for exact instructions.',
                });
              }
            }
          }
        } else {
          warnings.push(
            `JADX is not installed (${config.toolchains.jadx.reason ?? 'missing'}); using built-in structural DEX parser and Smali fallback.`
          );
        }

        // 4. Built-in DEX inspection (always generates header summaries, class counts,
        //    and Kotlin @Metadata signatures; skips Java/Smali overwrite when JADX/APKTool succeeded)
        languages.add('Dalvik Bytecode (DEX)');
        const skipJava = Boolean(externalDecompilerUsed);
        const skipSmali = apktoolSmaliCount > 0;

        for (let i = 0; i < dexTargets.length; i++) {
          const dt = dexTargets[i];
          const label = path.basename(dt.rel);
          const pct = 68 + Math.round(((i + 1) / dexTargets.length) * 12);
          progress(pct, `Inspecting ${label} metadata (${i + 1}/${dexTargets.length})`);
          const summary = parseAndReconstructDexFile(dt.path, label, outputDir, 500, {
            skipJava,
            skipSmali,
          });
          totalClasses += summary.classCount;
          if (!skipJava) {
            totalJava += summary.generatedJavaFiles;
            javaPartialCount += summary.generatedJavaFiles;
          }
          totalKotlin += summary.generatedKotlinFiles;
          if (!skipSmali) totalSmali += summary.generatedSmaliFiles;
          totalSimpleBodies += summary.recoveredSimpleBodies;
          if (summary.kotlinDetected) kotlinFound = true;
          kotlinMetadataSources.push(...summary.kotlinMetadataSources);
          unrecoverableItems.push(...summary.unrecoverableItems);
          warnings.push(...summary.warnings);

          inventory.push({
            sourcePath: dt.rel,
            outputPath: `dex/${dt.rel}`,
            sizeBytes: dt.size,
            category: 'dex_bytecode',
            status: !summary.valid
              ? 'unrecoverable'
              : externalDecompilerUsed && javaPartialCount === 0
                ? 'decoded'
                : 'reconstructed_partial',
            language: 'Dalvik Bytecode (DEX)',
            note: summary.valid
              ? `DEX v${summary.version}: ${summary.classCount} class(es)` +
                (externalDecompilerUsed
                  ? ` (Java decompiled via ${externalDecompilerUsed})`
                  : ` (${summary.generatedJavaFiles} structural Java fallback)`)
              : 'Invalid or skipped DEX file.',
          });
        }

        if (totalJava > 0) {
          languages.add(
            externalDecompilerUsed ? 'Java (JADX Decompiled)' : 'Java (Reconstructed Structure)'
          );
        }
        if (totalSmali > 0) languages.add('Smali');
        if (kotlinFound) {
          languages.add(
            totalKotlin > 0
              ? 'Kotlin (Metadata Detected; Reconstructed Signatures)'
              : 'Kotlin (Compiled to DEX; shown as Java/Smali)'
          );
        }
      } else {
        warnings.push('No classes*.dex bytecode files found inside this APK.');
      }

      // 5. Inspect native .so libraries
      progress(83, 'Inspecting native .so libraries and ELF symbols');
      let nativeReportCount = 0;
      if (soTargets.length > 0) {
        languages.add('Native C/C++ (.so ELF)');
        const inspectCap = Math.min(soTargets.length, 40);
        for (let i = 0; i < soTargets.length; i++) {
          const st = soTargets[i];
          libraries.add(st.rel);
          if (i < inspectCap) {
            const reportOut = path.join(outputDir, 'native_reports', `${st.rel}.analysis.txt`);
            const elfInfo = inspectElfBinary(st.path, reportOut);
            nativeReportCount++;
            for (const dep of elfInfo.neededLibs) libraries.add(dep);
            warnings.push(...elfInfo.warnings);
            inventory.push({
              sourcePath: st.rel,
              outputPath: st.rel,
              sizeBytes: st.size,
              category: 'native_library',
              status: 'analyzed_report_only',
              language: `Native ELF (${elfInfo.architecture})`,
              note: `Static report: native_reports/${st.rel}.analysis.txt (${elfInfo.exportedSymbols.length} exported symbols)`,
            });
            unrecoverableItems.push({
              path: st.rel,
              reason:
                'Compiled native ELF/.so machine code cannot be converted back into original C/C++ source; static inspection report generated.',
            });
          } else {
            inventory.push({
              sourcePath: st.rel,
              outputPath: st.rel,
              sizeBytes: st.size,
              category: 'native_library',
              status: 'skipped',
              language: 'Native C/C++ (.so ELF)',
              note: 'Extracted verbatim; skipped ELF report (40-library inspection cap).',
            });
          }
        }
        if (soTargets.length > inspectCap) {
          warnings.push(
            `Found ${soTargets.length} native libraries; inspected the first ${inspectCap}.`
          );
        }
      }

      // 6. Build structured Android Studio / Gradle project under android_studio_project/
      progress(88, 'Generating Android Studio project layout and Gradle build files');
      const androidProjectReport = buildAndroidStudioProject({
        outputDir,
        archiveFilename: path.basename(inputFile),
        dexCount: dexTargets.length,
        kotlinDetected: kotlinFound,
        hasNativeLibs: soTargets.length > 0,
        unrecoverableCount: unrecoverableItems.length,
      });
      warnings.push(...androidProjectReport.warnings);

      if (process.env.RECODE_ENABLE_GRADLE_VALIDATION === 'true') {
        progress(90, 'Running optional Gradle build validation');
        const validationRes = await validateAndroidProjectBuild(
          outputDir,
          config.toolchains,
          config.analysisTimeoutSec
        );
        androidProjectReport.gradleValidation = validationRes;
        if (validationRes.status === 'skipped') {
          warnings.push(
            `Gradle build validation skipped: ${validationRes.missingPrerequisites.join(' ')}`
          );
        } else if (validationRes.status === 'failed') {
          warnings.push(
            `Gradle build validation failed (${validationRes.errorCount} parsed error(s)); see ${validationRes.logPath}.`
          );
        }
      }

      const notes: string[] = [
        apktoolSucceeded
          ? `AndroidManifest.xml and resources were decoded via ${resourceDecoderUsed} (${xmlDecodedCount} XML file(s), ${apktoolValuesXmlCount} rebuilt res/values/*.xml file(s)).`
          : `AndroidManifest.xml and compiled resource XMLs were decoded via the built-in AXML parser (${xmlDecodedCount} XML file(s)).`,
        externalDecompilerUsed
          ? `Java source files under src/java/ were decompiled from ${dexTargets.length} DEX file(s) using ${externalDecompilerUsed} (${javaCleanCount} clean, ${javaPartialCount} partial with JADX warnings).`
          : `Java files under src/java/ were reconstructed structurally from DEX tables (${totalSimpleBodies} trivial method bodies recovered directly; complex bodies list verified observed calls/strings).`,
        `Smali disassembly (${totalSmali} file(s)) was extracted via ${smaliExtractorUsed} as a complete bytecode-level fallback.`,
        `Generated Android Studio project under android_studio_project/ (${androidProjectReport.verifiedDependencies.length} verified dependency coordinate(s), ${androidProjectReport.unresolvedPackages.length} unresolved external package prefix(es)). See reports/android_project_report.md.`,
        'See RECONSTRUCTION_REPORT.md (and reports/reconstruction_report.json) for toolchain detection and exact lists of recovered, partially recovered, and unrecoverable files.',
      ];
      if (kotlinFound) {
        notes.push(
          totalKotlin > 0
            ? `Kotlin metadata markers were detected (${kotlinMetadataSources.length} indicator(s)). Reconstructed Kotlin structural signatures were emitted under src/kotlin/ alongside decompiled Java/Smali.`
            : 'Kotlin metadata markers were detected in DEX bytecode. Because Kotlin compiles to Dalvik bytecode, recovered code appears in Java/Smali format.'
        );
      }

      progress(93, 'Writing reconstruction report');
      writeReconstructionReport(outputDir, {
        archiveFilename: path.basename(inputFile),
        detectedFormat,
        availableTools: config.availableTools,
        toolchains: config.toolchains,
        externalDecompilerUsed,
        resourceDecoderUsed,
        smaliExtractorUsed,
        inventory,
        reconstructedJavaCount: totalJava,
        reconstructedJavaCleanCount: javaCleanCount,
        reconstructedJavaPartialCount: javaPartialCount,
        reconstructedKotlinCount: totalKotlin,
        reconstructedSmaliCount: totalSmali,
        decodedXmlCount: xmlDecodedCount,
        decodedValuesXmlCount: apktoolValuesXmlCount,
        nativeReportCount,
        totalClassesDiscovered: Math.max(totalClasses, totalJava),
        kotlinMetadataSources: Array.from(new Set(kotlinMetadataSources)),
        partiallyRecoveredItems,
        unrecoverableItems,
        warnings,
        notes,
        androidProjectSummary: {
          projectDir: androidProjectReport.projectDir,
          packageName: androidProjectReport.metadata.packageName,
          javaFiles: androidProjectReport.counts.javaFiles,
          excludedGeneratedJavaFiles: androidProjectReport.counts.excludedGeneratedJavaFiles,
          verifiedDependenciesCount: androidProjectReport.verifiedDependencies.length,
          unresolvedPackagesCount: androidProjectReport.unresolvedPackages.length,
          missingFilesCount: androidProjectReport.missingFiles.length,
          gradleValidationStatus: androidProjectReport.gradleValidation?.status ?? 'not_run',
          gradleValidationErrorCount: androidProjectReport.gradleValidation?.errorCount ?? 0,
        },
      });

      const totalRecovered = walkFiles(outputDir).length;
      logger.info('analyzer.apk_completed', {
        filename: path.basename(inputFile),
        entries: inventory.length,
        dexFiles: dexTargets.length,
        soFiles: soTargets.length,
        classes: Math.max(totalClasses, totalJava),
        javaClean: javaCleanCount,
        javaPartial: javaPartialCount,
        reconstructedKotlin: totalKotlin,
        reconstructedSmali: totalSmali,
        decodedXml: xmlDecodedCount,
        apktoolValuesXml: apktoolValuesXmlCount,
        unrecoverableCount: unrecoverableItems.length,
        externalDecompilerUsed,
        resourceDecoderUsed,
      });

      return {
        detected_format: detectedFormat,
        format_confidence: `Confirmed APK (${dexTargets.length} DEX, ${soTargets.length} native .so, ${inventory.length} entries)`,
        languages_detected: Array.from(languages).sort(),
        recovered_files: totalRecovered,
        class_count: Math.max(totalClasses, totalJava),
        library_count: libraries.size,
        libraries: Array.from(libraries).sort().slice(0, 120),
        warnings,
        security_findings: extractRes.findings,
        reconstruction_notes: notes,
      };
    } finally {
      fs.rmSync(rawDir, { recursive: true, force: true });
    }
  }
}
