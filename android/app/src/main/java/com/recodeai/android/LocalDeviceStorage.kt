package com.recodeai.android

import android.content.Context
import android.net.Uri
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.ZipFile

/**
 * Local-first Android app-private storage manager.
 *
 * Separation guarantee:
 * - Permanent user data (projects, uploads, extracted, downloads, metadata) lives under
 *   [Context.getFilesDir]/recode/ so Android never auto-evicts user artifacts.
 * - Temporary scratch files and chunk buffers live strictly under [Context.getCacheDir]/recode_tmp/.
 * - The only copy of an important file is NEVER kept solely in cache.
 * - Enforces the 2 GB (2048 MiB) maximum upload limit and [StatFs] available-space headroom
 *   checks before starting uploads, downloads, or local archive inspection.
 */
class LocalDeviceStorage(private val context: Context) {

    val permanentRoot: File = File(context.filesDir, "recode")
    val projectsDir: File = File(permanentRoot, "projects")
    val uploadsDir: File = File(permanentRoot, "uploads")
    val extractedDir: File = File(permanentRoot, "extracted")
    val downloadsDir: File = File(permanentRoot, "downloads")
    val metadataDir: File = File(permanentRoot, "metadata")

    val cacheRoot: File = File(context.cacheDir, "recode_tmp")
    val stagingCacheDir: File = File(cacheRoot, "staging")
    val chunksCacheDir: File = File(cacheRoot, "chunks")

    data class StorageStats(
        val maxUploadMb: Int,
        val maxUploadBytes: Long,
        val availableBytes: Long,
        val totalBytes: Long,
        val headroomBytes: Long,
        val appDataBytes: Long,
        val cacheBytes: Long,
        val permanentRootPath: String,
        val cacheRootPath: String
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("maxUploadMb", maxUploadMb)
            put("maxUploadBytes", maxUploadBytes)
            put("availableBytes", availableBytes)
            put("totalBytes", totalBytes)
            put("headroomBytes", headroomBytes)
            put("appDataBytes", appDataBytes)
            put("cacheBytes", cacheBytes)
            put("permanentRoot", permanentRootPath)
            put("cacheRoot", cacheRootPath)
            put("cloudSyncOptional", true)
        }
    }

    data class SpaceCheckResult(
        val ok: Boolean,
        val reason: String?,
        val availableBytes: Long,
        val requiredBytes: Long,
        val maxUploadBytes: Long
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("ok", ok)
            if (reason != null) put("reason", reason) else put("reason", JSONObject.NULL)
            put("availableBytes", availableBytes)
            put("requiredBytes", requiredBytes)
            put("maxUploadBytes", maxUploadBytes)
        }
    }

    init {
        ensureDirectories()
    }

    fun ensureDirectories() {
        listOf(
            permanentRoot,
            projectsDir,
            uploadsDir,
            extractedDir,
            downloadsDir,
            metadataDir,
            cacheRoot,
            stagingCacheDir,
            chunksCacheDir
        ).forEach { dir ->
            if (!dir.exists()) dir.mkdirs()
        }
    }

    fun getStats(): StorageStats {
        ensureDirectories()
        val statFs = StatFs(permanentRoot.absolutePath)
        return StorageStats(
            maxUploadMb = MAX_UPLOAD_MB,
            maxUploadBytes = MAX_UPLOAD_BYTES,
            availableBytes = statFs.availableBytes,
            totalBytes = statFs.totalBytes,
            headroomBytes = MIN_FREE_HEADROOM_BYTES,
            appDataBytes = directorySizeBytes(permanentRoot),
            cacheBytes = directorySizeBytes(cacheRoot),
            permanentRootPath = permanentRoot.absolutePath,
            cacheRootPath = cacheRoot.absolutePath
        )
    }

    /**
     * Checks both the 2 GB (2048 MiB) upload cap and available device storage with safety headroom
     * before allowing an upload or archive extraction to begin.
     */
    fun checkSpaceForUpload(
        fileSizeBytes: Long,
        estimatedExtractedBytes: Long = 0L
    ): SpaceCheckResult {
        val stats = getStats()
        if (fileSizeBytes < 0L) {
            return SpaceCheckResult(
                ok = false,
                reason = "Invalid file size.",
                availableBytes = stats.availableBytes,
                requiredBytes = 0L,
                maxUploadBytes = MAX_UPLOAD_BYTES
            )
        }
        if (fileSizeBytes > MAX_UPLOAD_BYTES) {
            return SpaceCheckResult(
                ok = false,
                reason = "File exceeds the maximum upload limit of ${MAX_UPLOAD_MB} MB (2 GB).",
                availableBytes = stats.availableBytes,
                requiredBytes = fileSizeBytes,
                maxUploadBytes = MAX_UPLOAD_BYTES
            )
        }
        val extra = if (estimatedExtractedBytes > 0L) estimatedExtractedBytes else 0L
        val required = fileSizeBytes + extra + MIN_FREE_HEADROOM_BYTES
        if (stats.availableBytes < required) {
            val availMb = stats.availableBytes / (1024L * 1024L)
            val reqMb = required / (1024L * 1024L)
            return SpaceCheckResult(
                ok = false,
                reason = "Insufficient device storage: ${availMb} MB available, at least ${reqMb} MB required (including 256 MB safety headroom).",
                availableBytes = stats.availableBytes,
                requiredBytes = required,
                maxUploadBytes = MAX_UPLOAD_BYTES
            )
        }
        return SpaceCheckResult(
            ok = true,
            reason = null,
            availableBytes = stats.availableBytes,
            requiredBytes = required,
            maxUploadBytes = MAX_UPLOAD_BYTES
        )
    }

    /**
     * Streams a SAF content:// URI into permanent app-private storage (`filesDir/recode/uploads/`),
     * staging in cache first and atomically committing so partial transfers never corrupt permanent
     * storage and important files are never stored only in cache.
     */
    fun importUriToPermanentStorage(
        uri: Uri,
        displayName: String,
        expectedSizeBytes: Long
    ): JSONObject {
        val check = checkSpaceForUpload(expectedSizeBytes)
        require(check.ok) { check.reason ?: "Insufficient storage space." }

        val projectId = UUID.randomUUID().toString().replace("-", "").take(12)
        val safeName = sanitizeSegment(displayName).ifEmpty { "package.bin" }
        val tempStage = File(stagingCacheDir, "${projectId}_${safeName}.part")
        val targetDir = File(uploadsDir, projectId).apply { mkdirs() }
        val permanentFile = File(targetDir, safeName)

        val digest = MessageDigest.getInstance("SHA-256")
        var totalWritten = 0L

        try {
            val input = context.contentResolver.openInputStream(uri)
                ?: throw IllegalStateException("Unable to open selected file URI.")
            input.use { src ->
                FileOutputStream(tempStage).use { out ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = src.read(buffer)
                        if (read <= 0) break
                        totalWritten += read
                        if (totalWritten > MAX_UPLOAD_BYTES) {
                            throw IllegalArgumentException(
                                "File exceeds the maximum upload limit of ${MAX_UPLOAD_MB} MB (2 GB)."
                            )
                        }
                        digest.update(buffer, 0, read)
                        out.write(buffer, 0, read)
                    }
                    out.fd.sync()
                }
            }

            // Promote from temp cache to permanent app-private directory
            if (!tempStage.renameTo(permanentFile)) {
                tempStage.copyTo(permanentFile, overwrite = true)
                tempStage.delete()
            }
        } catch (err: Exception) {
            tempStage.delete()
            targetDir.deleteRecursively()
            throw err
        }

        val sha256 = digest.digest().joinToString("") { "%02x".format(it) }
        val inspection = inspectArchiveLocally(permanentFile)
        val projectFolder = File(projectsDir, projectId).apply { mkdirs() }
        val manifest = JSONObject().apply {
            put("project_id", projectId)
            put("filename", safeName)
            put("file_size", totalWritten)
            put("sha256", sha256)
            put("storage_location", "android_private")
            put("permanent_path", permanentFile.absolutePath)
            put("created_at", System.currentTimeMillis())
            put("cloud_synced", false)
            put("local_inspection", inspection)
        }
        File(projectFolder, "manifest.json").writeText(manifest.toString(2))
        return manifest
    }

    /**
     * Lightweight offline-capable ZIP/APK structural inspection (never extracts unsafe paths).
     */
    fun inspectArchiveLocally(file: File): JSONObject {
        val result = JSONObject().apply {
            put("is_zip", false)
            put("is_apk", false)
            put("entry_count", 0)
            put("dex_count", 0)
            put("native_lib_count", 0)
            put("has_manifest", false)
            put("has_resources_arsc", false)
            put("unsafe_entries_detected", 0)
        }
        if (!file.exists() || file.length() < 4L) return result
        return runCatching {
            ZipFile(file).use { zip ->
                var entries = 0
                var dexCount = 0
                var soCount = 0
                var unsafe = 0
                var hasManifest = false
                var hasArsc = false
                val enumEntries = zip.entries()
                while (enumEntries.hasMoreElements()) {
                    val entry = enumEntries.nextElement()
                    entries++
                    val name = entry.name
                    if (name.startsWith("/") || name.contains("..") || name.contains("\\")) {
                        unsafe++
                        continue
                    }
                    when {
                        name == "AndroidManifest.xml" -> hasManifest = true
                        name == "resources.arsc" -> hasArsc = true
                        name.endsWith(".dex", ignoreCase = true) -> dexCount++
                        name.endsWith(".so", ignoreCase = true) -> soCount++
                    }
                }
                result.apply {
                    put("is_zip", true)
                    put("is_apk", hasManifest || dexCount > 0)
                    put("entry_count", entries)
                    put("dex_count", dexCount)
                    put("native_lib_count", soCount)
                    put("has_manifest", hasManifest)
                    put("has_resources_arsc", hasArsc)
                    put("unsafe_entries_detected", unsafe)
                }
            }
        }.getOrDefault(result)
    }

    fun listLocalProjects(): JSONArray {
        ensureDirectories()
        val arr = JSONArray()
        val dirs = projectsDir.listFiles { f -> f.isDirectory } ?: return arr
        dirs.sortedByDescending { it.lastModified() }.forEach { dir ->
            val mf = File(dir, "manifest.json")
            if (mf.isFile) {
                runCatching { JSONObject(mf.readText()) }.getOrNull()?.let { arr.put(it) }
            }
        }
        return arr
    }

    /**
     * Clears ONLY temporary cache files under `cacheDir/recode_tmp/`.
     * Permanent projects, uploads, downloads, extracted files, and metadata are never touched.
     */
    fun clearTemporaryCacheOnly(): JSONObject {
        var removedFiles = 0
        var clearedBytes = 0L
        fun purge(target: File) {
            val children = target.listFiles() ?: return
            for (child in children) {
                if (child.isDirectory) {
                    purge(child)
                    child.delete()
                } else {
                    val len = child.length()
                    if (child.delete()) {
                        removedFiles++
                        clearedBytes += len
                    }
                }
            }
        }
        purge(cacheRoot)
        ensureDirectories()
        return JSONObject().apply {
            put("removedFiles", removedFiles)
            put("clearedBytes", clearedBytes)
        }
    }

    private fun directorySizeBytes(dir: File): Long {
        if (!dir.exists()) return 0L
        var total = 0L
        val stack = ArrayDeque<File>()
        stack.add(dir)
        while (stack.isNotEmpty()) {
            val current = stack.removeLast()
            val files = current.listFiles() ?: continue
            for (f in files) {
                if (f.isDirectory) stack.add(f) else total += f.length()
            }
        }
        return total
    }

    private fun sanitizeSegment(raw: String): String =
        raw.substringAfterLast('/')
            .substringAfterLast('\\')
            .trim()
            .replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .trim('.')
            .take(128)

    companion object {
        @JvmField
        val MAX_UPLOAD_MB: Int = BuildConfig.MAX_UPLOAD_MB
        val MAX_UPLOAD_BYTES: Long = MAX_UPLOAD_MB.toLong() * 1024L * 1024L
        const val MIN_FREE_HEADROOM_BYTES: Long = 256L * 1024L * 1024L // 256 MiB safety buffer
    }
}
