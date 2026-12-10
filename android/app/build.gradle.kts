import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Resolve optional compile-time default backend URL from:
// 1) -PRECODE_BACKEND_URL Gradle property
// 2) RECODE_BACKEND_URL environment variable
// 3) local.properties recode.backend.url (untracked)
// Defaults to empty string so the app prompts the user to enter their real server URL.
val localProps = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) {
        file.inputStream().use { load(it) }
    }
}

val rawBackendUrl = (
    (project.findProperty("RECODE_BACKEND_URL") as String?)?.takeIf { it.isNotBlank() }
        ?: System.getenv("RECODE_BACKEND_URL")?.takeIf { it.isNotBlank() }
        ?: localProps.getProperty("recode.backend.url")?.takeIf { it.isNotBlank() }
        ?: ""
).trim().trimEnd('/')

fun escapeForBuildConfig(value: String): String =
    value.replace("\\", "\\\\").replace("\"", "\\\"")

android {
    namespace = "com.recodeai.android"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.recodeai.android"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"

        buildConfigField(
            "String",
            "DEFAULT_BACKEND_URL",
            "\"${escapeForBuildConfig(rawBackendUrl)}\""
        )
        buildConfigField("int", "MAX_UPLOAD_MB", "2048")
    }

    signingConfigs {
        val ksPath = System.getenv("RECODE_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }
        val ksPass = System.getenv("RECODE_KEYSTORE_PASSWORD")
        val keyAliasEnv = System.getenv("RECODE_KEY_ALIAS")?.takeIf { it.isNotBlank() }
        val keyPass = System.getenv("RECODE_KEY_PASSWORD")
        if (ksPath != null && ksPass != null && keyAliasEnv != null && keyPass != null && file(ksPath).exists()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = ksPass
                keyAlias = keyAliasEnv
                keyPassword = keyPass
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            isMinifyEnabled = false
            isDebuggable = true
            buildConfigField("boolean", "ALLOW_LOCAL_CLEARTEXT", "true")
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            isDebuggable = false
            buildConfigField("boolean", "ALLOW_LOCAL_CLEARTEXT", "false")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfigs.findByName("release")?.let {
                signingConfig = it
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
        viewBinding = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.1")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("com.google.android.material:material:1.12.0")
}
