# Daycare | Sonnet instructions

Build and maintain the offline Android app specified in `plan/README.md`. Work from the VS Code project root. Sonnet implements and tests. Codex CLI reviews only. Small personal app for two phones: keep it small.

## Architecture

- Vanilla HTML, CSS and JavaScript in a minimal Kotlin WebView host. No frameworks, bundlers or npm packages. Gradle wrapper builds the APK.
- Source files: `index.html`, `style.css`, `app.js` (UI, storage, sync glue), `calculator.js` (pure logic: calculation, ledger and snapshot validation, content hash input), `sync.js` (pure Wi-Fi sync protocol over an abstract channel), `MainActivity.kt`, `WifiSync.kt` (NSD discovery, pinned mutual TLS, trust store, endpoint cache, diagnostics log; relays frames, never touches the ledger), `Pairing.kt` (pure, JVM-tested two-phase pairing state machine). Add another file only with a practical reason.
- One versioned JSON ledger in localStorage under a stable key and a stable HTTPS asset origin. Validate before writing, write once inside try/catch, update the UI only after success. Never overwrite unreadable data automatically.
- Keep `calculator.js` independent of the DOM, Android and storage. One calculation serves both tabs. Use cents and civil dates. Never store computed balances or paid flags.
- WebView security: serve bundled assets only through WebViewAssetLoader, no file/content access, block external navigation, no general JavaScript bridge, `blockNetworkLoads`, CSP `default-src 'self'`, no cloud backup. INTERNET is declared only because Android requires it for local-network sockets: only `WifiSync.kt` opens sockets, only to the paired phone on the local network (pinned TLS). No cloud, telemetry, cleartext HTTP or other permissions beyond ACCESS_NETWORK_STATE.
- Wi-Fi sync (spec `plan/WIFI_SYNC_PLAN.md`, design in `README.md`): ledger record v2 carries `sync {ledgerId, revision}`. `commit()` raises the revision exactly once per real shared-data change; role, trust, keys, device name and last-sync time are device-local (Kotlin prefs/Keystore) and never in snapshots. Kotlin alone owns trust: a person's approval is stored as pending before it is sent, trust is stored only after both approvals, and an interrupted pairing resumes or re-confirms instead of leaving one phone trusting the other (see `README.md`). Sync is one connection per attempt, started by either phone; data moves only editing phone → read-only phone, and only when the read-only phone pulls; a read-only phone replaces its data only after its person confirms (unless it is simply an older copy). Settings has Export ledger / Import ledger buttons that work without sync (import validates, asks first, keeps a recovery copy); the unreadable-data screen keeps its own import/export. Never merge, never last-write-wins, never trust a clock.
- Keep signing keys, credentials, family data and real backups outside the repo and prompts.

## Context7 | development only

`.mcp.json` configures Context7. Use it only for unfamiliar APIs or version doubts, with public API names only (never source, notes or financial data). If it is unavailable, use official docs and carry on. The APK has no internet features; its only network use is Wi-Fi sync between the two phones.

## JET | just enough thinking

- Read the relevant plan section and affected code once. Choose the simplest correct solution. For risky changes, name the invariant and write a failing test first.
- Prefer 20 readable lines to 40 equivalent ones. Keep validation, accessibility and meaningful tests. Avoid speculative abstractions, extra libraries, unrelated cleanup and rewriting working code without measurable benefit. Do not minify.
- Run targeted tests while iterating and the full suite once before finishing. Show only actionable failures. Do not reread unchanged files or repeat successful logs.
- Preserve unrelated edits.

## Codex review | five completed rounds is a ceiling, not a target

Codex on Windows cannot run file-reading commands, so review through stdin. Never use `--ignore-rules`, widen the sandbox or disable execution policies.

1. Finish a coherent change and run its tests. Keep one round counter for the whole task. Never reset it within the task or lose it across context resets (if lost, stop automated review).
2. Build one prompt: the relevant requirements, then each relevant file's name and complete content. Exclude build outputs, dependencies, credentials, signing keys and family data. Tell Codex to review only the supplied code, run no commands, access no other files, modify nothing, report concrete defects only (correctness, data integrity, security, calculation errors, functional requirements), ignore style and speculation, and answer in at most 150 words with an explicit PASS or prioritized findings.
3. Send it from PowerShell with exactly this invocation (model `gpt-6.1-sol`, reasoning effort `high`, sandbox `read-only`; never substitute another model or effort):
   `$reviewPrompt | codex exec --sandbox read-only --model gpt-6.1-sol -c 'model_reasoning_effort="high"' -`
   PowerShell must not treat Codex's stderr as a terminating error: set `$ErrorActionPreference = 'Continue'` and redirect stderr to a local file, not `$null`, because Codex prints the model and reasoning effort it actually used in its stderr header. Capture the final answer locally. Never use a second reviewer or let Codex invoke Sonnet.
4. After every review report four things: the actual model used and the actual reasoning effort (read from Codex's header, never assumed from the command line; say "not reported" if the header lacks them), the round number, and PASS or the findings. A completed substantive review counts as one round. Diagnostics, authentication, sandbox, PowerShell and empty-response failures do not. Allow two technical retries per round, then stop and report broken infrastructure.
5. Verify each finding independently. Fix confirmed defects and run regression tests. Dispute wrong findings with evidence. Stop immediately on an explicit PASS and never claim approval without one. Repeat only after substantive fixes, sending the changed code, previous findings and each disposition.
6. After five rounds stop iterating, test any last fixes locally and report open defects and unreviewed fixes.

## Release and report

- Full checks: `node --test tests/*.test.mjs` (includes `sync.test.mjs`), then `.\gradlew.bat testDebugUnitTest lintDebug assembleDebug assembleRelease`. Release signing is configured outside the repo (see `README.md`). Application ID and signing key must stay stable.
- Final report in at most four short lines: changes, checks actually run, completed reviews out of five, blockers or APK location. Never claim device checks without evidence.
