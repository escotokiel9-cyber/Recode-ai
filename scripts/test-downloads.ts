import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';

const BASE_URL = process.env.RECODE_TEST_BASE_URL || 'http://127.0.0.1:3000';
const CHUNK_4MB = 4 * 1024 * 1024;

interface TestResult {
  name: string;
  passed: boolean;
  detail: string;
  ms: number;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<string>): Promise<void> {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail, ms: Date.now() - t0 });
    console.log(`PASS  ${name} — ${detail} (${Date.now() - t0}ms)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail: msg, ms: Date.now() - t0 });
    console.error(`FAIL  ${name} — ${msg} (${Date.now() - t0}ms)`);
  }
}

function createMinimalOneClassDex(): Buffer {
  const buf = Buffer.alloc(280, 0);
  Buffer.from('dex\n035\0', 'ascii').copy(buf, 0);
  buf.writeUInt32LE(280, 32); // file_size
  buf.writeUInt32LE(0x70, 36); // header_size
  buf.writeUInt32LE(0x12345678, 40); // endian_tag

  const stringIdsOff = 112;
  const typeIdsOff = 120;
  const classDefsOff = 128;
  const str0Off = 176;
  const str1Off = 224;

  // String table (2 entries): "Lcom/recode/exporttest/MainActivity;" & "Ljava/lang/Object;"
  buf.writeUInt32LE(2, 56);
  buf.writeUInt32LE(stringIdsOff, 60);
  buf.writeUInt32LE(str0Off, stringIdsOff);
  buf.writeUInt32LE(str1Off, stringIdsOff + 4);

  const s0 = 'Lcom/recode/exporttest/MainActivity;';
  buf[str0Off] = s0.length;
  Buffer.from(s0, 'utf8').copy(buf, str0Off + 1);
  const s1 = 'Ljava/lang/Object;';
  buf[str1Off] = s1.length;
  Buffer.from(s1, 'utf8').copy(buf, str1Off + 1);

  // Type table (2 entries)
  buf.writeUInt32LE(2, 64);
  buf.writeUInt32LE(typeIdsOff, 68);
  buf.writeUInt32LE(0, typeIdsOff);
  buf.writeUInt32LE(1, typeIdsOff + 4);

  // Class defs (1 entry, 32 bytes)
  buf.writeUInt32LE(1, 96);
  buf.writeUInt32LE(classDefsOff, 100);
  buf.writeUInt32LE(0, classDefsOff); // class_idx = 0
  buf.writeUInt32LE(1, classDefsOff + 4); // access_flags = ACC_PUBLIC
  buf.writeUInt32LE(1, classDefsOff + 8); // superclass_idx = 1

  return buf;
}

async function createSyntheticApkForExport(destPath: string): Promise<void> {
  const zip = new AdmZip();
  zip.addFile(
    'AndroidManifest.xml',
    Buffer.from(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.recode.exporttest">\n' +
        '  <application android:label="ExportTest">\n' +
        '    <activity android:name=".MainActivity" />\n' +
        '  </application>\n' +
        '</manifest>\n',
      'utf8'
    )
  );
  zip.addFile(
    'res/layout/activity_main.xml',
    Buffer.from(
      '<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android" android:layout_width="match_parent" android:layout_height="match_parent" />\n',
      'utf8'
    )
  );
  zip.addFile(
    'res/values/strings.xml',
    Buffer.from('<resources><string name="app_name">ExportTest</string></resources>\n', 'utf8')
  );
  zip.addFile(
    'assets/config/app_config.json',
    Buffer.from(JSON.stringify({ feature: 'download-center', streaming: true }, null, 2), 'utf8')
  );
  zip.addFile('classes.dex', createMinimalOneClassDex());
  zip.addFile('resources.arsc', Buffer.from([0x02, 0x00, 0x0c, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]));
  zip.writeZip(destPath);
}

async function uploadAndAnalyze(filePath: string, filename: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  const fingerprint = `dltest:${filename}:${data.length}:${Date.now()}`;
  const initRes = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename,
      file_size: data.length,
      chunk_size: CHUNK_4MB,
      authorized: true,
      fingerprint,
    }),
  });
  assert.equal(initRes.status, 200, `upload/init HTTP ${initRes.status}`);
  const init = (await initRes.json()) as {
    upload_id: string;
    total_chunks: number;
    chunk_size: number;
  };

  for (let i = 0; i < init.total_chunks; i++) {
    const start = i * init.chunk_size;
    const end = Math.min(data.length, start + init.chunk_size);
    const slice = data.subarray(start, end);
    const chunkRes = await fetch(
      `${BASE_URL}/api/jobs/upload/chunk?uploadId=${encodeURIComponent(init.upload_id)}&chunkIndex=${i}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(slice),
      }
    );
    assert.equal(chunkRes.status, 200, `chunk ${i} HTTP ${chunkRes.status}`);
  }

  const completeRes = await fetch(`${BASE_URL}/api/jobs/upload/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: init.upload_id }),
  });
  assert.equal(completeRes.status, 201, `upload/complete HTTP ${completeRes.status}`);
  const job = (await completeRes.json()) as { job_id: string };

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const pollRes = await fetch(`${BASE_URL}/api/jobs/${job.job_id}`);
    assert.equal(pollRes.status, 200);
    const current = (await pollRes.json()) as { stage: string; error: string | null };
    if (current.stage === 'completed') return job.job_id;
    if (current.stage === 'failed') {
      throw new Error(`Job ${job.job_id} failed: ${current.error}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for job ${job.job_id}`);
}

interface FileNodeDto {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  children?: FileNodeDto[];
}

function flattenFiles(nodes: FileNodeDto[]): FileNodeDto[] {
  const out: FileNodeDto[] = [];
  const walk = (list: FileNodeDto[]) => {
    for (const n of list) {
      if (n.is_dir && n.children) walk(n.children);
      else if (!n.is_dir) out.push(n);
    }
  };
  walk(nodes);
  return out;
}

async function main(): Promise<void> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'recode-dl-test-'));
  let jobId = '';

  try {
    const apkPath = path.join(tmpDir, 'export_sample.apk');
    await createSyntheticApkForExport(apkPath);
    const apkSha = crypto.createHash('sha256').update(await fsp.readFile(apkPath)).digest('hex');

    jobId = await uploadAndAnalyze(apkPath, 'export_sample.apk');

    // 1. Tree, Summary, and Project Manifest consistency
    let tree: FileNodeDto[] = [];
    let flatFiles: FileNodeDto[] = [];
    await runTest('1. Workspace tree, summary & /api/projects/:id manifest', async () => {
      const [treeRes, sumRes, projRes] = await Promise.all([
        fetch(`${BASE_URL}/api/jobs/${jobId}/tree`),
        fetch(`${BASE_URL}/api/jobs/${jobId}/downloads/summary`),
        fetch(`${BASE_URL}/api/projects/${jobId}`),
      ]);
      assert.equal(treeRes.status, 200);
      assert.equal(sumRes.status, 200);
      assert.equal(projRes.status, 200);

      tree = (await treeRes.json()) as FileNodeDto[];
      const summary = (await sumRes.json()) as Record<string, number>;
      const manifest = (await projRes.json()) as {
        project_id: string;
        has_android_studio_project: boolean;
        artifacts: Array<{ name: string; sizeBytes: number }>;
        reports: Array<{ name: string; sizeBytes: number }>;
      };

      flatFiles = flattenFiles(tree);
      assert.ok(tree.some((n) => n.is_dir && n.name === 'android_studio_project'));
      assert.ok(flatFiles.some((f) => f.path === 'RECONSTRUCTION_REPORT.md'));
      assert.ok(flatFiles.some((f) => f.path === 'assets/config/app_config.json'));
      assert.ok(summary.complete > 0);
      assert.ok(summary.android_project > 0);
      assert.equal(manifest.project_id, jobId);
      assert.equal(manifest.has_android_studio_project, true);
      assert.ok(manifest.artifacts.length > 0, 'Expected original APK artifact in project manifest');
      assert.ok(manifest.reports.length > 0, 'Expected persisted reports in project manifest');

      return `${flatFiles.length} workspace files, android_studio_project present, ${manifest.artifacts.length} artifacts & ${manifest.reports.length} reports`;
    });

    // 2. Individual file downloads (/api/jobs/:jobId/file/download?path=...)
    await runTest('2. Individual file downloads preserve filename and exact content', async () => {
      const targets = [
        {
          path: 'assets/config/app_config.json',
          expectedFilename: 'app_config.json',
          mustContain: '"streaming": true',
        },
        {
          path: 'RECONSTRUCTION_REPORT.md',
          expectedFilename: 'RECONSTRUCTION_REPORT.md',
          mustContain: 'export_sample.apk',
        },
        {
          path: 'android_studio_project/settings.gradle',
          expectedFilename: 'settings.gradle',
          mustContain: 'include',
        },
      ];

      for (const t of targets) {
        const res = await fetch(
          `${BASE_URL}/api/jobs/${jobId}/file/download?path=${encodeURIComponent(t.path)}`
        );
        assert.equal(res.status, 200, `Download ${t.path} returned ${res.status}`);
        const disp = res.headers.get('content-disposition') || '';
        assert.ok(
          disp.includes(t.expectedFilename),
          `Expected Content-Disposition for ${t.expectedFilename}, got: ${disp}`
        );
        const text = await res.text();
        assert.ok(
          text.includes(t.mustContain),
          `Downloaded content of ${t.path} missing "${t.mustContain}"`
        );
      }
      return `Downloaded & verified ${targets.length} individual files`;
    });

    // 3. Selected files & folders ZIP streaming (POST /api/jobs/:jobId/downloads/selected)
    await runTest('3. Selected files & folders export preserves directory structure', async () => {
      const res = await fetch(`${BASE_URL}/api/jobs/${jobId}/downloads/selected`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: [
            'android_studio_project',
            'assets/config/app_config.json',
            'RECONSTRUCTION_REPORT.md',
          ],
        }),
      });
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('application/zip'));
      const disp = res.headers.get('content-disposition') || '';
      assert.ok(disp.includes('export_sample_selected.zip'), `Unexpected disposition: ${disp}`);

      const buf = Buffer.from(await res.arrayBuffer());
      const zip = new AdmZip(buf);
      const entryNames = zip.getEntries().map((e) => e.entryName);

      assert.ok(entryNames.includes('android_studio_project/settings.gradle'));
      assert.ok(entryNames.includes('android_studio_project/app/build.gradle'));
      assert.ok(entryNames.includes('assets/config/app_config.json'));
      assert.ok(entryNames.includes('RECONSTRUCTION_REPORT.md'));
      // Verify unselected files are NOT included
      assert.ok(!entryNames.includes('classes.dex'), 'Unselected classes.dex must not appear');
      assert.ok(
        !entryNames.includes('resources.arsc'),
        'Unselected resources.arsc must not appear'
      );

      // Verify validation & traversal errors return clean JSON errors
      const emptyRes = await fetch(`${BASE_URL}/api/jobs/${jobId}/downloads/selected`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [] }),
      });
      assert.equal(emptyRes.status, 400);
      const emptyErr = (await emptyRes.json()) as { error?: string };
      assert.ok(emptyErr.error);

      const travRes = await fetch(`${BASE_URL}/api/jobs/${jobId}/downloads/selected`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['../../etc/passwd'] }),
      });
      assert.equal(travRes.status, 403);
      const travErr = (await travRes.json()) as { error?: string };
      assert.ok(travErr.error?.toLowerCase().includes('traversal'));

      return `${entryNames.length} entries in selected ZIP with exact folders; empty=400, traversal=403`;
    });

    // 4. Complete Project ZIP (/api/jobs/:jobId/downloads/complete)
    await runTest('4. Complete Project ZIP includes Android Studio project, sources, resources & reports', async () => {
      const res = await fetch(`${BASE_URL}/api/jobs/${jobId}/downloads/complete`);
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('application/zip'));
      const disp = res.headers.get('content-disposition') || '';
      assert.ok(disp.includes('export_sample_complete.zip'));

      const buf = Buffer.from(await res.arrayBuffer());
      const zip = new AdmZip(buf);
      const names = new Set(zip.getEntries().map((e) => e.entryName));

      assert.ok(names.has('android_studio_project/settings.gradle'));
      assert.ok(names.has('android_studio_project/build.gradle'));
      assert.ok(names.has('android_studio_project/app/build.gradle'));
      assert.ok(names.has('AndroidManifest.xml'));
      assert.ok(names.has('res/layout/activity_main.xml'));
      assert.ok(names.has('assets/config/app_config.json'));
      assert.ok(names.has('RECONSTRUCTION_REPORT.md'));
      assert.ok(names.has('reports/android_project_report.json'));
      assert.ok(
        [...names].some((n) => n.startsWith('src/') || n.startsWith('smali/')),
        'Complete ZIP should contain reconstructed source or smali directory'
      );

      return `${names.size} entries verified (Gradle project + manifest + res + assets + reports)`;
    });

    // 5. Project Artifact Endpoint (/api/projects/:projectId/artifacts/:name)
    await runTest('5. Persisted project artifact & report endpoints stream exact bytes', async () => {
      const projRes = await fetch(`${BASE_URL}/api/projects/${jobId}`);
      assert.equal(projRes.status, 200);
      const manifest = (await projRes.json()) as {
        artifacts: Array<{ name: string; sizeBytes: number }>;
        reports: Array<{ name: string; sizeBytes: number }>;
      };

      const origArtifact = manifest.artifacts.find((a) => a.name === 'export_sample.apk');
      assert.ok(origArtifact, 'Original APK artifact missing from manifest');

      const artRes = await fetch(
        `${BASE_URL}/api/projects/${jobId}/artifacts/${encodeURIComponent(origArtifact.name)}`
      );
      assert.equal(artRes.status, 200);
      assert.equal(artRes.headers.get('accept-ranges'), 'bytes');
      const artBuf = Buffer.from(await artRes.arrayBuffer());
      const dlSha = crypto.createHash('sha256').update(artBuf).digest('hex');
      assert.equal(dlSha, apkSha, 'Artifact download SHA-256 mismatch');

      const reportEntry = manifest.reports.find((r) => r.name === 'RECONSTRUCTION_REPORT.md');
      assert.ok(reportEntry, 'RECONSTRUCTION_REPORT.md missing from manifest.reports');
      const repRes = await fetch(
        `${BASE_URL}/api/projects/${jobId}/artifacts/${encodeURIComponent(reportEntry.name)}`
      );
      assert.equal(repRes.status, 200);
      const repText = await repRes.text();
      assert.ok(repText.includes('export_sample.apk'));

      return `Original artifact (${artBuf.length}B SHA-256 exact) + persisted report verified`;
    });
  } finally {
    if (jobId) {
      await fetch(`${BASE_URL}/api/projects/${jobId}`, { method: 'DELETE' }).catch(() => {});
      await fetch(`${BASE_URL}/api/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nDOWNLOADS SUMMARY: ${passed} PASS, ${failed} FAIL (${results.length} total)`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unhandled error in Download Center tests:', err);
  process.exit(1);
});
