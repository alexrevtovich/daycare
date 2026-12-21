# Daycare spending tracker

Offline-first Android app (vanilla HTML/CSS/JS in a minimal Kotlin WebView). Spec: [plan/README.md](plan/README.md); Wi-Fi sync spec: [plan/WIFI_SYNC_PLAN.md](plan/WIFI_SYNC_PLAN.md). No server, no cloud, no npm packages. The only network use is manual sync between the two phones on the home Wi-Fi.

## Layout

| Path | Purpose |
| --- | --- |
| `app/src/main/assets/` | `index.html`, `style.css`, `app.js` (UI, storage helpers, sync glue), `calculator.js` (pure logic: calculation, ledger and snapshot validation, content-hash input), `sync.js` (Wi-Fi sync protocol) |
| `app/src/main/java/.../MainActivity.kt` | WebView host, asset loader, file-picker and sync message listener |
| `app/src/main/java/.../WifiSync.kt` | NSD discovery, pinned mutual TLS sockets, pairing trust (relay only) |
| `tests/` | `calculator`, `ledger`, `sync` (Node logic and protocol tests) and `ui.test.mjs` (headless Edge/Chrome); Node only |
| `app/src/test/` | Kotlin JVM tests: framing limits and pinned mutual TLS |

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

Copy the APK to the phone, open it, and allow installs from that source. Install updates over the existing app with the same key. **Uninstalling or clearing app data erases that phone's ledger**: keep the other phone synchronized (it holds a full copy) before updating or reinstalling.

## Two phones

Pick one phone to edit (the administrator); the other is read-only. The first thing in Settings is the **Allow editing on this phone** switch (always usable, also in read-only mode; turning it on asks for confirmation, turning it off is immediate; the choice is device-local and survives restarts). A read-only phone shows a small lock and "Read-only" instead of a banner. There are no file export or restore buttons; the file machinery remains only on the "Saved data cannot be used" screen for unreadable data. To change writers, synchronize, turn editing off on the old writer, then on for the new one (it already holds the same ledger and revision).

## Wi-Fi synchronization

Manual, foreground-only, same home network. Nothing runs in the background and there is no cloud.

**Data and versions.** The stored record is version 2: `sync: {ledgerId, revision}`. `ledgerId` is a random UUID named once by the editing phone (first launch after the update for existing data); `revision` goes up by exactly one per committed change to shared data (payments, day exceptions, start date, opening credit, zone; the rate is a constant). Navigation, role changes, sync checks and receiving a snapshot never advance it. Restoring a file on an editing phone of the same ledger never rolls the counter back (`restoredSync`). Version 1 records and snapshot files still load, as unlinked data. Snapshot files are version 2 and carry the ledger ID and revision, never roles, keys or trust.

**Content hash.** SHA-256 of the UTF-8 text of `{"v":1,"settings":[start,openingCents,zone],"payments":[[id,date,cents,note,createdAt]…sorted by id],"overrides":[[date,status,note]…sorted by date]}` (`canonical()` in `calculator.js`). It excludes role, `updatedAt`, sync metadata and anything device-local. Balances are never transferred; each phone recomputes them with the one calculator.

**Who wins.** Only revisions decide, never clocks. Read-only phone (v) against editing phone (a): v unlinked → adopt (explicit confirmation, recovery copy kept); same ledger and v older → update; same revision and hash → up to date; same revision, different hash (diverged), v ahead, or a different ledger → the read-only phone is shown both sides and replaces its data only if its person confirms (recovery copy kept; declining changes nothing). This replaces the old file restore: a reinstalled or fresh read-only phone sets up, disables editing, pairs and syncs. The editing phone is never overwritten. No merging.

**Flow.** The read-only phone always pulls: `hello` (its ledger, revision, hash) → `offer` (the editing phone's, plus the relation) → `get` → `snapshot` (full JSON, size-limited, framed) → validation (schema, ledger ID, revision, hash, the same `parseSnapshot` rules as a file restore) → previous record copied to `daycare.recovery` → one `persist` write guarded by the stale-write check → `ack`. The editing phone counts a transfer as successful only on that ack; if the ack is lost the next request sees equal revision and hash and reports up to date. When the editing phone taps Synchronize it only *nudges* the other phone to pull; it never pushes. Roles are checked by both ends; the editing phone has no frame that writes to it. One transfer at a time; the snapshot is one immutable ledger captured per conversation.

**Discovery.** NSD (mDNS) service `_daycaresync._tcp` on a dynamic port, advertised in the foreground, discovery only while Settings is open. The advertisement carries the protocol version, the first 16 hex characters of the certificate fingerprint, the phone's alias, whether pairing is open (`p`, true only inside the 60-second window) and its model name (the phone's own device name, else the Android model; display only), no financial data. Discovery is a hint: a phone is "online" only after a pinned TLS connection and `ping` succeed and the versions match. While Settings is open that ping repeats every 6 s (two failures in a row, or the service disappearing, turn the phone offline); nothing runs when Settings is closed. The paired phone's name and model, as it reported them over the pinned connection (`pong`, optional `model`), are remembered locally so they still show when it is offline.

**Settings screen.** Two equal columns: this phone on the left (model, name, Rename), the paired phone on the right. Online phones are drawn filled with a green dot; offline ones are an outline reading "Offline" (seen before) or "Not connected" (never paired). The full-width Synchronize button is enabled only when the other phone is online, compatible, in the opposite role, and nothing is in progress. Wi-Fi loss, service loss and network changes are handled; guest networks that block multicast simply show no device.

**Security.** Each installation has an EC P-256 key in the Android Keystore with a self-signed certificate. All traffic is TLS 1.3/1.2 with mutual authentication; the trust managers pin the SHA-256 certificate fingerprint (no CA, no hostnames, no trust-all for data). First-time pairing (only inside a 60-second window that each person opens with the **Pair device** button in Settings, only if neither phone is paired; outside the window a phone is advertised as not pairable, lists no other phone for pairing and rejects unknown certificates in the TLS handshake. A pairing already under way may finish after the window ends) shows the same 20-hex-digit code on both screens, derived from both fingerprints; both people must confirm it matches (80 bits, so a man-in-the-middle cannot match it). Only after both approve does each phone store the other's fingerprint (app-private preferences, outside backup). An unpaired peer can only exchange pairing frames (≤ 4 KiB); frames are length-limited, sockets time out, only local-network addresses are accepted. **Forget trusted device** revokes trust; pairing again needs both phones. A reinstall or cleared data loses the key, so both phones must forget and pair again.

**Limits and notes.** One trusted phone per installation. Roles are local (`readOnly`); both phones editing is refused. The recovery copy of replaced data stays in app storage (`daycare.recovery`) but there is no button to export it. INTERNET is declared only for local sockets; the WebView still cannot load anything from the network.

### Manual test on the Galaxy S26 (editing) and S23 (read-only)

1. Install the new APK over the old one on both phones (there is no file export any more, so the other phone is each phone's backup); check payments and the calendar are intact and that everything works in airplane mode.
2. Join the same Wi-Fi; open both apps; open Settings on both. Neither lists the other ("Not paired", Synchronize disabled). Press Pair device on both within 60 seconds: each then lists the other.
3. Tap Pair <name> on one phone. Both show the same code. Confirm on both. Close and reopen both apps: the other phone fills in green after a moment and Synchronize is enabled.
4. On the S26 add a test payment and change a calendar day. Tap Synchronize on the S26; the S23 updates by itself ("Synchronization successful" on both). Repeat tapping Synchronize on the S23. Repeat with nothing changed ("Up to date"; no duplicate payments).
5. First sync of an existing S23: it asks to replace its data (recovery copy kept). Check Calendar and Balance match on both. The S23 stays read-only and keeps its own name and role.
6. Background or close one app: the other phone turns into an "Offline" outline and Synchronize is disabled. Switch Wi-Fi off mid-transfer: nothing breaks; reconnect and retry.
7. Forget trusted device on one phone: sync is refused until paired again on both.
8. Turn the editing switch off and on again on each phone (confirm the dialog when turning on); the data is unchanged. Delete the test records on the S26 and sync again.

## Context7 (development only)

`.mcp.json` configures the Context7 documentation server. Approve it in Claude Code and sign in via `/mcp`. It is not part of the app.

## Known limitations

- If Android kills the app while the system file picker is open, that export or restore is lost and must be repeated. No ledger data is affected.
- Wi-Fi sync has been verified by Node, JVM and headless-browser tests only; the Android Keystore key, NSD discovery and the live TLS link need the two-phone test above.
- File transfer needs an Android System WebView with WebMessageListener support (any current version); otherwise the app says so.
