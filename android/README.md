# Arcode for Android

Native Kotlin + Jetpack Compose port of Arcode. Android 7.0+ (API 24+), built
as an independent Gradle project under `android/`; the desktop packaging and
release pipeline are untouched.

## What it does

- Local workspace browser, file editor, diff view and syntax highlighting
- Git status/diff workspace tools (JGit)
- Terminal (`/system/bin/sh` scoped to the workspace)
- Chat UI with the OpenCode server client and direct OpenAI-compatible provider calls
- Local endpoint scanner for an OpenCode server on your LAN
- On-device LiteRT-LM engine (Gemma 3 1B and other `.litertlm` models)
- All 36 Arcode color themes (light/dark)

API keys are stored with `Android Keystore` (encrypted preferences), never in
plain SharedPreferences.

## Build

The project is built by the `android` GitHub Actions workflow
(`.github/workflows/android.yml`), which runs the unit tests, builds the debug
and release APKs, and publishes them to GitHub Releases on a `v*-android` tag or
a manual `workflow_dispatch` with a `release_tag` input.

Locally:

```sh
cd android
./gradlew :app:testDebugUnitTest :app:assembleDebug
```

You need JDK 21 and an Android SDK with `platforms;android-37.0` and
`build-tools;37.0.0` (Gradle can be pointed at any SDK via `ANDROID_HOME` or
`local.properties`, e.g. `sdk.dir=/path/to/android-sdk`).

## Install

Grab the latest APK from the GitHub release tagged `v*-android`:

```sh
adb install arcode-android-release.apk
```

Both APKs are signed with the standard Android debug key (this is a beta port,
not a Play Store build). Verify the download against `SHA256SUMS.txt`.

## Credits

Based on the community Kotlin/Compose prototype by steven6565 (PR #36,
source snapshot `steven6565/Arcode@ef1c2d9`).
