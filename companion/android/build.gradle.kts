plugins {
    id("com.android.application") version "9.2.1"
}

val store = providers.environmentVariable("BRONTES_PHONE_STORE").orNull
val passwordFile = providers.environmentVariable("BRONTES_PHONE_PASSWORD_FILE").orNull

android {
    namespace = "dev.pickforge.brontes.phone"
    compileSdk = 37
    defaultConfig {
        applicationId = "dev.pickforge.brontes.phone"
        minSdk = 34
        targetSdk = 37
        versionCode = 2
        versionName = "0.1.1"
    }
    if (store != null && passwordFile != null) {
        val release = signingConfigs.create("phoneRelease") {
            storeFile = file(store)
            storePassword = file(passwordFile).readText().trim()
            keyAlias = "brontes-phone"
            keyPassword = storePassword
        }
        buildTypes.named("release") { signingConfig = release }
    }
    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
