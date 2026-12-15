plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// GitHub Actions numbers each build; that number is the app's version, so every release installs over the last one.
val run = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull() ?: 1
// A release key (from the repository's secrets) when there is one; otherwise the build machine's debug key.
val releaseKey = rootProject.file("release.jks")

android {
    namespace = "com.duet.remote"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.duet.remote"
        minSdk = 29
        targetSdk = 36
        versionCode = run
        versionName = "1.0.$run"
    }

    signingConfigs {
        if (releaseKey.exists()) {
            create("release") {
                storeFile = releaseKey
                storePassword = System.getenv("KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KEY_ALIAS")
                keyPassword = System.getenv("KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    // QR scanner that does not use Google Play services (Apache 2.0).
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("androidx.activity:activity:1.9.3")
    testImplementation("junit:junit:4.13.2")
}
