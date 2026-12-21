import java.util.Properties

plugins {
    id("com.android.application")
}

// Release signing stays outside the repo: ~/.daycare-signing/keystore.properties
// (storeFile, storePassword, keyAlias, keyPassword). Override the folder with DAYCARE_SIGNING_DIR.
val signingDir = File(System.getenv("DAYCARE_SIGNING_DIR") ?: "${System.getProperty("user.home")}/.daycare-signing")
val signingProps = Properties().apply {
    val f = File(signingDir, "keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "com.daycare.tracker"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.daycare.tracker"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "1.1"
    }

    signingConfigs {
        if (signingProps.containsKey("storeFile")) {
            create("release") {
                storeFile = File(signingProps.getProperty("storeFile"))
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0") // WebViewAssetLoader and the WebMessageListener
    testImplementation("junit:junit:4.13.2") // JVM tests for the sync transport (framing, pinned mutual TLS)
}

// Logic and UI tests live in tests/ and run with plain Node (no npm packages).
val jsTest = tasks.register<Exec>("jsTest") {
    workingDir = rootDir
    commandLine("node", "--test", "tests/*.test.mjs")
}
tasks.matching { it.name == "testDebugUnitTest" }.configureEach { dependsOn(jsTest) }
