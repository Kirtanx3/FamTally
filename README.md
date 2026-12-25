# Ruk Ja — check before you pay

Ruk Ja is a mobile-first, offline-friendly budget check for students and first-job earners. Scan a merchant UPI QR (or upload an image / type the details), see what the purchase leaves in this week's budget, and decide while you can still skip it.

This milestone extends the original Ruk Ja app with a full UPI QR workflow. It reuses the existing `budget.mjs` logic, the `ruk-ja-v1` local data, and the before/after purchase display. **The finished app runs without any API key, build step, or network service.**

## Run locally

```bash
cd /home/lennox/Desktop/Sarvam
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://localhost:8000/>. A local server is needed because the app uses ES modules and loads the local QR decoder and demo QR images. Camera scanning needs `localhost` or HTTPS; without a camera, use **Upload QR image** or **Enter UPI details manually**.

No install step is required. The only third-party runtime file is the vendored QR decoder `vendor/jsQR.js` (Apache-2.0, see `vendor/jsQR.LICENSE`).

The original app lived in `/home/lennox/Documents/ChatGPT/Sarvam`; it was copied into this workspace and extended here, and the finished app files were synced back to that folder as well.

## Demo in 30 seconds

1. Tap **Try the sample (₹140 food)**. It uses an isolated in-memory sample: Food has **₹90.00 left** before the purchase and **₹50.00 over** after it.
2. Tap **Skip**. The sample goal moves from ₹0 to **₹140.00 of ₹2,000.00 (7%)**, the Food balance stays at ₹90.00 left, and the activity shows **Skipped · kept**. No spend is recorded and nothing is written to real storage.
3. Tap **Try the sample** again and then **Simulate UPI app** → **Simulate returning to Ruk Ja**. The return panel says **Payment not verified** and offers **Mark as paid** / **Cancel**. Only **Mark as paid** records a spend, labeled **user-confirmed**.
4. Reload the page: the sample disappears and real activity is untouched.

For the real QR path, open **Try synthetic demo QR codes** and pick **Fixed ₹140 · Campus Café**, or upload `demo-qr/fixed-140.png`. The demo QR images are synthetic and run through the same decoder as an uploaded image.

## What the workflow does

- **Scan / add a QR**
  - Camera scanning with `getUserMedia` + `BarcodeDetector` where available, falling back to the vendored `jsQR` decoder.
  - QR image upload (PNG/JPG/WebP screenshots) decoded on-device.
  - Manual entry of UPI ID, payee name and optional amount, plus a "Paste a UPI link" option.
  - Actionable errors for unreadable images, website links, non-UPI schemes, missing/invalid payee addresses, invalid amounts, duplicate payee/amount fields, non-INR currencies, and QR codes that only contain a UPI ID (with a "Use this UPI ID" shortcut).
- **Scanned details**
  - Shows payee name, UPI address and the amount found in the QR.
  - Prefills and locks a fixed amount; asks for an amount when the QR has none; asks for a payee name if the QR omitted it.
  - Lets the user choose the spending category.
- **Budget check**
  - Reuses `remaining()` from `budget.mjs` and the existing before/after display.
  - Shows the skip impact on the savings goal before the user decides.
  - Offers **Skip** and **Open UPI app**.
- **Skip**
  - Records a `skipped` entry only. It adds the amount to the savings goal as money the user chose to keep, never records a spend, never changes a category balance, and never moves money.
- **UPI handoff**
  - Only an explicit tap on **Open UPI app** starts the handoff.
  - Fixed-amount and signed QRs are handed off byte-for-byte as scanned (payee, amount, signature, mode, orgid, etc. preserved).
  - Unsigned QRs without an amount get `am=<checked amount>` (and `cu=INR` if absent) appended; every original parameter stays untouched.
  - A signed QR without an amount cannot be changed safely, so Ruk Ja skips the handoff and offers manual checkout with an explanation.
  - If no UPI app opens (or the browser blocks the handoff), a manual checkout panel offers the payee, UPI ID, amount, copy buttons, a retry, **Mark as paid** and **Cancel**.
  - PIN entry and payment authorization stay inside the UPI app. Ruk Ja never asks for a PIN.
- **Return and confirmation**
  - Returning to Ruk Ja (or reloading while a handoff is pending) shows **Payment not verified** with **Mark as paid** and **Cancel**.
  - Opening a UPI app or returning does not verify payment and records nothing.
  - **Mark as paid** records the spend once, only after that explicit tap, with `confirmed: "user-confirmed"`; the activity list shows **Paid · user-confirmed**.
  - **Cancel** records nothing and returns to the decision card, where the user can still skip.
  - Double taps are guarded by a per-purchase id and a recording flag.
- **Persistence**
  - Real activity, limits and goal use the existing `ruk-ja-v1` localStorage key and old entries remain readable.
  - A pending handoff is stored in `ruk-ja-pending-v1` so a reload while the UPI app is open restores the "Mark as paid / Cancel" panel. It is not counted as a spend or saving until confirmed.
  - The sample never writes to either key.

## Tests

Unit tests (Node's built-in test runner, no dependencies):

```bash
node --test tests/unit.test.mjs
```

They cover amount parsing, weekly remaining balances, skip/goal math, the ₹140-vs-₹90 sample numbers, UPI URI parsing and error codes, byte-for-byte preservation of fixed/signed handoffs, amount appending for unsigned QRs, manual payments, and VPA validation.

Browser end-to-end tests (Playwright for Python):

```bash
pip install playwright
playwright install chromium firefox
python3 tests/e2e.py chromium
python3 tests/e2e.py firefox
python3 tests/e2e.py brave      # uses /usr/bin/brave-browser if present
python3 tests/camera_fake.py    # Chromium fake video device + ffmpeg
```

The E2E suite uses only synthetic QR images from `demo-qr/` and simulated payments. It covers fixed and missing amounts, invalid/unsupported QRs, manual entry and pasted links, signed QRs, blocked handoff fallback, cancellation, double taps, return without reload, pending-handoff restore after reload, sample isolation, legacy `ruk-ja-v1` data, settings, and camera permission/no-camera errors. `tests/camera_fake.py` exercises the real camera scan loop with a synthetic QR video (not a physical camera).

## UPI handoff test report

See [`docs/UPI-HANDOFF-REPORT.md`](docs/UPI-HANDOFF-REPORT.md) for exactly which browsers and devices were tested, what was simulated, and what was **not** tested (no physical Android/iOS device with a real UPI app was available in this environment).

Short version:

| Environment | Browser | What was actually tested |
| --- | --- | --- |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Chromium 161.0.8219.4 | Full E2E suite (220 checks), including desktop new-tab `upi://` handoff attempt → manual fallback, simulated return, reload restore, mobile-UA same-tab path, and camera scanning with a fake video device |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Firefox 162.0.1 | Full E2E suite (220 checks), same handoff/fallback/return/reload coverage; camera error paths only |
| Linux Mint 27 desktop (headless, Playwright 1.66.1) | Brave 159.0.8154.113 | Full desktop E2E suite (214 checks), including new-tab `upi://` handoff attempt → manual fallback, simulated return, reload restore, double taps, camera error paths |
| Physical Android / iOS device with GPay, PhonePe, Paytm or BHIM | — | **Not tested.** No such device or UPI app was available. The `upi://` URI generation and preservation are unit-tested, but real OS-level app launch and real payment authorization were not exercised. |

## Sarvam development note

The app has **no runtime dependency on Sarvam or any API key**. `tools/sarvam_dev.py` is an optional development helper that uses the `sarvamai` SDK (`sarvam-105b-conversations`) to review the app's microcopy and propose extra synthetic QR edge cases when `SARVAM_API_KEY` is set in `.env`. In this workspace `.env` contained an empty `SARVAM_API_KEY=`, so the helper was run and skipped without making an API call; no Sarvam-generated content is included. Add a key and run `python3 tools/sarvam_dev.py` to generate `docs/sarvam-review.md`.

## Files

- `index.html`, `styles.css`, `app.mjs` — the app.
- `budget.mjs` — existing budget logic plus `savedTotal` / `goalPercent` helpers.
- `upi.mjs` — UPI QR parsing, validation, handoff URI building and manual payment creation.
- `vendor/jsQR.js`, `vendor/jsQR.LICENSE` — vendored QR decoder.
- `demo-qr/` — synthetic QR images and their payloads (`demo-qr/README.md`).
- `tools/make_demo_qrs.py` — regenerates the synthetic QR images.
- `tools/sarvam_dev.py` — optional Sarvam-assisted copy review helper.
- `tests/unit.test.mjs`, `tests/e2e.py`, `tests/camera_fake.py` — unit, browser and fake-camera tests.
- `docs/UPI-HANDOFF-REPORT.md` — handoff test report.
