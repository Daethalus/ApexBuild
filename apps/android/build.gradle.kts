import groovy.json.JsonSlurper

plugins {
    id("com.android.application") version "9.5.3"
}

/** ApexBuild has one version, the server's (scripts/version.mjs). */
val release = (JsonSlurper().parse(file("../server/package.json")) as Map<*, *>)["version"] as String

android {
    namespace = "app.apexbuild.android"
    compileSdk = 37

    defaultConfig {
        applicationId = "app.apexbuild.android"
        // The oldest Android whose WebView still gets updates; the web app needs a current one.
        minSdk = 29
        // From 37 on, an app needs a permission to reach a server in the local network.
        targetSdk = 36
        versionName = release
        // 1.2.3 is 10203. Android only updates an app to a higher one.
        versionCode = release.substringBefore('-').split('.').fold(0) { code, part -> code * 100 + part.toInt() }
    }

    signingConfigs {
        // In the repository, so that a build of any machine updates one of another. It protects nothing.
        getByName("debug") {
            storeFile = file("debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
        System.getenv("APEX_ANDROID_KEYSTORE")?.let { keystore ->
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("APEX_ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("APEX_ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("APEX_ANDROID_KEY_PASSWORD") ?: System.getenv("APEX_ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            // Beside an installed release, as the desktop app's ApexBuild-dev.
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
            resValue("string", "application_id", "app.apexbuild.android.dev")
        }
        release {
            // For res/xml/shortcuts.xml, which can only name a package through a resource.
            resValue("string", "application_id", "app.apexbuild.android")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
        resValues = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    lint {
        warningsAsErrors = true
        // New versions of libraries mustn't fail a build that worked yesterday.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

dependencies {
    implementation("androidx.activity:activity:1.13.1")
    implementation("androidx.core:core:1.20.0")
    implementation("androidx.webkit:webkit:1.18.0")
    testImplementation("junit:junit:4.13.2")
    // Android's own is an empty stub in tests on the computer.
    testImplementation("org.json:json:20250517")
}
