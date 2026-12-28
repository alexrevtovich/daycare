# DayCare Tracker: two-phone sync failure, root causes and repair (version 1.2)

Supersedes the earlier description of the 1.1 design. Line numbers refer to commit `cf2bb34` (the 1.1 code), found with `git show cf2bb34:<path>`. All of this is static analysis plus Node, JVM and headless-browser tests. **Nothing was reproduced or verified on a physical phone.**

## Observed failure

S26 ("Alexey", intended Main phone): second phone "Not connected", no Forget button, "The connection was interrupted." S23: shows the S26 as trusted, Offline, has Forget, "Allow editing" apparently on. One phone trusted the other, not the reverse.

## Root causes, ranked by confidence

**Confirmed in the code**

1. **Pairing was not atomic (high; explains the asymmetric trust).** In 1.1 each phone stored the other's fingerprint as soon as the other's `pairok` arrived (`sync.js:195-197`, page relay, then `WifiSync.kt:551 trust()`, whose guards could silently refuse). Any drop, timeout or pause between the two sides left one phone trusting with no record of it on the other and no recovery path. Fix: `Pairing.kt` `PairSession`, a two-phase protocol. Approval is stored as *pending* before it is sent; trust is stored only when both approvals exist; a final `paired` ack marks the remote as confirmed; a trusted phone with no ack resumes. Tested with fault injection (`PairingTest.kt`).
2. **Any pause killed pairing and sessions (high).** `MainActivity.onPause()` called `sync.stop()` (`MainActivity.kt:89-90`), so the screen timing out while people compared codes cancelled the pairing on that phone only. Fix: stop in `onStop`; the screen stays awake while Settings is open.
3. **Probe from the trusting phone disturbed the other phone's pairing (medium-high).** A phone that had just trusted probed the other, which still had its pairing window open; it accepted an untrusted "incoming" session, occupied the pairing slot and produced the generic "interrupted" message. Fix: only trusted/pending peers are allowed outside a window, and the resume path is explicit.
4. **Simultaneous Pair taps rejected each other (medium).** Fix: deterministic tie-break (`Pairing.keepOutgoing`, lower fingerprint wins, loser silent).
5. **Failures were collapsed to "closed/interrupted" (high, diagnostic).** TLS 1.3 reports a rejected client certificate only on the first read after the handshake, so a refusal looked like a dropped link. Fix: `Tls.classify` yields untrusted / rejected / denied / timeout / unreachable / tls / io, with plain texts in the page.
6. **Discovery was the only way to find the paired phone (medium).** If NSD did not resolve it, the phone stayed offline forever (`app.js` probed only when listed). Fix: candidate addresses (discovered, announced, last successful, typed), rate-limited rediscovery, manual **Enter address**; the periodic ping now decides online/offline.
7. **Wi-Fi network handling (medium).** `onLost` (`WifiSync.kt:248`) treated any loss as "no Wi-Fi" even when another Wi-Fi network was already up (roam), and sockets were not bound to the Wi-Fi network. Fix: a set of Wi-Fi networks, link-address changes restart discovery, sockets are bound.
8. **Two connections to synchronize from the editing phone (low-medium).** `nudge` (`sync.js:143`) needed a second connection back. Fix: one connection per attempt (`intro` → `hello` → pull).

**Hypotheses not confirmed or refuted**

- *Android 17 local-network permission:* enforced only for apps targeting API 37+. This app targets 36, where access is implicit through INTERNET, so it is not applicable by documentation. Unverified on a device.
- *Keystore key changing:* the alias is stable and survives updates, so unlikely. Not observed either way.
- *Router client isolation, hotspot or guest network:* cannot be excluded without the diagnostics from the phones. Enter address and the classified errors are there to tell them apart.
- *Both phones editing:* the S23 switch state is unknown; the app now says so explicitly (see Roles).

## Architecture decision

Stay on Wi-Fi with pinned mutual TLS. The defect was in the application pairing protocol, which Bluetooth would share, and Bluetooth adds runtime permissions, bonding UI and a transport rewrite. See README "Transport decision". No hardware measurements back this.

## What changed

`Pairing.kt` (new), `WifiSync.kt` (rewritten around a Kotlin-owned trust store), `MainActivity.kt` (lifecycle, app-settings action), `sync.js`, `app.js`, `style.css`, README and CLAUDE.md, Settings Backup (Export/Import restored; Time zone and Billing schedule rows removed from Settings on request). Version 1.2 (code 3). The application ID, signing key, storage keys and the v2 record are unchanged; pairing and forgetting never write the ledger.

## Roles

Two editing phones: "Both phones have editing enabled. Turn off editing on the phone that should receive updates." Two read-only phones: told to turn editing on for one. Pairing asks each person for Main phone / Second phone and refuses two Mains. Roles are never changed silently.

## Tests actually run

Node: calculator, ledger, sync protocol and headless UI tests (76). JVM: `PairingTest` (first pairing; drop before approval, after one approval and after both; save failure; lost ack; remote decline; restart; resume against empty phone; duplicate and late frames; version mismatch; tie-break), `TransportTest` (framing, pinned TLS, failure classification). Not testable off-device: NSD discovery, Wi-Fi binding, Android 17 behaviour, backgrounding, real Wi-Fi interruption.

Two-phone steps for the S26/S23, including repair of the current asymmetric state, are in README "Manual test".
