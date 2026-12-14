plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// The standard build needs neither proprietary runtime libraries nor a Firebase project.
val withFcm = providers.gradleProperty("withFcm").orNull == "true"
if (withFcm) apply(plugin = "com.google.gms.google-services")

android {
    namespace = "io.github.ricsam.omnichat"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.ricsam.omnichat"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    sourceSets.named("main") {
        java.srcDir(if (withFcm) "src/fcm/kotlin" else "src/plain/kotlin")
    }
    if (withFcm) {
        buildTypes.all {
            sourceSets.getByName(name).manifest.srcFile("src/fcm/AndroidManifest.xml")
        }
        // This check reads only one source manifest, here src/fcm, whose services have no type.
        // CallService declares its types in src/main/AndroidManifest.xml; the default build checks it.
        lint { disable += "ForegroundServiceType" }
    }
    // The LiveKit SDK brings WebRTC for four ABIs. Compressed, a universal APK is about half the
    // size and Android extracts only the device's ABI. With per-ABI App Bundles, turn this off.
    packaging { jniLibs { useLegacyPackaging = true } }
    buildFeatures { compose = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.05.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Native huddle audio in every build; only the FCM build rings.
    implementation("io.livekit:livekit-android:2.32.0")

    if (withFcm) {
        implementation("com.google.firebase:firebase-messaging:24.1.2")
        implementation("com.google.firebase:firebase-installations:17.2.0")
        implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.2")
    }

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("com.squareup.okhttp3:okhttp-tls:4.12.0")
}
