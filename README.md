# FamTally — check before you pay

FamTally is a mobile-first, offline-friendly **monthly household budget** for families, students and first-job earners. Scan a merchant UPI QR (or upload an image / type the details), see what the purchase leaves in this calendar month's household budget, and decide while you can still skip it.

The app has two modes:

- **Single-device ledger** — the original browser-only experience. Everything stays in `localStorage`; no server, account or API key is required.
- **Shared household ledger** — optional. Two people sign in separately, one creates a household and sends an expiring invite, and both sessions sync monthly limits and confirmed expenses. The server enforces household membership and attributes every new entry to the signed-in member.

## Run locally

### Single-device mode (no backend)

```bash
cd /home/lennox/Desktop/FamTally
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://localhost:8000/>. A local server is needed because the app uses ES modules and loads the local QR decoder and demo QR images. Camera scanning needs `localhost` or HTTPS; without a camera, use **Upload QR image** or **Enter UPI details manually**.

No install step is required. The only third-party runtime file is the vendored QR decoder `vendor/jsQR.js` (Apache-2.0, see `vendor/jsQR.LICENSE`).

### Shared household mode (Node backend)

Requires **Node 24+** (tested on Node 24.24.0) because the server uses the built-in `node:sqlite` module. On Node 22.5–23 you may need to start it with `node --experimental-sqlite server.mjs`. There is **no npm install and no build step**.

```bash
cd /home/lennox/Desktop/FamTally
node server.mjs
```

Open <http://127.0.0.1:8787/>. The server serves the app and the `/api/*` routes from the same origin, creates `data/famtally.sqlite` automatically, and prints the address it is listening on.

Configuration is read from process environment variables (see `.env.example`; no secrets belong in the repo):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `FAMTALLY_DB` | `./data/famtally.sqlite` | SQLite database path (gitignored) |
| `INVITE_TTL_MINUTES` | `1440` | Default invite lifetime (24 hours); the UI can request 1 hour, 24 hours or 7 days |
| `SESSION_DAYS` | `30` | Session cookie lifetime |
| `COOKIE_SECURE` | `0` | Set to `1` when serving over HTTPS |
| `APP_ORIGIN` | empty | Optional public origin for CSRF checks behind a reverse proxy, e.g. `https://famtally.example` |

If you keep local settings in `.env`, run `node --env-file=.env server.mjs` (Node 20.6+). The server does not load `.env` automatically.

**Production notes:** put the server behind HTTPS (for example a TLS reverse proxy), set `COOKIE_SECURE=1` and `APP_ORIGIN=https://your-domain`, keep `FAMTALLY_DB` on persistent storage, and back up the SQLite file. Passwords are hashed with scrypt; session tokens are random and stored hashed; invite tokens are stored hashed and returned only once when created. No API keys or other secrets are stored in the client or repository.

## Demo in 30 seconds (single-device)

1. On first open, FamTally asks you to set **monthly limits** before applying a budget. Suggested limits are prefilled; set **Groceries & Bakery** to **₹5,000** and tap **Save monthly budget**.
2. Open **Try synthetic demo QR codes** and pick **Bakery ₹140 · Sunrise Bakery**, or upload `demo-qr/bakery-140.png`. The category is suggested as **Groceries & Bakery**; you can change it.
3. Tap **Check budget**: before purchase **₹5,000.00 left**, after purchase **₹4,860.00 left**.
4. Tap **Open UPI app**. On a desktop browser with no UPI app, the manual-checkout fallback appears; tap **Mark as paid**. Groceries & Bakery now shows **₹140.00 spent** and **₹4,860.00 left**; the household total shows **₹140.00 spent** and **₹22,860.00 left**.
5. Reload the page: the ₹140 spend and ₹4,860 remaining persist.
6. Tap **Skip** instead of paying: spending stays unchanged and the savings goal increases by ₹140.
7. Use **Log cash or an already-paid expense** for cash, card or UPI payments already made. Choose **Cash** or **Already paid** and a date. Previous-month entries are available from the **Month** filter in **Recent activity**.
8. **Try the sample (₹140 bakery)** runs the same ₹5,000 groceries / ₹140 bakery flow in an isolated in-memory demo. It never writes to real storage.

## Shared household acceptance demo

1. Start the backend with `node server.mjs` and open <http://127.0.0.1:8787/> in browser session A.
2. Open **Family**, create an account (for example **Asha**), then create a household (for example **Sharma family**).
3. Open **Budget**, set **Groceries & Bakery** to **₹5,000**, and tap **Save monthly budget**.
4. Open **Family**, choose an invite expiry (default 24 hours), tap **Create invite**, and copy the invite link.
5. In a separate browser session B (another browser or a private window), open the invite link. Create a second account (for example **Ravi**) and tap **Accept invite**.
6. In session B, open **Scan** and tap **Try the sample (₹140 bakery)**. In shared-household mode this sample is a quick ₹140 bakery entry: the note says it will record to the shared household. Tap **Simulate UPI app** → **Simulate returning to FamTally** → **Mark as paid**.
7. Both sessions now show **₹140.00 spent**, **₹4,860.00 left** for Groceries & Bakery, and **Added by Ravi** in activity. Reload both sessions: the values and attribution persist.
8. A third session that is not a member cannot see the household in the UI, and direct API reads/writes return **403**.
9. Double-tapping **Mark as paid** (or repeating the same entry ID) records only one expense. The server enforces this with a `(household_id, id)` primary key and returns `duplicate: true` for a repeat.

### How the shared ledger behaves

- **Separate authentication** — email + password accounts; sessions use an `HttpOnly`, `SameSite=Lax` cookie. Passwords are hashed with scrypt and never stored in plaintext.
- **Households and expiring invites** — the creator is the owner and can create single-use invites that expire after 1 hour, 24 hours or 7 days. Expired, revoked and already-used invites are rejected by the server. The invite link is shown once when created (only its hash is stored), so create a fresh invite if you lose it.
- **Server-enforced membership** — every household read and write checks the authenticated session and household membership. Non-members get `403`; unauthenticated requests get `401`. Only the owner can create/list/revoke invites.
- **Member attribution** — the server ignores any client-supplied member fields and stamps each new entry with the authenticated member's ID and name. Activity shows **Added by &lt;name&gt;**.
- **Sync** — monthly limits, goal, confirmed expenses and skipped entries are stored server-side. Sessions poll every 2.5 seconds, refresh on focus/visibility, and refresh after every write; reloading fetches the latest server state.
- **Single-device ledger stays intact** — the existing `ruk-ja-v1` localStorage ledger is never overwritten or deleted by signing in, creating/joining a household, or switching views. Use **Ledger being viewed** on the Family screen to switch between **This device only** and a shared household.
- **Explicit transfer** — creating or joining a household does **not** upload the local ledger. The Family screen has **Copy this device’s ledger to household**, which shows a confirmation box first. It copies the device’s monthly limits/goal (if configured) and merges expenses by ID, attributing imported entries to the signed-in member. Local data remains on the device.
- **Reused budget and UPI flow** — shared mode uses the same `budget.mjs` calculations and the same QR → details → budget check → UPI handoff → **Mark as paid** confirmation flow. In single-device mode the sample remains isolated; in shared mode the sample button records the ₹140 bakery expense to the shared household only after the explicit **Mark as paid** tap.
- **Duplicate confirmation** — the client guards double taps, and the server is idempotent by entry ID. A duplicate confirmation returns the existing entry and does not add a second expense.
- **Pending handoff restore** — a pending UPI handoff stores which household it belongs to, so reloading and then tapping **Mark as paid** records to the correct shared household.

## What the workflow does

- **Calendar-month household budgets**
  - Budgets reset on the 1st of each calendar month (local time), not every Monday.
  - Categories: **Groceries & Bakery, Fuel, Bills, Household, Eating Out, Transport, Health, School & Kids, Personal Care, Other**.
  - The budget section shows the current month, the household total (monthly budget, spent, remaining), and per-category limit, spent and remaining with progress bars.
  - Limits are editable in **Edit monthly limits and goal**.
- **Set monthly limits before applying a new budget**
  - Fresh users and users with old weekly limits are asked to review and save monthly limits first. Suggested limits are prefilled but not applied until **Save monthly budget** is tapped.
  - Budget checks are blocked with a clear message until monthly limits are saved.
  - Existing expense history is preserved. Old weekly categories are mapped for counting and labelled in history: Food → Eating Out, Travel → Transport, Shopping → Household, Other → Other.
- **Category suggestions**
  - A QR or description that identifies a bakery suggests **Groceries & Bakery**; a petrol station suggests **Fuel**; electricity/water/broadband suggests **Bills**; cafés/restaurants suggest **Eating Out**; book/school shops suggest **School & Kids**; and so on.
  - The suggestion is only a default: the category select can always be changed before checking the budget.
- **Manual logging**
  - **Log cash or an already-paid expense** records a paid expense immediately with a method (**Cash** or **Already paid**) and a date.
  - Today's entries count in the current month; a previous-month date is stored in that month and leaves current-month totals unchanged.
  - Activity tags show **Cash · logged** or **Already paid · logged**.
- **UPI QR checkout**
  - Camera scanning (`getUserMedia` + `BarcodeDetector`/vendored `jsQR`), QR image upload, manual UPI entry and pasted UPI links.
  - Actionable errors for unreadable images, website links, non-UPI schemes, missing/invalid payee addresses, invalid amounts, duplicate payee/amount fields, non-INR currencies, and VPA-only QRs.
  - Fixed-amount and signed QRs are handed off byte-for-byte; unsigned QRs without an amount get `am=<checked amount>` appended; signed QRs without an amount go straight to manual checkout.
  - PIN entry and payment authorization stay inside the UPI app. FamTally never asks for a PIN.
- **Skip vs pay**
  - **Skip** records only a `skipped` entry toward the savings goal. It never records a spend, never changes category spending, and never moves money.
  - **Open UPI app** is an explicit tap. Returning to FamTally or reloading while a handoff is pending shows **Payment not verified** with **Mark as paid** and **Cancel**.
  - Only **Mark as paid** records the expense, once, labeled `user-confirmed`; **Cancel** records nothing.
- **History and persistence**
  - Real activity, limits and goal use the existing `ruk-ja-v1` localStorage key; old entries remain readable.
  - A pending handoff is stored in `ruk-ja-pending-v1` so a reload restores the confirmation panel.
  - **Recent activity** has a **Month** filter listing the current month and every month with entries, so previous months remain accessible after the calendar rolls over.
  - The sample never writes to either key in single-device mode.

## Tests

Unit and server integration tests (Node's built-in test runner, no dependencies):

```bash
node --test tests/unit.test.mjs tests/ledger.test.mjs tests/server.test.mjs
```

They cover amount parsing, calendar-month boundaries, monthly remaining balances, household totals, skip/goal math, the ₹5,000 groceries / ₹140 bakery numbers, next-month fresh totals, legacy category mapping, category suggestions, UPI URI parsing and error codes, byte-for-byte preservation of fixed/signed handoffs, amount appending for unsigned QRs, manual payments, VPA validation, shared-ledger validation, authentication, membership enforcement, expiring/single-use invites, member attribution, duplicate-entry idempotency, and explicit ledger transfer.

Browser end-to-end tests (Playwright for Python):

```bash
pip install playwright
playwright install chromium firefox
python3 tests/e2e.py chromium          # single-device, needs python http.server on :8000
python3 tests/e2e.py firefox
python3 tests/e2e.py brave             # uses /usr/bin/brave-browser if present
python3 tests/e2e_shared.py chromium   # starts its own Node server + temp DB
python3 tests/camera_fake.py           # Chromium fake video device + ffmpeg
```

If port 8000 is already in use for the single-device suite, start the static server on another port and set `FAMTALLY_BASE`, for example:

```bash
python3 -m http.server 8001 --bind 127.0.0.1
FAMTALLY_BASE=http://127.0.0.1:8001/ python3 tests/e2e.py chromium
```

The single-device E2E suite uses only synthetic QR images from `demo-qr/` and simulated payments. It covers monthly setup, legacy history migration, the ₹5,000 groceries / ₹140 bakery demo with reload persistence, skip leaving spending unchanged, bakery/petrol category suggestions and correction, manual cash and already-paid logging, December → January rollover with previous-month history, fixed/missing amounts, invalid/unsupported QRs, manual entry and pasted links, signed QRs, blocked handoff fallback, cancellation, double taps, return without reload, pending-handoff restore after reload, sample isolation, and camera permission/no-camera errors. `tests/camera_fake.py` exercises the real camera scan loop with a synthetic QR video (not a physical camera).

The shared-household E2E suite starts its own Node server with a temporary SQLite database and covers the full acceptance demo (₹5,000 grocery limit, expiring invite, second session accepting, ₹140 sample bakery expense, member attribution, ₹140 spent / ₹4,860 left after reload in both sessions), non-member read/write rejection, duplicate confirmation, explicit local-ledger transfer with the local ledger left intact, expired-invite UI handling, and shared pending-handoff restore after reload.

## UPI handoff test report

See [`docs/UPI-HANDOFF-REPORT.md`](docs/UPI-HANDOFF-REPORT.md) for exactly which browsers and devices were tested, what was simulated, and what was **not** tested (no physical Android/iOS device with a real UPI app was available in this environment).

Short version:

| Environment | Browser | What was actually tested |
| --- | --- | --- |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Chromium 161.0.8219.4 | Full single-device E2E suite (292 checks), including monthly budgets, category suggestions, manual logging, month rollover, desktop new-tab `upi://` attempt → manual fallback, simulated return, reload restore, mobile-UA same-tab path, and fake-camera scan |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Firefox 162.0.1 | Full single-device E2E suite (292 checks), same monthly/handoff/fallback/return/reload coverage; camera error paths only |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Brave 159.0.8154.113 | Desktop single-device E2E suite (286 checks), including monthly budgets, manual logging, month rollover, new-tab `upi://` attempt → manual fallback, simulated return, reload restore, double taps, camera error paths |
| Physical Android / iOS device with GPay, PhonePe, Paytm or BHIM | — | **Not tested.** No such device or UPI app was available. The `upi://` URI generation and preservation are unit-tested, but real OS-level app launch and real payment authorization were not exercised. |

## Sarvam development note

The hackathon build was developed in OpenCode using the Sarvam provider. The app has **no runtime dependency on Sarvam or any API key**. `tools/sarvam_dev.py` is an optional development helper that uses the `sarvamai` SDK (`sarvam-105b-conversations`) to review the app's microcopy and propose extra synthetic QR edge cases when `SARVAM_API_KEY` is set in `.env`. No `.env` or `SARVAM_API_KEY` was present in this workspace, so the helper was not called and no Sarvam-generated content is included. Add a key locally and run `python3 tools/sarvam_dev.py` to generate `docs/sarvam-review.md`; never commit `.env`.

## Files

- `index.html`, `styles.css`, `app.mjs` — the app (single-device and shared-household UI).
- `budget.mjs` — calendar-month budget logic, household categories, suggested limits, legacy category mapping and category suggestions.
- `upi.mjs` — UPI QR parsing, validation, handoff URI building and manual payment creation.
- `ledger.mjs` — server-side validation/normalisation for shared budgets, entries and explicit imports.
- `server.mjs` — Node built-in HTTP + SQLite backend for accounts, sessions, households, invites, membership checks, entries and static file serving.
- `.env.example` — non-secret backend configuration reference.
- `vendor/jsQR.js`, `vendor/jsQR.LICENSE` — vendored QR decoder.
- `demo-qr/` — synthetic QR images and their payloads (`demo-qr/README.md`), including bakery, petrol, electricity and grocery examples.
- `tools/make_demo_qrs.py` — regenerates the synthetic QR images.
- `tools/sarvam_dev.py` — optional Sarvam-assisted copy review helper.
- `tests/unit.test.mjs`, `tests/ledger.test.mjs`, `tests/server.test.mjs`, `tests/e2e.py`, `tests/e2e_shared.py`, `tests/camera_fake.py` — unit, server integration, browser and fake-camera tests.
- `docs/UPI-HANDOFF-REPORT.md` — handoff test report.
