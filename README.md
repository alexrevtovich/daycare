# Daycare spending tracker

Offline Android app (vanilla HTML/CSS/JS in a minimal Kotlin WebView). Spec: [plan/README.md](plan/README.md). No server, no internet permission, no npm packages.

## Layout

| Path | Purpose |
| --- | --- |
| `app/src/main/assets/` | `index.html`, `style.css`, `app.js` (UI, storage helpers), `calculator.js` (pure logic: calculation, ledger and snapshot validation) |
| `app/src/main/java/.../MainActivity.kt` | WebView host, asset loader, file-picker message listener |
| `tests/` | `calculator.test.mjs`, `ledger.test.mjs` (logic) and `ui.test.mjs` (headless Edge/Chrome); Node only |

## Windows prerequisites (VS Code)

- JDK 17+ (built with Temurin 25), Node 22+ (tests only), Git.
- Android SDK in `%USERPROFILE%\Android\Sdk` with `platforms;android-36`, `build-tools;36.0.0`, `platform-tools`. Put its path in `local.properties` (`sdk.dir=C\:\\Users\\<you>\\Android\\Sdk`, git-ignored).
- Pinned: Gradle 9.9.4 (wrapper), Android Gradle Plugin 9.5.3, `androidx.webkit:webkit:1.18.0`, compileSdk/targetSdk 36, minSdk 26, application ID `com.daycare.tracker`.
- If Gradle reports TLS errors behind a corporate proxy, add `systemProp.javax.net.ssl.trustStoreType=Windows-ROOT` and `org.gradle.jvmargs=-Djavax.net.ssl.trustStoreType=Windows-ROOT` to `%USERPROFILE%\.gradle\gradle.properties`.

## Commands (PowerShell, project root)

```powershell
node --test tests/*.test.mjs                        # calculation, snapshot and UI tests (UI test needs Edge or Chrome)
.\gradlew.bat testDebugUnitTest lintDebug assembleDebug   # runs the Node tests first, then lint and the debug APK
.\gradlew.bat assembleRelease                       # signed release APK, needs the keystore below
```

To try the app in a browser, serve `app/src/main/assets` with any static server and open it.

## Signing and release

The keystore lives outside the repo in `%USERPROFILE%\.daycare-signing\` (`daycare-release.jks` and `keystore.properties` with `storeFile`, `storePassword`, `keyAlias`, `keyPassword`). Override the folder with `DAYCARE_SIGNING_DIR`.

- **Back up that whole folder securely and offline.** Updates must be signed with the same key and application ID; losing the key means uninstalling, which erases the ledger.
- Increase `versionCode` in `app/build.gradle.kts` for every update.
- Verify: `%USERPROFILE%\Android\Sdk\build-tools\36.0.0\apksigner.bat verify --print-certs app\build\outputs\apk\release\app-release.apk`.
- APK: `app\build\outputs\apk\release\app-release.apk`.

## Install on the Galaxy S26 and S23

Copy the APK to the phone, open it, and allow installs from that source. Install updates over the existing app with the same key. **Uninstalling or clearing app data erases the ledger**: export a snapshot after payments and before updating.

## Two phones

Pick one phone to edit. In Balance: Export snapshot, transfer the file by hand (e.g. Quick Share), Restore from file on the other phone. The receiving phone becomes read-only. To change writers, restore the latest copy on the new writer, disable editing on the old one, then enable it on the new one.

## Context7 (development only)

`.mcp.json` configures the Context7 documentation server. Approve it in Claude Code and sign in via `/mcp`. It is not part of the app.

## Known limitations

- If Android kills the app while the system file picker is open, that export or restore is lost and must be repeated. No ledger data is affected.
- File transfer needs an Android System WebView with WebMessageListener support (any current version); otherwise the app says so.
