# Daycare spending tracker | Android v1

One child, one provider, USD 47.00 per billable day. Manual cash entries only. The same signed APK runs on two phones. Everything works in airplane mode. No accounts, server, bank connections, ads, reminders, public holidays or variable rates.

## 1. Setup

- First launch asks for the first day to track (default today, explicit confirm) and an optional opening credit. (The restore-from-file shortcut was removed when Wi-Fi sync arrived: a new phone sets up, becomes read-only and syncs.)
- Monday to Friday are billable; weekends are off. Closures and absences cost zero. A one-day override allows weekend care.
- Opening credit is separate from cash history. For existing debt, start at the earliest unpaid date and enter any partial credit as opening credit.
- Balance can correct the start date and opening credit after a preview of coverage and debt before and after. Payments and exceptions are kept; exceptions before the start are ignored.

## 2. Calendar tab

Current month with previous, next and Today controls, weekday headings, legend and the same coverage summary as Balance. Today is outlined independently of status. Each day has symbols as well as colour and an accessible label (date, status, note).

| Day | Treatment |
| --- | --- |
| Before tracking | Dim, disabled |
| Weekend by default | Muted |
| Skipped or closed | Dash, note icon if a note exists |
| Fully funded | Check mark |
| Unfunded through today | Due marker |
| Unfunded future | Plain |

Tapping a tracked date opens a sheet with the full date, status and note, plus "Didn't come", "Daycare closed", "Billable", "Use usual schedule", a multiline note, Save and Cancel. Future dates are allowed. "Use usual schedule" clears the override but keeps the note unless the user clears it. An edit replaces the day's prior choice. Both tabs update immediately; the selected month is kept.

## 3. Balance tab

Leads with **Paid until Tue, Dec 22, 2026 (inclusive)** and **Leftover balance $6.00** (for $100 from Monday Dec 21, today Dec 21) with the note "after reserving all fully covered days". With no covered day: "No fully paid days yet". When behind: **Amount due through today** prominently, and the remainder labelled "Applied toward next unpaid day".

Then total cash paid, opening credit separately, and a newest-first payment history. Add payment: editable date (default today, never in the future), USD amount with up to two decimals, optional note. Reject invalid or overflowing input, prevent double saves, allow distinct same-day payments, warn (with confirm) on a matching date and amount. Edit, and delete with confirmation. Cancel changes nothing.

## 4. Calculation (`calculator.js`)

Pure functions with explicit today, start, opening cents, payment cents and per-date overrides. Dates are ISO `YYYY-MM-DD` civil dates in the daycare zone (default America/New_York), never shifted by travel. "Today" refreshes on resume and every 30 seconds.

1. Total = opening + payments (integer cents, bounded). Whole days = floor(total / 4700); remainder = total mod 4700. Credit goes to the earliest billable day first, including arrears; payment dates only document receipt.
2. From the start date, the Nth billable date is the inclusive paid-through date (none for N = 0). Skip/closed beat weekdays; explicit billable beats weekends.
3. Due = max(0, billable days through today x 4700 - total). Today is charged unless skipped. Zero before the start.
4. Funded dates are billable dates from the start through the paid-through date. Skipping a paid date moves coverage forward; restoring reverses it; a skip after the cutoff changes nothing.
5. Counting uses complete weeks plus override adjustments and a binary search, so large amounts never loop. Unsupported amounts or date ranges are rejected before saving.

## 5. Storage and two phones

Files in `app/src/main/assets/`: `index.html`, `style.css`, `app.js`, `calculator.js`. Loaded from `https://appassets.androidplatform.net/assets/index.html` with WebViewAssetLoader. One localStorage record `daycare.ledger`: `version`, `readOnly`, `updatedAt`, `settings {start, openingCents, zone}`, `payments [{id, date, cents, note, createdAt}]`, `overrides {date: {status, note}}` (status default/skipped/closed/billable; a default without a note is dropped). No computed values are stored.

- Validate on load; on corruption or an unknown version keep the original, offer raw export and explicit restore, never reset. Save by building a candidate, validating, and one `setItem` in try/catch; on failure keep the previous data and the open form. Refuse to overwrite storage that changed since it was loaded.
- Keep key, origin and application ID stable across releases. Uninstalling or clearing app data erases the ledger; the other phone's synchronized copy is the backup.
- Manual Wi-Fi sync between the two phones (and its record v2 / snapshot v2 changes) is specified in [WIFI_SYNC_PLAN.md](WIFI_SYNC_PLAN.md) and documented in the top-level README. There is no cloud sync. One phone edits. A versioned JSON snapshot (settings, payments, IDs, notes, overrides, export time; it is readable and private) can be exported and restored through the Android file picker only from the "Saved data cannot be used" screen, using a narrow WebKit message listener limited to the app origin and main frame. Browsers use download and a file input.
- Restore validates schema, amounts, dates, unique IDs and days, totals and future-dated payments, previews current vs incoming counts and totals, warns on an older snapshot, offers to export current data first, and needs explicit confirmation. It replaces everything in one write (never merges), makes the receiving phone read-only (a local role, not exported), and leaves the old ledger intact on any failure. Re-importing cannot duplicate payments. To switch writers, synchronize, then switch editing off on the old writer and on for the new one in Settings.

## 6. Build and release checks

1. `node --test tests/*.test.mjs` (logic and headless-browser UI tests, Node only), then `.\gradlew.bat testDebugUnitTest lintDebug assembleDebug`.
2. `.\gradlew.bat assembleRelease` with signing configured outside the repo; verify with apksigner; increase versionCode for updates; back up the key. Install updates over the old app with the same key.
3. On both phones, check offline launch, readable dates, note editing on the writer, rotation, restart, transfer and an in-place update that keeps records. Mark unperformed checks pending.

## 7. Minimum calculation tests

Start and today are Monday Dec 21, 2026 unless stated. Each row is independent.

| Input | Paid through | Remainder | Due today |
| --- | --- | ---: | ---: |
| No cash | None | $0 | $47 |
| $46.99 | None | $46.99 | $0.01 |
| $47 | Dec 21 | $0 | $0 |
| $100 | Dec 22 | $6 | $0 |
| $100, skip Dec 22 | Dec 23 | $6 | $0 |
| $100, skip Dec 23 | Dec 22 | $6 | $0 |
| $100, today Dec 23 | Dec 22 | $6 | $41 |
| $100 + $41, today Dec 23 | Dec 23 | $0 | $0 |
| $235, closed Dec 25 | Dec 28 | $0 | $0 |
| $235, closed Dec 25, billable Dec 26 | Dec 26 | $0 | $0 |

Also test future and weekend starts, year rollover, leap day, daylight saving, restoring an absence, correcting and deleting payments, and opening credit plus cash. Funded days x 4700 + remainder must equal total cents. Compare the optimized counting with a day-by-day reference over random schedules.
