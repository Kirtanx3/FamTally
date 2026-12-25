# FamTally — check before you pay

FamTally is a mobile-first, offline-friendly **monthly household budget** for families, students and first-job earners. Scan a merchant UPI QR (or upload an image / type the details), see what the purchase leaves in this calendar month's household budget, and decide while you can still skip it.

The app runs entirely in the browser. **No API key, build step or network service is required.**

## Run locally

```bash
cd /home/lennox/Desktop/FamTally
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://localhost:8000/>. A local server is needed because the app uses ES modules and loads the local QR decoder and demo QR images. Camera scanning needs `localhost` or HTTPS; without a camera, use **Upload QR image** or **Enter UPI details manually**.

No install step is required. The only third-party runtime file is the vendored QR decoder `vendor/jsQR.js` (Apache-2.0, see `vendor/jsQR.LICENSE`).

## Demo in 30 seconds

1. On first open, FamTally asks you to set **monthly limits** before applying a budget. Suggested limits are prefilled; set **Groceries & Bakery** to **₹5,000** and tap **Save monthly budget**.
2. Open **Try synthetic demo QR codes** and pick **Bakery ₹140 · Sunrise Bakery**, or upload `demo-qr/bakery-140.png`. The category is suggested as **Groceries & Bakery**; you can change it.
3. Tap **Check budget**: before purchase **₹5,000.00 left**, after purchase **₹4,860.00 left**.
4. Tap **Open UPI app**. On a desktop browser with no UPI app, the manual-checkout fallback appears; tap **Mark as paid**. Groceries & Bakery now shows **₹140.00 spent** and **₹4,860.00 left**; the household total shows **₹140.00 spent** and **₹22,860.00 left**.
5. Reload the page: the ₹140 spend and ₹4,860 remaining persist.
6. Tap **Skip** instead of paying: spending stays unchanged and the savings goal increases by ₹140.
7. Use **Log cash or an already-paid expense** for cash, card or UPI payments already made. Choose **Cash** or **Already paid** and a date. Previous-month entries are available from the **Month** filter in **Recent activity**.
8. **Try the sample (₹140 bakery)** runs the same ₹5,000 groceries / ₹140 bakery flow in an isolated in-memory demo. It never writes to real storage.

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
  - The sample never writes to either key.

## Tests

Unit tests (Node's built-in test runner, no dependencies):

```bash
node --test tests/unit.test.mjs
```

They cover amount parsing, calendar-month boundaries, monthly remaining balances, household totals, skip/goal math, the ₹5,000 groceries / ₹140 bakery numbers, next-month fresh totals, legacy category mapping, category suggestions, UPI URI parsing and error codes, byte-for-byte preservation of fixed/signed handoffs, amount appending for unsigned QRs, manual payments, and VPA validation.

Browser end-to-end tests (Playwright for Python):

```bash
pip install playwright
playwright install chromium firefox
python3 tests/e2e.py chromium
python3 tests/e2e.py firefox
python3 tests/e2e.py brave      # uses /usr/bin/brave-browser if present
python3 tests/camera_fake.py    # Chromium fake video device + ffmpeg
```

If port 8000 is already in use, start the server on another port and set `FAMTALLY_BASE`, for example:

```bash
python3 -m http.server 8001 --bind 127.0.0.1
FAMTALLY_BASE=http://127.0.0.1:8001/ python3 tests/e2e.py chromium
```

The E2E suite uses only synthetic QR images from `demo-qr/` and simulated payments. It covers monthly setup, legacy history migration, the ₹5,000 groceries / ₹140 bakery demo with reload persistence, skip leaving spending unchanged, bakery/petrol category suggestions and correction, manual cash and already-paid logging, December → January rollover with previous-month history, fixed/missing amounts, invalid/unsupported QRs, manual entry and pasted links, signed QRs, blocked handoff fallback, cancellation, double taps, return without reload, pending-handoff restore after reload, sample isolation, and camera permission/no-camera errors. `tests/camera_fake.py` exercises the real camera scan loop with a synthetic QR video (not a physical camera).

## UPI handoff test report

See [`docs/UPI-HANDOFF-REPORT.md`](docs/UPI-HANDOFF-REPORT.md) for exactly which browsers and devices were tested, what was simulated, and what was **not** tested (no physical Android/iOS device with a real UPI app was available in this environment).

Short version:

| Environment | Browser | What was actually tested |
| --- | --- | --- |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Chromium 161.0.8219.4 | Full E2E suite (292 checks), including monthly budgets, category suggestions, manual logging, month rollover, desktop new-tab `upi://` attempt → manual fallback, simulated return, reload restore, mobile-UA same-tab path, and fake-camera scan |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Firefox 162.0.1 | Full E2E suite (292 checks), same monthly/handoff/fallback/return/reload coverage; camera error paths only |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Brave 159.0.8154.113 | Desktop E2E suite (286 checks), including monthly budgets, manual logging, month rollover, new-tab `upi://` attempt → manual fallback, simulated return, reload restore, double taps, camera error paths |
| Physical Android / iOS device with GPay, PhonePe, Paytm or BHIM | — | **Not tested.** No such device or UPI app was available. The `upi://` URI generation and preservation are unit-tested, but real OS-level app launch and real payment authorization were not exercised. |

## Sarvam development note

The app has **no runtime dependency on Sarvam or any API key**. `tools/sarvam_dev.py` is an optional development helper that uses the `sarvamai` SDK (`sarvam-105b-conversations`) to review the app's microcopy and propose extra synthetic QR edge cases when `SARVAM_API_KEY` is set in `.env`. In this workspace `.env` contained an empty `SARVAM_API_KEY=`, so the helper was run and skipped without making an API call; no Sarvam-generated content is included. Add a key and run `python3 tools/sarvam_dev.py` to generate `docs/sarvam-review.md`.

## Files

- `index.html`, `styles.css`, `app.mjs` — the app.
- `budget.mjs` — calendar-month budget logic, household categories, suggested limits, legacy category mapping and category suggestions.
- `upi.mjs` — UPI QR parsing, validation, handoff URI building and manual payment creation.
- `vendor/jsQR.js`, `vendor/jsQR.LICENSE` — vendored QR decoder.
- `demo-qr/` — synthetic QR images and their payloads (`demo-qr/README.md`), including bakery, petrol, electricity and grocery examples.
- `tools/make_demo_qrs.py` — regenerates the synthetic QR images.
- `tools/sarvam_dev.py` — optional Sarvam-assisted copy review helper.
- `tests/unit.test.mjs`, `tests/e2e.py`, `tests/camera_fake.py` — unit, browser and fake-camera tests.
- `docs/UPI-HANDOFF-REPORT.md` — handoff test report.
