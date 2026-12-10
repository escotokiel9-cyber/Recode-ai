# ReCode AI — Cloud Run Gen 2 & Google Cloud Storage Deployment Guide

This guide documents the exact Google Cloud configuration required to run ReCode AI in production on **Cloud Run Gen 2** with **persistent Google Cloud Storage (GCS)** via **Application Default Credentials (ADC)** and persistent baked-in decompiler/build toolchains (`OpenJDK 17`, `JADX 1.5.7`, `APKTool 2.11.1`, `Gradle 8.7`, and `Android SDK API 34`).

No credentials or service account key files are ever stored in the repository or exposed to the frontend.

---

## 1. GCS Bucket, IAM, CORS & Lifecycle Setup

Run the provided provisioning script (or run the `gcloud` commands manually inside `deploy/setup-gcs.sh`):

```bash
PROJECT_ID="your-gcp-project-id" \
BUCKET_NAME="your-unique-recode-ai-bucket" \
APP_ORIGIN="https://your-cloud-run-service-url.run.app" \
REGION="asia-southeast1" \
bash deploy/setup-gcs.sh
```

What this configures:
- **Bucket security:** Regional `STANDARD` bucket with **Uniform bucket-level access** and **Public access prevention** (`enforced`).
- **ADC Service Account:** `recode-ai-runner@<PROJECT_ID>.iam.gserviceaccount.com` attached to Cloud Run (uses GCE/Cloud Run metadata server ADC; zero JSON key files).
- **Bucket IAM (least privilege):**
  - `roles/storage.objectAdmin` on `gs://<BUCKET_NAME>` — read/write/compose/delete objects under `recode-ai/`.
  - `roles/storage.legacyBucketReader` on `gs://<BUCKET_NAME>` — allows `bucket.exists()` in `/api/health/ready` without granting project-wide `storage.buckets.list`.
  - `roles/iam.serviceAccountTokenCreator` (self-binding on `recode-ai-runner`) — required only for optional V4 signed download URLs (`?signed=true`). Streamed downloads with HTTP `Range` (`206`) work even without it.
- **CORS (`deploy/gcs-cors.json`):** Required for browser-to-GCS direct resumable uploads up to 2 GB (`PUT`/`POST`/`OPTIONS`/`GET`/`HEAD`/`DELETE`, headers `Content-Type`, `Content-Range`, `Range`, `Location`, `ETag`).
- **Lifecycle (`deploy/gcs-lifecycle.json`):** Auto-aborts incomplete multipart uploads after 2 days, expires abandoned `recode-ai/uploads/` after 2 days, and expires `recode-ai/tmp/` after 1 day. `projects/`, `metadata/`, and `backups/` are preserved.

### Canonical GCS Object Layout
```text
gs://<BUCKET_NAME>/<RECODE_GCS_PREFIX>/
├── projects/<job_id>/
│   ├── manifest.json
│   ├── original/<filename>
│   ├── artifacts/<category>.zip
│   └── reports/<report>
├── uploads/
│   ├── sessions/<upload_id>/{meta.json, chunk_000000.bin, ...}
│   ├── fingerprints/<sha256>.json
│   └── direct/<upload_id>/<filename>
├── tmp/
│   ├── compose/...
│   └── healthcheck/...
├── backups/
│   ├── projects/<job_id>/<timestamp>_<reason>_manifest.json
│   └── settings/<timestamp>_settings.json
└── metadata/
    ├── projects/index.json
    ├── jobs/<job_id>.json
    └── settings.json
```

---

## 2. Build & Push the Production Docker Image

`Dockerfile` bakes OpenJDK 17 (`java` + `javac`), `JADX 1.5.7`, `APKTool 2.11.1`, `Gradle 8.7`, and `Android SDK (android-34, build-tools;34.0.0)` into `/opt` & `/usr/local`, runs as non-root user `recode` (UID `1001`), uses `tini` for subprocess reaping and `SIGTERM` forwarding, and verifies every toolchain during build.

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-southeast1"
export IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/recode-ai/recode-ai:latest"

gcloud artifacts repositories create recode-ai \
  --repository-format=docker \
  --location="${REGION}" || true

gcloud builds submit --tag "${IMAGE}" --timeout=30m
```

---

## 3. Deploy to Cloud Run Gen 2

Option A — CLI:
```bash
gcloud run deploy recode-ai \
  --image="${IMAGE}" \
  --region="${REGION}" \
  --execution-environment=gen2 \
  --service-account="recode-ai-runner@${PROJECT_ID}.iam.gserviceaccount.com" \
  --cpu=4 \
  --memory=8Gi \
  --timeout=900 \
  --concurrency=20 \
  --no-cpu-throttling \
  --cpu-boost \
  --port=3000 \
  --set-env-vars="NODE_ENV=production,RECODE_STORAGE_DRIVER=gcs,RECODE_GCS_BUCKET=${BUCKET_NAME},RECODE_GCS_PREFIX=recode-ai,RECODE_REQUIRE_PERSISTENT_STORAGE=true,RECODE_MAX_UPLOAD_MB=2048,RECODE_MAX_ARCHIVE_MB=2048,RECODE_MAX_EXTRACTED_MB=8192"
```

Option B — Replace placeholders in `deploy/cloudrun-service.yaml` and run:
```bash
gcloud run services replace deploy/cloudrun-service.yaml --region="${REGION}"
```

> **Note:** After the first deploy, if your Cloud Run URL changed, re-apply CORS with the final `APP_ORIGIN` (`gcloud storage buckets update gs://${BUCKET_NAME} --cors-file=...`).
> **Memory sizing for multi-GB archives:** Direct resumable upload streams up to 2 GB straight from browser to GCS without passing through Cloud Run RAM. However, extracting and decompiling a large APK requires container memory/ephemeral scratch headroom — use `8Gi`–`16Gi` on Cloud Run Gen 2 when analyzing archives >500 MB. GCS is optional when running local-first Android/desktop workflows (used for cloud backups and multi-instance sync), while strict mode (`RECODE_REQUIRE_PERSISTENT_STORAGE=true`) continues to return HTTP `503` if `RECODE_STORAGE_DRIVER=gcs` is requested without a bucket.

---

## 4. Required Environment Variables

| Variable | Production Value | Purpose |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | Enables strict persistence enforcement and static `dist/` serving |
| `RECODE_STORAGE_DRIVER` | `gcs` | Selects `GcsObjectStorage` (uses ADC automatically) |
| `RECODE_GCS_BUCKET` | `<your-bucket>` | Target GCS bucket name (missing/invalid returns HTTP `503`, no fallback) |
| `RECODE_GCS_PREFIX` | `recode-ai` | Optional object key prefix |
| `RECODE_REQUIRE_PERSISTENT_STORAGE` | `true` | Blocks all writes with HTTP `503 PERSISTENT_STORAGE_REQUIRED` if GCS is unconfigured |
| `RECODE_MAX_UPLOAD_MB` | `2048` | Configurable upload limit up to 2 GB (2,048 MiB) |
| `RECODE_MAX_ARCHIVE_MB` | `2048` | Maximum streaming archive size |
| `RECODE_MAX_EXTRACTED_MB` | `8192` | Maximum total extracted output size |
| `GEMINI_API_KEY` | *(Secret Manager)* | Optional server-side AI code explanation key |

*(Never set `RECODE_ALLOW_EPHEMERAL_STORAGE=true` in production unless you explicitly want ephemeral `/tmp` storage.)*

---

## 5. Health Check Endpoints

- **`GET /api/health/live`** — Liveness probe (`200 OK`, zero external calls).
- **`GET /api/health/ready`** — Readiness/startup probe verifying GCS bucket connectivity and reporting toolchain status (`200` when ready; `503` when persistent storage is missing or unreachable). Append `?require_toolchains=true` to also fail readiness if any toolchain (`java`, `javac`, `jadx`, `apktool`, `gradle`, `android_sdk`) is missing.
- **`GET /api/storage/status`** — Detailed storage driver, persistence, direct-resumable capability, and layout report.
- **`POST /api/storage/verify`** — Active round-trip write/read/SHA-256/delete probe under `tmp/healthcheck/`.

---

## 6. Automated Post-Deployment Verification

### Quick full verification (GCS, toolchains, direct resumable upload w/ drop & resume, downloads, 2 GB boundary, security):
```bash
npm run verify:deploy -- --url=https://your-cloud-run-service-url.run.app --large-mb=32
```

### Two-phase restart persistence test (survives Cloud Run revision restart):
```bash
# Phase 1: Upload and analyze a project to GCS, leaving it persisted
npm run verify:deploy -- --url=https://your-cloud-run-service-url.run.app --phase=seed

# Trigger a new Cloud Run revision / cold restart
gcloud run services update recode-ai --region="${REGION}" --update-env-vars="RECODE_RESTART_CHECK=$(date +%s)"

# Phase 2: Confirm job metadata, project manifest, and artifact SHA-256 survive restart, then clean up
npm run verify:deploy -- --url=https://your-cloud-run-service-url.run.app --phase=verify --job-id=<JOB_ID_FROM_PHASE_1> --sha256=<SHA256_FROM_PHASE_1>
```

### Optional in-container GCS ADC check:
```bash
npm run verify:gcs
```
