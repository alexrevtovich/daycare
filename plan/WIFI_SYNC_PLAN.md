> **1.2 note:** the pairing and one-connection sync described below were replaced in version 1.2: trust is Kotlin-owned and two-phase, either phone can start a sync, and Settings has Export/Import again. See README.md and WIFI_SYNC_REPORT.md. Kept for history.

# DayCare Ledger — Local Wi-Fi Synchronization Plan

## 1. Objective

Implement secure, manual peer-to-peer synchronization between the two family Android devices on the same home Wi-Fi network.

- Both versions of DayCare Ledger remain fully functional offline.
- No cloud server, external database, account registration, internet service, or subscription.
- Google Play distribution and application updates are independent of data synchronization.
- Both applications must be open in the foreground for synchronization.
- Synchronization is accessible through the existing Settings page only.
- Preserve the existing administrator and read-only device roles.

## 2. Inspect the repository first

Before changing the code:

1. Read `CLAUDE.md`, README, existing project plans, source code, and tests.
2. Inspect the actual persistence model, schema, backup/export/import implementation, role enforcement, and Kotlin/WebView communication.
3. Run or identify the baseline tests and build commands.
4. Identify the simplest implementation that reuses existing code.
5. Record a concise implementation plan, then proceed. Ask only if a material requirement cannot safely be resolved.

The expected architecture is Kotlin, Android WebView, HTML, CSS, and vanilla JavaScript. Keep it. Do not rewrite working calculations, storage, or unrelated UI.

## 3. Device roles and authority

| Capability | Administrator (Alex's S26) | Read-only (Elissa's S23) |
|---|---|---|
| Edit payment and attendance records | Yes | No |
| Change shared daycare settings | Yes | No |
| Initiate synchronization | Yes | Yes |
| Supply authoritative daycare data | Yes | No |
| Receive normal shared-data updates | No | Yes |
| Use local records offline | Yes | Yes |

Both devices may request synchronization, but the administrator is the sole normal source of shared data. If the administrator initiates synchronization, the viewer receives the administrator snapshot (for example, via an authenticated request prompting the viewer to pull it). The viewer can also request the snapshot directly. Enforce roles at the receiving and serving ends, not merely through UI visibility. Do not permit unsolicited writes or transfers from the read-only device to the administrator.

## 4. Settings UI

Add a compact **Synchronization** section to the existing Settings screen; do not add a navigation tab or place sync controls on Calendar or Balance.

Display:
- Friendly name of the discovered peer or previously paired device, e.g. "Elissa's S23" or "Alex's S26".
- Device availability.
- One **Synchronize** button for a trusted compatible peer.
- Last successful synchronization date and time.
- Short operational feedback when needed.
- A pairing action for an unpaired peer, and a discreet way to forget the trusted device.

| State | Expected UI |
|---|---|
| Searching | "Searching for devices…" and disabled Synchronize |
| Peer absent | "No device available" and disabled Synchronize |
| Peer discovered but unpaired | Show its name and offer Pair device; Synchronize disabled |
| Trusted, compatible peer available | Show its name; Synchronize enabled |
| Sync in progress | "Synchronizing…"; disable repeated activation |
| Identical databases | "Up to date" |
| Sync persisted successfully | "Synchronization successful"; update last-sync time |
| Peer disconnects | Show unavailable; disable Synchronize |
| Transfer or validation failure | Brief actionable error; allow retry when peer is available |
| Newer incompatible protocol/schema | Request app update; prevent sync |

Style the section consistently with existing controls. Avoid decorative status indicators, IP addresses, raw revisions/hashes, or extra explanatory text in normal operation. If multiple compatible devices are discovered, allow explicit peer selection; never choose an untrusted peer automatically.

## 5. Local network discovery and lifecycle

Use native Android Network Service Discovery (NSD/mDNS) and native Kotlin sockets. No manually entered IP address and no fixed port requirement. Use a dedicated service type, dynamic port, non-sensitive configurable aliases, and a protocol version for compatibility.

- Advertise appropriate peer synchronization capabilities when the app is foregrounded. Discover peers automatically while Settings is visible.
- Both devices must be discoverable as appropriate to support initiation from either role; only the administrator can supply an authoritative snapshot.
- Detect service loss, network changes, duplicate advertisements, permission denial, and reconnection.
- A discovery event is not authentication; mark a device trusted/available for sync only after confirming it is the paired peer and compatible.
- Do not broadcast financial data, ledger records, credentials, or sensitive metadata in discovery advertisements.
- Stop discovery, listening services, and active transfers when the app goes to the background; restore foreground availability when appropriate.
- Use asynchronous network I/O, lifecycle-scoped resources, bounded retry/backoff, timeouts, cancellation, and cleanup.
- No persistent background service, wake lock, automatic sync, aggressive polling, or cloud connection.
- Some guest Wi-Fi networks isolate clients or block multicast; report this gracefully without breaking offline operation.

## 6. Shared data and local settings

Reuse the exact shared business-data schema and existing validation/export logic where practical.

**Shared:** payment transactions, attendance calendar, absence notes, daycare rate, schedule, opening balance or other existing calculation inputs (if present), and shared business settings necessary to reproduce calendar/balance.

**Always device-local:** role, device name/alias, trusted identities, pairing credentials, keys, last-sync display timestamp, appearance and device-specific preferences. Do not transfer or overwrite these through snapshots.

Calculate derived balances through the existing calculator. Never replace the calculator or accept transferred calculated totals as authoritative.

## 7. Versioning and identity

Do not use wall-clock timestamps as the authority for deciding which state wins. Device clocks can drift or change; restoring an old backup can also create misleading timestamps.

Maintain shared synchronization metadata:
- `ledgerId`: stable unique ID for the daycare ledger.
- `revision`: monotonically increasing integer within the ledger's authoritative history.
- `schemaVersion`: transferable data structure version.
- `updatedAt`: UTC timestamp of the last committed shared-data edit, for display/diagnostics only.
- `contentHash`: SHA-256 hash of a deterministic serialization of shared business data (exclude device-local settings and the hash itself).

Use secure standard UUID generation. Define and document exactly what is hashed so both devices produce identical results. Validate revision ranges and protocol values.

Increment the revision exactly once per committed shared-data change (add/edit/delete payment, attendance, absence note, daily rate, or shared schedule change). Persist the data and corresponding revision coherently. Do not increase it for navigation, calculations, local-only settings, checking sync, or receiving a snapshot. A viewer adopts the administrator's revision.

Restoring older records on the administrator must make a new revision in the same ledger, not roll the counter backward. If a reinstall or legacy backup loses the history or revision counter, require explicit recovery rather than inventing a trustworthy newer version.

## 8. Manual synchronization protocol

Use full JSON snapshots, not per-record replication. The data is small, and the existing backup/import code should be reusable.

A sync initiated by either phone should:
1. Find the selected trusted peer and establish an authenticated encrypted connection.
2. Verify peer identity and role; negotiate synchronization protocol and schema versions.
3. Exchange ledger ID, revision, and content hash only after authentication.
4. Determine whether a transfer is safe and required; if identical, finish without changing records.
5. Capture a consistent immutable administrator snapshot (shared data plus metadata).
6. Transfer the complete snapshot using a bounded, framed protocol with explicit size limits and timeouts.
7. Verify schema, ledger ID, role, revision, content hash, and existing application-level validation.
8. Preserve a recovery copy of the read-only device's current state before replacing it.
9. Commit the validated snapshot coherently using the existing persistence/stale-write safeguards. Do not partially replace individual records.
10. Reload/recalculate Calendar and Balance and persist sync metadata.
11. Acknowledge successful persistence to the administrator; only then mark final transfer success.
12. Close connections and clean up temporary resources.

Do not claim success based solely on bytes sent or received. If the final acknowledgement is lost, the next request must safely detect whether the snapshot was already applied. An identical snapshot must never duplicate payments or advance the data revision.

If the administrator makes a new local edit during transfer, ensure the transmitted snapshot remains internally consistent; do not mislabel that older snapshot as the latest state. Allow a subsequent sync for the newer revision.

## 9. Conflict and error handling

| Condition | Required behavior |
|---|---|
| Administrator revision greater than viewer; same ledger | Update viewer |
| Same revision and same hash | No-op; up to date |
| Same revision but different hashes | Report inconsistent history; no automatic overwrite |
| Viewer revision greater than administrator | Stop and require explicit administrator recovery |
| Distinct ledger identities | Reject automatic sync |
| Unsupported protocol or schema | Explain that an application update is needed |
| Invalid/unexpected peer or role | Reject |
| Invalid/oversized/truncated payload or hash mismatch | Reject; unchanged local data |
| Interrupted connection, timeout, storage failure | Keep existing valid local data or recover safely; no false success |
| Concurrent local mutation/stale write | Prevent inconsistent commit; retry or explain when appropriate |

Never automatically merge database contents or use last-write-wins. Do not silently overwrite an inconsistent history. Do not add multi-writer support.

## 10. Secure pairing and transport

Being on the same Wi-Fi network is not authorization. Treat other LAN devices as potentially untrusted.

- Require explicit first-time pairing approval on both devices; verify peer identity via an established authenticated pairing/identity-verification approach.
- Prefer standard TLS with pinned per-installation peer certificates, or an equivalently established secure transport. Select the simplest safe design after checking Android support; document the actual identity verification and trust establishment.
- Verify identity during the initial pairing using a securely compared fingerprint or another appropriately authenticated out-of-band verification mechanism. Merely comparing device names or silently trusting the first discovered certificate is insufficient.
- Exchange no ledger metadata or records until the initial authenticated pairing is complete.
- Persist trusted device identities and protect private keys/credentials using Android Keystore as appropriate. Require proof of the trusted identity for subsequent connections.
- Allow forgetting/revoking a trusted device and require a new authorized pairing thereafter.
- Pairing and sync requests must be role-scoped; an unpaired device may not invoke data endpoints.
- Use established cryptographic libraries/protocols, peer verification, bounded requests, and replay-safe protocol behavior. No custom encryption algorithms, insecure trust-all TLS for normal data traffic, static secrets, embedded passwords, unrestricted cleartext HTTP, or confidential logs.

Review the threat model, including impersonation, man-in-the-middle attacks during pairing, unauthorized reads/writes, malformed requests, and replay of stale snapshots. If secure pairing cannot be implemented with the selected approach, stop and explain the blocker rather than weaken the requirement.

## 11. Android permissions and scope

Native LAN sockets may require the `INTERNET` permission even though internet connectivity is unnecessary.

- Add only the permissions necessary for the supported Android versions and target SDK. Handle applicable local-network runtime permissions and denial gracefully.
- Restrict application networking to the intended authenticated local peer and appropriate local network; handle network changes. Audit dependencies and merged manifest.
- Do not make unrelated internet requests, expose the service via router port forwarding, or add telemetry or third-party services.
- Keep the existing WebView security configuration intact. Implement transport in Kotlin rather than enabling unrestricted WebView networking.
- Do not alter Android backup policy, package name, release signing, or unrelated platform configuration. Keep any credentials out of exports, logs, and the repository.

## 12. Migration and persistence safety

Both phones already have application data. An update must not reset either phone.

- Inspect the current storage format and import/export behavior before designing migration.
- Preserve existing payments, attendance and settings.
- Initialize new synchronization metadata safely and idempotently.
- The administrator establishes the canonical ledger identity. When a legacy/unlinked viewer pairs for the first time, show explicit confirmation before adopting that ledger and replacing existing shared records. Preserve a recovery copy.
- Do not automatically associate unrelated ledgers or overwrite a linked viewer with a different ledger.
- Existing backups should remain readable where practical. Document and test any necessary schema migration. Backups must never import device identity or secrets in a way that defeats role enforcement or pairing.
- Preserve the stale-write guard, relevant storage safeguards, and manual export/restore functionality.
- Ensure failed/import-interrupted sync leaves valid recoverable records. Prevent concurrent syncs and conflicting persistence operations.

## 13. Proposed code organization

Adapt to the actual repository, keeping changes small:
- `MainActivity.kt`: lifecycle, permissions, native/WebView interface.
- `WifiSync.kt` (or small equivalent native module): discovery, transport, connection/session lifecycle.
- `app.js`: shared snapshot hooks, synchronization state, and UI integration.
- `index.html`: synchronization subsection in Settings.
- `style.css`: existing styling plus only necessary new rules.
- `calculator.js`: ideally unchanged; retain current calculation behavior.
- `AndroidManifest.xml`: necessary permissions only.

Reuse existing schema, persistence and validation. Choose any small additional helpers only where they reduce complexity or enable adequate testing. Avoid frameworks, sprawling abstractions, dependencies without a concrete need, and unrelated refactoring.

## 14. Testing

Extend the existing automated test suite. Include, as applicable:

- Baseline calculator, UI and persistence tests remain passing.
- Revision increments only after real committed shared changes; local-only changes do not advance revision.
- Deterministic hashes and snapshot validation.
- Migration of existing stored records and legacy backup/restore.
- Initial pairing/trust, rejection of unauthorized peers, revocation and re-pairing.
- Valid sync initiated from either role; administrator remains sole writer.
- Identical/repeated requests; no duplicate records or changes.
- Equal revision with different content; viewer ahead; wrong ledger.
- Unsupported schemas/protocols; invalid types, payload lengths and hashes.
- Truncated transfer, timeout, disconnect, lost acknowledgement, storage failure and retry.
- Snapshot consistency during administrator edits; concurrent/stale commits.
- Preservation of recipient role, keys, local settings and manual backups.
- Discovery lifecycle, peer disappearance, permission denied, unavailable Wi-Fi.
- UI states including disabled button, failure, and successful sync.

Run existing Node tests, Android unit tests, Gradle lint and release build using the repository's actual commands. Report results honestly, including unavailable build tools or devices.

### Manual acceptance checklist (Galaxy S26 + Galaxy S23)

- [ ] Export a backup on both phones before installing the update.
- [ ] Update both installed applications; check that existing records survive.
- [ ] Verify full offline functionality without Wi-Fi.
- [ ] Join the same home network; launch both applications.
- [ ] Open Settings; verify peer names, unpaired state and initial pairing prompts.
- [ ] Pair the devices and verify trust persists after app restart.
- [ ] Add a test payment and a test calendar change on the administrator; sync from each phone in separate trials.
- [ ] Verify the same records, balance, attendance, and shared settings on both.
- [ ] Repeat sync with unchanged records; verify no duplicate payments.
- [ ] Confirm the viewer remains read-only and its local settings remain intact.
- [ ] Close or background one application; verify unavailable state and disabled button.
- [ ] Interrupt Wi-Fi during a transfer; verify existing records remain usable; reconnect and retry.
- [ ] Revoke trust; verify data transfer is blocked until pairing is performed again.
- [ ] Confirm manual backup export and restoration still work.
- [ ] Remove temporary test records on the administrator and sync again.

Do not claim physical-device testing unless those checks were actually performed.

## 15. Delivery and acceptance criteria

The feature is complete when:
- Both phones retain the existing offline experience and data.
- Settings automatically lists a compatible nearby device and disables Synchronize if one is not available or trusted.
- Pairing protects data from other network clients.
- Manual synchronization works when both applications are open on the same local network.
- Either phone can initiate sync; only authoritative administrator data updates the viewer.
- Both phones calculate the same balance and calendar after a successful synchronization.
- Repeated, invalid, unauthorized or interrupted transfers cannot silently corrupt records.
- Automated tests pass and APK/release build status is confirmed.

After implementation:
1. Summarize the actual design, modified/new files, pairing mechanism and any decisions or deviations.
2. Report test/build results and remaining limitations.
3. Give the two-phone manual test instructions.
4. Update `CLAUDE.md` and relevant project documentation concisely.
5. Leave unrelated files, configuration, repository history and signing credentials untouched. Do not publish or push unless separately authorized.

## Out of scope

Cloud sync, automatic syncing on discovery, background synchronization, Bluetooth fallback, multi-writer editing, conflict merging, incremental transaction replication, account registration, push notifications, telemetry, publishing to Google Play, and unrelated application redesigns.

Implement the smallest secure solution that meets these requirements. Prefer explicit errors and recoverable storage over convenience that risks payment data integrity.
