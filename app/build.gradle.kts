plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.silverline.uberdashboard"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.silverline.uberdashboard"
        minSdk = 26
        targetSdk = 35
        // CI sets these from the GitHub Actions run number so every release is a newer version
        // than the one installed, which is what lets Android update in place and keep app data.
        versionCode = System.getenv("APP_VERSION_CODE")?.toIntOrNull() ?: 9
        versionName = System.getenv("APP_VERSION_NAME")?.takeIf { it.isNotBlank() } ?: "1.7.0-local"

        buildConfigField(
            "String",
            "UPDATE_MANIFEST_URL",
            "\"https://github.com/IALBERTI001/uber-dashboard-android/releases/latest/download/update.json\""
        )
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    val releaseKeystorePath = System.getenv("UBER_KEYSTORE_PATH")
    if (!releaseKeystorePath.isNullOrBlank()) {
        signingConfigs {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = System.getenv("UBER_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("UBER_KEY_ALIAS")
                keyPassword = System.getenv("UBER_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (!releaseKeystorePath.isNullOrBlank()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.10.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.mlkit:text-recognition:16.0.1")
}
