# Daycare spending tracker

Offline-first Android app (vanilla HTML/CSS/JS in a minimal Kotlin WebView). Spec: [plan/README.md](plan/README.md); Wi-Fi sync spec: [plan/WIFI_SYNC_PLAN.md](plan/WIFI_SYNC_PLAN.md). No server, no cloud, no npm packages. The only network use is manual sync between the two phones on the home Wi-Fi.

## Layout

| Path | Purpose |
| --- | --- |
| `app/src/main/assets/` | `index.html`, `style.css`, `app.js` (UI, storage helpers, sync glue), `calculator.js` (pure logic: calculation, ledger and snapshot validation, content-hash input), `sync.js` (Wi-Fi sync protocol) |
| `app/src/main/java/.../MainActivity.kt` | WebView host, asset loader, file-picker and sync message listener |
| `app/src/main/java/.../WifiSync.kt` | NSD discovery, pinned mutual TLS sockets, trust store, endpoint cache, diagnostics log |
| `app/src/main/java/.../Pairing.kt` | Pure, JVM-tested two-phase pairing state machine (`PairSession`) |
| `tests/` | `calculator`, `ledger`, `sync` (Node logic and protocol tests) and `ui.test.mjs` (headless Edge/Chrome); Node only |
| `app/src/test/` | Kotlin JVM tests: framing limits, pinned mutual TLS, pairing state machine with fault injection |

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

Pick one phone to edit (the administrator); the other is read-only. The first thing in Settings is the **Allow editing on this phone** switch (always usable, also in read-only mode; turning it on asks for confirmation, turning it off is immediate; the choice is device-local and survives restarts). A read-only phone shows a small lock and "Read-only" instead of a banner. To change writers, synchronize, turn editing off on the old writer, then on for the new one (it already holds the same ledger and revision).

**Backup.** Settings has **Export ledger** and **Import ledger**. They need no Wi-Fi and no other phone, so they still work when synchronization is broken. Export writes the same snapshot file as before (ledger ID, revision, no roles, keys or trust). Import validates the file, asks first, saves the current data as a recovery copy (`daycare.recovery`) and writes once; a read-only phone stays read-only. Unreadable saved data is never overwritten automatically; the "Saved data cannot be used" screen keeps its own import and export.

## Wi-Fi synchronization

Manual, foreground-only, same home network. Nothing runs in the background and there is no cloud.

**Data and versions.** The stored record is version 2: `sync: {ledgerId, revision}`. `ledgerId` is a random UUID named once by the editing phone; `revision` goes up by exactly one per committed change to shared data (payments, day exceptions, start date, opening credit, zone; the rate is a constant). Navigation, role changes, sync checks, pairing, forgetting and receiving a snapshot never advance it and never touch the ledger. Snapshot files are version 2 and never carry roles, keys or trust.

**Content hash.** SHA-256 of the canonical text built by `canonical()` in `calculator.js`. It excludes role, `updatedAt`, sync metadata and anything device-local. Balances are never transferred; each phone recomputes them.

**Who wins.** Only revisions decide, never clocks. Read-only phone (v) against editing phone (a): v unlinked → adopt (explicit confirmation, recovery copy kept); same ledger and v older → update; same revision and hash → up to date; same revision with a different hash, v ahead, or a different ledger → the read-only phone is shown both sides and replaces its data only if its person confirms. The editing phone is never overwritten. No merging.

### Pairing (version 1.2)

Kotlin alone owns trust (`WifiSync.kt` and the pure `Pairing.kt`); the page only shows the code and relays the person's decision. Earlier versions stored trust on each phone as soon as a message arrived from the other, with no way to notice or repair a half-finished pairing, which left one phone trusting the other and the other not trusting back.

1. Each person presses **Pair device** (60-second window), then **Pair <name>** on one phone. Both screens show the same 20-hex-digit code, derived from both certificate fingerprints. Each person also picks **Main phone** (editing) or **Second phone** (read-only); two Main phones are refused at once.
2. A person's approval is first stored as *pending* (durably, with a 15-minute expiry), then sent. Trust is stored only when both approvals exist. After storing trust a phone sends `paired`; receiving it marks the other side as having confirmed. A phone that approved but is waiting says "Waiting for <name> to confirm" and has **Cancel pairing**.
3. If the connection drops after one phone trusted and before the other did, the next attempt resumes: the trusted phone reconnects, the other completes from its pending approval, and the ack is repeated. If the other phone remembers nothing, both people simply confirm the code again. Nothing needs to be forgotten first.
4. Declining on either phone clears the pending approval on both. If both phones start at once, the lower fingerprint's outgoing connection wins; the loser stays silent.
5. **Repair connection** (offered when the other phone refuses this phone's certificate, or repeated pings fail) forgets the pairing on this phone only, then opens pairing; the person then presses Pair device on the other phone and compares the code. No records change.

Certificate pinning, mutual TLS and the matching-code check are unchanged; an unpaired peer can only exchange pairing frames (≤ 4 KiB).

### Synchronizing

One connection per attempt, started by either phone. The editing phone sends `intro` and the read-only phone replies `hello` and pulls over the same connection; a read-only phone can also start with `hello`. Then `offer` → `get` → `snapshot` → validation → recovery copy → one stale-write-guarded write → `ack`. A lost ack is harmless: the next attempt sees equal revision and hash and reports up to date. The editing phone has no frame that writes to it. Roles are checked by both ends: two editing phones show "Both phones have editing enabled. Turn off editing on the phone that should receive updates."; two read-only phones are told to turn editing on for one.

### Reliability

- Sockets are bound to the Wi-Fi network; an access-point roam is not treated as "no Wi-Fi" while another network is available. Address changes restart discovery.
- The app keeps syncing available while Settings is open: the screen stays awake there and sessions stop in `onStop` (not on every pause).
- The paired phone is reached through candidate addresses in order: discovered, last announced by the phone, last successful, typed by hand. If all fail, discovery runs again (rate-limited). Discovery is only a hint; the paired phone is "online" only after a pinned TLS connection and `ping` succeed. Two failed pings turn it offline.
- **Enter address** (under diagnostics) accepts the other phone's local IP and port, shown in its diagnostics. Only local-network literals are accepted; TLS pinning still applies.
- Failures are classified, not collapsed: not found on Wi-Fi, address unreachable, certificate refused by the other phone, this phone not trusted by it, Android blocked the network (with **Open app settings**), timeout.

### Connection diagnostics

Settings → Synchronization → **Connection diagnostics** (collapsed; **Copy diagnostics**). It shows Wi-Fi, registration and discovery state, phones seen, local trust, remote trust (confirmed / refused / not yet known; never claimed without the protocol having established it), pairing state, roles, last error and recent events. It never contains private keys, full fingerprints, ledger data or the other phone's address. Logcat tags: `DayCareSync.<part>` (`adb logcat -s DayCareSync.pair DayCareSync.net` and similar).

### Android compatibility and permissions

minSdk 26, compileSdk and targetSdk 36. Android 17's local-network permission (`ACCESS_LOCAL_NETWORK`) is enforced only for apps targeting API 37 or higher; at target 36 local access is implicitly granted through INTERNET, so no runtime request exists and none is shown. Moving the target to 37 later requires declaring and requesting it (the denial path and **Open app settings** are already in the UI). Nothing here has been confirmed on an Android 17 device.

### Transport decision: Wi-Fi, not Bluetooth

The observed failure was a half-finished pairing in the application protocol, which would behave the same over any transport. Bluetooth Classic RFCOMM would add `BLUETOOTH_CONNECT` (and scan) runtime permissions, system bonding dialogs and a full transport rewrite, while Wi-Fi is built, JVM-tested with real TLS and needs no extra permission at target 36. Bluetooth would help only away from a shared network. If, after this update, Wi-Fi discovery still fails on the phones (for example a router that isolates clients), use Enter address; a Bluetooth transport can then be reconsidered with evidence from the diagnostics. No hardware measurements back this choice.

### Manual test on the Galaxy S26 (Main phone) and S23 (Second phone)

Both phones currently disagree (the S23 trusts the S26, not the reverse). Nothing below touches the ledgers; still, before starting use **Export ledger** on each phone and keep the files off the repo.

1. Install the APK over the existing app on both phones (same signing key; never uninstall). Check payments and the calendar are intact.
2. Same Wi-Fi, both apps open, Settings open on both. On the S26 the Synchronization section shows the second phone as not connected and a repair offer, or nothing. On the S23 open **Connection diagnostics** and note "Local trust" and "Remote trust".
3. On the S26 press **Repair connection** (or **Pair device** if no repair is offered) and confirm. Within 60 seconds press **Pair device** on the S23 and open its pairing (the S23 may first need **Forget trusted device** if it refuses; no records change).
4. Press **Pair <name>** on one phone. Both show the same code; confirm it on both, choosing Main phone on the S26 and Second phone on the S23. Both then show "Paired".
5. Check Settings on the S23 shows "Allow editing" off. On the S26 add a test payment; tap Synchronize. The S23 asks to replace its data the first time (recovery copy kept); confirm and compare Balance and Calendar.
6. Tap Synchronize on the S23 too. Repeat with nothing changed ("Up to date").
7. Background or close one app: the other shows Offline; reopen it and it recovers without re-pairing. Turn Wi-Fi off mid-transfer: nothing breaks.
8. Interrupt pairing on purpose (airplane mode after confirming on one phone only), then press Pair device again on both: the connection resumes or both confirm the code again.
9. If a phone stays Offline, copy its diagnostics (Copy diagnostics) and try **Enter address**.
10. Delete the test payment on the S26 and synchronize again.

## Context7 (development only)

`.mcp.json` configures the Context7 documentation server. Approve it in Claude Code and sign in via `/mcp`. It is not part of the app.

## Known limitations

- If Android kills the app while the system file picker is open, that export or restore is lost and must be repeated. No ledger data is affected.
- Wi-Fi sync has been verified by Node, JVM and headless-browser tests only. The Android Keystore key, NSD discovery, Wi-Fi binding, Android 17 behaviour and the live TLS link are unverified on hardware and need the two-phone test above.
- Routers that isolate Wi-Fi clients, guest networks and phone hotspots may block discovery or connections; Enter address helps only if the phones can reach each other at all.
- One trusted phone per installation. A reinstall or cleared data loses the key; both phones then use Repair connection.
- File transfer needs an Android System WebView with WebMessageListener support (any current version); otherwise the app says so.
