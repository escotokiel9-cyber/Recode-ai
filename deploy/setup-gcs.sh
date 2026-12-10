#!/usr/bin/env bash
set -euo pipefail

# Provisions a least-privilege Google Cloud Storage bucket + ADC service account
# for ReCode AI on Cloud Run Gen 2.
#
# Usage:
#   PROJECT_ID=my-gcp-project \
#   BUCKET_NAME=my-recode-ai-storage \
#   APP_ORIGIN=https://recode-ai-xxxxx-as.a.run.app \
#   REGION=asia-southeast1 \
#   bash deploy/setup-gcs.sh

PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID}"
BUCKET_NAME="${BUCKET_NAME:?Set BUCKET_NAME (globally unique lowercase name)}"
APP_ORIGIN="${APP_ORIGIN:?Set APP_ORIGIN (e.g. https://recode-ai-xxxxx-as.a.run.app)}"
REGION="${REGION:-asia-southeast1}"
SA_NAME="${SA_NAME:-recode-ai-runner}"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Setting project: ${PROJECT_ID}"
gcloud config set project "${PROJECT_ID}"

echo "==> Enabling required APIs (Storage, Cloud Run, Artifact Registry, IAM Credentials)"
gcloud services enable \
  storage.googleapis.com \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  iamcredentials.googleapis.com

echo "==> Creating dedicated Cloud Run service account: ${SA_EMAIL}"
if ! gcloud iam service-accounts describe "${SA_EMAIL}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${SA_NAME}" \
    --display-name="ReCode AI Cloud Run Runtime"
fi

echo "==> Creating regional GCS bucket: gs://${BUCKET_NAME} (${REGION})"
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --location="${REGION}" \
    --default-storage-class=STANDARD \
    --uniform-bucket-level-access \
    --public-access-prevention
fi

echo "==> Granting least-privilege bucket IAM (roles/storage.objectAdmin + bucket viewer)"
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin"

# Allows bucket.exists() metadata health checks without granting project-wide bucket listing
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.legacyBucketReader"

echo "==> Granting V4 signed download URL capability (roles/iam.serviceAccountTokenCreator on self)"
gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator"

echo "==> Applying CORS policy for origin: ${APP_ORIGIN}"
TMP_CORS="$(mktemp)"
trap 'rm -f "${TMP_CORS}"' EXIT
sed "s|https://REPLACE_WITH_YOUR_CLOUD_RUN_URL|${APP_ORIGIN}|g" "${SCRIPT_DIR}/gcs-cors.json" > "${TMP_CORS}"
gcloud storage buckets update "gs://${BUCKET_NAME}" --cors-file="${TMP_CORS}"

echo "==> Applying lifecycle policy (auto-expire abandoned uploads & temp objects)"
gcloud storage buckets update "gs://${BUCKET_NAME}" --lifecycle-file="${SCRIPT_DIR}/gcs-lifecycle.json"

echo ""
echo "Done. GCS bucket gs://${BUCKET_NAME} is ready for ADC with ${SA_EMAIL}."
echo "Next: deploy the Docker image to Cloud Run Gen 2 with:"
echo "  RECODE_STORAGE_DRIVER=gcs"
echo "  RECODE_GCS_BUCKET=${BUCKET_NAME}"
echo "  RECODE_GCS_PREFIX=recode-ai"
echo "  RECODE_REQUIRE_PERSISTENT_STORAGE=true"
echo "  RECODE_MAX_UPLOAD_MB=2048"
