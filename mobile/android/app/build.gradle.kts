plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// The standard build needs neither proprietary runtime libraries nor a Firebase project.
val withFcm = providers.gradleProperty("withFcm").orNull == "true"
if (withFcm) apply(plugin = "com.google.gms.google-services")

// The push relay this build trusts (docs/push-protocol.md): its exact origin, and its public key as
// "<key ID>:<base64url of the 65-byte uncompressed P-256 point>". Official builds pass the official
// values; without them the app uses only servers' own Firebase accounts.
val pushRelayUrl = providers.gradleProperty("pushRelayUrl").orNull.orEmpty()
val pushRelayKey = providers.gradleProperty("pushRelayKey").orNull.orEmpty()
require(pushRelayUrl.isEmpty() == pushRelayKey.isEmpty()) { "Pass both pushRelayUrl and pushRelayKey, or neither" }
require(pushRelayUrl.isEmpty() || Regex("https?://[a-z0-9.-]+(:[0-9]{1,5})?").matches(pushRelayUrl)) {
    "pushRelayUrl must be the relay's exact origin, such as https://push.omnichat.fyi"
}
require(pushRelayKey.isEmpty() || Regex("[A-Za-z0-9_-]{1,16}:B[A-Za-z0-9_-]{86}").matches(pushRelayKey)) {
    "pushRelayKey must be <key ID>:<base64url of the 65-byte uncompressed P-256 public key>"
}
// Tests can write this app's sealed registrations for the relay's TypeScript tests.
val writePushFixture = providers.gradleProperty("writePushFixture").orNull == "true"

// The key that signs release builds (docs/google-play.md): for Google Play, the upload key, which
// Google replaces with the app signing key it holds. Without these, release builds stay unsigned.
val releaseKeystore = providers.gradleProperty("releaseKeystore").orNull.orEmpty()
val releaseKeystorePassword = providers.gradleProperty("releaseKeystorePassword").orNull.orEmpty()
val releaseKeyAlias = providers.gradleProperty("releaseKeyAlias").orNull ?: "upload"
val releaseKeyPassword = providers.gradleProperty("releaseKeyPassword").orNull ?: releaseKeystorePassword
require(releaseKeystore.isEmpty() == releaseKeystorePassword.isEmpty()) {
    "Pass both releaseKeystore and releaseKeystorePassword, or neither"
}
// LiveKit's WebRTC libraries are stored compressed, which halves a universal APK. App Bundles pass
// -PcompressNativeLibs=false: Google Play delivers only the device's ABI, and Android loads
// uncompressed libraries straight from the APK instead of extracting a second copy.
val compressNativeLibs = providers.gradleProperty("compressNativeLibs").orNull != "false"

android {
    namespace = "io.github.ricsam.omnichat"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.ricsam.omnichat"
        minSdk = 26
        targetSdk = 36
        // Raise versionCode for every build uploaded to Google Play, on any track.
        versionCode = 1
        versionName = "1.0.0"
        // Both are validated above, so they need no escaping.
        buildConfigField("String", "PUSH_RELAY_URL", "\"$pushRelayUrl\"")
        buildConfigField("String", "PUSH_RELAY_KEY", "\"$pushRelayKey\"")
    }

    signingConfigs {
        if (releaseKeystore.isNotEmpty()) create("release") {
            storeFile = file(releaseKeystore)
            storePassword = releaseKeystorePassword
            keyAlias = releaseKeyAlias
            keyPassword = releaseKeyPassword
        }
    }
    buildTypes {
        named("release") {
            if (releaseKeystore.isNotEmpty()) signingConfig = signingConfigs.getByName("release")
        }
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
    // size and Android extracts only the device's ABI. App Bundles turn this off (above).
    packaging { jniLibs { useLegacyPackaging = compressNativeLibs } }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

// The push vectors shared with the server and the iOS app, at the repository root.
val pushFixtures = rootDir.resolve("../../tests/fixtures")
tasks.withType<Test>().configureEach {
    systemProperty("omnichat.fixtures", pushFixtures.absolutePath)
    if (writePushFixture) systemProperty("omnichat.writePushFixture", "true")
    inputs.file(pushFixtures.resolve("push-vectors.json"))
    inputs.files(pushFixtures.resolve("push-sealed-android.json")).withPropertyName("sealedFixture")
    inputs.property("writePushFixture", writePushFixture)
}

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
