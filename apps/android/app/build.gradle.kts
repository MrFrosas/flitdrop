import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose)
}

// Signature de la version publiée : la clé vit hors du dépôt. Le fichier
// signature.properties (storeFile, keyAlias, passwordFile) est cherché à
// l'endroit donné par FLITDROP_ANDROID_SIGNING, sinon à côté du dépôt.
// Absent : l'APK release n'est pas signé.
val signingFile = file(
    System.getenv("FLITDROP_ANDROID_SIGNING")
        ?: rootDir.resolve("../../../Flitdrop-cles/android/signature.properties").path
)
val signing = Properties().apply { if (signingFile.isFile) signingFile.inputStream().use { load(it) } }

android {
    namespace = "app.flitdrop.android"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    defaultConfig {
        applicationId = "app.flitdrop.android"
        minSdk = 26
        targetSdk = 37
        versionCode = 5
        versionName = "0.8.5"
    }
    androidResources { localeFilters += listOf("en", "fr", "de") }
    signingConfigs {
        if (signing.containsKey("storeFile")) create("release") {
            val dir = signingFile.parentFile
            storeFile = dir.resolve(signing.getProperty("storeFile"))
            keyAlias = signing.getProperty("keyAlias")
            val pass = dir.resolve(signing.getProperty("passwordFile")).readText().trim()
            storePassword = pass
            keyPassword = pass
        }
    }
    // les trois langues restent dans l'app : on peut en changer sans rien télécharger
    bundle { language { enableSplit = false } }

    // site : téléchargée sur flitdrop.com, sans rien de Google. play : la même app,
    // plus l'achat de Flitdrop Pro par Google Play (src/play).
    flavorDimensions += "store"
    productFlavors {
        create("site") { dimension = "store"; isDefault = true }
        create("play") { dimension = "store" }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true; buildConfig = true }
    // rien d'inutile ni de bavard dans l'APK
    dependenciesInfo { includeInApk = false; includeInBundle = false }
    packaging { resources { excludes += listOf("META-INF/*.version", "META-INF/LICENSE*", "DebugProbesKt.bin", "kotlin-tooling-metadata.json") } }
}

kotlin { compilerOptions { freeCompilerArgs.add("-Xreturn-value-checker=disable") } }

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.compose.animation)
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.lifecycle.process)
    implementation(libs.lifecycle.compose)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    implementation(libs.coroutines)
    implementation(libs.okhttp)
    implementation(libs.zxing)
    implementation(libs.tink)
    "playImplementation"(libs.billing)
    "playImplementation"(libs.review)
    // la bibliothèque d'achat amène un Fragment trop ancien pour le choix de photos
    "playImplementation"(libs.fragment)
    testImplementation(libs.junit)
    testImplementation(libs.json)
}
