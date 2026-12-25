# FamTally — UPI handoff test report

Date: 2026-12-25
App: FamTally (static browser app in this folder)
Test machine: Linux Mint 27, kernel `Linux 7.0.0-56-generic x86_64`
Automation: Playwright for Python 1.66.1, headless browsers
Test data: synthetic QR images in `demo-qr/` and simulated payments only

## What was tested

The handoff has four parts, and each was tested separately:

1. **URI construction** — unit tests in `tests/unit.test.mjs` verify that:
   - fixed-amount QRs are handed off byte-for-byte as scanned;
   - signed QRs (including `sign`, `mode`, `orgid` and other parameters) are handed off byte-for-byte;
   - unsigned QRs without an amount get `am=<checked amount>` (and `cu=INR` when absent) appended without changing the payee or any other parameter;
   - signed QRs without an amount are refused and routed to manual checkout;
   - manual payments build a clean `upi://pay` link;
   - tampered/non-UPI raw links are refused.
2. **Explicit tap and navigation attempt** — browser tests click **Open UPI app** and observe the opening panel, the `upi://` navigation attempt, and the fallback manual-checkout panel when no UPI app handles the link.
3. **Return detection** — browser tests simulate leaving and returning with `visibilitychange` (overriding `document.hidden`), and also reload the page while a handoff is pending to verify the persisted "Payment not verified / Mark as paid / Cancel" panel.
4. **Confirmation and recording** — browser tests verify that returning or opening a UPI app records nothing, **Mark as paid** records exactly one spend labeled `user-confirmed`, **Cancel** records nothing, and double taps do not duplicate entries.

## Browsers and devices actually tested

| Environment | Browser / version | How it was run | Result |
| --- | --- | --- | --- |
| Linux Mint 27 desktop | Chromium **161.0.8219.4** (Playwright bundled build) | Headless, Playwright 1.66.1 | **292/292 E2E checks passed** |
| Linux Mint 27 desktop | Firefox **162.0.1** (Playwright bundled build) | Headless, Playwright 1.66.1 | **292/292 E2E checks passed** |
| Linux Mint 27 desktop | Brave **159.0.8154.113** (`/usr/bin/brave-browser`) | Headless via Playwright Chromium, `--no-sandbox` | **286/286 desktop E2E checks passed** |
| Linux Mint 27 desktop | Chromium 161 with fake camera device | Headless, `--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`, `--use-file-for-fake-video-capture` | Camera scan decoded the synthetic fixed-₹140 QR correctly |
| Physical Android phone | — | — | **Not tested** |
| Physical iPhone / iPad | — | — | **Not tested** |
| Real UPI app (GPay, PhonePe, Paytm, BHIM, etc.) | — | — | **Not tested** |

### Chromium 161.0.8219.4

- Desktop user agent: clicking **Open UPI app** opens the `upi://pay?...` link in a new tab/window (`target="_blank"`). No UPI app is installed on the test machine, so the FamTally tab stays alive, the opening panel is shown, and after 2.5 seconds the manual-checkout panel appears with **Try opening UPI app again**, **Copy UPI ID**, **Copy amount**, **Copy UPI link**, **Mark as paid** and **Cancel**.
- Simulated return: overriding `document.hidden` and dispatching `visibilitychange` (hidden → visible) shows **Payment not verified** with **Mark as paid**, **Cancel** and **Pay manually instead**. Returning alone records nothing.
- Reload while pending: reloading during the opening state restores the returned panel with "Your pending check was restored after reload." **Mark as paid** records once; **Cancel** records nothing.
- Mobile user agent (Android Pixel 8 Chrome UA): the app takes the same-tab `window.location.href = uri` branch. The return flow and the no-app fallback were both exercised.
- Camera: with a fake video device playing a Y4M video of `demo-qr/fixed-140.png`, clicking **Scan QR with camera** decoded the QR and showed "Campus Café / campus.cafe@okaxis / ₹140.00 / Scanned with camera". Permission-denied and no-camera errors were simulated by overriding `navigator.mediaDevices.getUserMedia`.
- Monthly household budget coverage in the same suite: setup required before applying limits, legacy weekly history migration, ₹5,000 groceries budget with a ₹140 bakery QR and confirmed payment (₹140 spent, ₹4,860 left), reload persistence, skip leaving spending unchanged, bakery/petrol category suggestions with user correction, manual cash and already-paid logging, and a December 2026 → January 2027 rollover with December entries still accessible.

### Firefox 162.0.1

- Same desktop and mobile-user-agent handoff tests as Chromium: 292/292 checks passed.
- No UPI app is installed, so the desktop handoff attempt falls back to manual checkout; the mobile-UA branch was exercised with the same simulated return/fallback checks.
- Camera permission-denied and no-camera error paths were simulated and passed. The fake-video camera decode test was run in Chromium only.

### Brave 159.0.8154.113

- Desktop handoff tests passed (286/286 checks), including the new-tab `upi://` attempt, manual fallback, simulated return, reload restore, cancellation, double taps, and camera error paths.
- **Observed Brave-specific behavior in headless testing:** opening a `upi://` link in the *same* tab leaves the page with a pending external-protocol navigation that blocks synthetic mouse events (JavaScript-dispatched clicks still work). The app therefore uses a new-tab anchor on desktop, which keeps the FamTally tab interactive and lets the manual fallback be tapped. The mobile-user-agent same-tab test was skipped for headless Brave for this reason; this is a headless automation limitation, not a claim about Brave on a real Android phone.
- Clipboard writes hung in headless Brave; the app's 500 ms timeout + `execCommand('copy')` fallback produced the "UPI ID copied." feedback.

## What was simulated

- **QR codes:** all QR images in `demo-qr/` are synthetic. Payees, UPI IDs and the signature string are invented. No real merchant or bank is represented.
- **UPI app launch:** no real UPI app was installed. The `upi://` navigation attempt was made, but no real payment app opened and no real payment was authorized.
- **Return to FamTally:** simulated with `visibilitychange` and with a page reload while the pending handoff was stored. No real app switch was performed.
- **Payments:** the isolated sample ("Simulate UPI app" → "Simulate returning to FamTally" → "Mark as paid") and the manual-checkout "Mark as paid" button were used. No money moved.
- **Camera:** Chromium used a fake video device playing a synthetic QR video. Permission-denied and no-camera errors were simulated with an init script. No physical camera was used.

## What was not tested

- Any physical Android or iOS device.
- Any real UPI app (Google Pay, PhonePe, Paytm, BHIM, Amazon Pay, bank apps, etc.), including the OS intent chooser, app-switch timing, or real UPI PIN entry.
- Real merchant QR codes, real signed QR codes verified by a bank/PSP, or real payments.
- iOS Safari, Android Chrome on a real phone, Samsung Internet, Opera, Edge, or desktop Safari.
- Real camera hardware or real-world QR images (glare, blur, curved paper, low light).
- Browser back/forward-cache behavior on real devices.

## Known limitations and notes

- FamTally never verifies a payment. It records a spend only after the user explicitly taps **Mark as paid**, and labels it `user-confirmed`.
- On phones, the handoff uses same-tab navigation so returning to the browser lands back on FamTally. On desktop, it opens a new tab/window so the FamTally tab stays interactive for the manual fallback.
- Return detection relies on `visibilitychange`, `pagehide`, `pageshow`, and `focus`/`blur`. If a browser does not fire these, the fallback manual panel still offers **Mark as paid** / **Cancel**, and a reload restores the pending check from `ruk-ja-pending-v1`.
- A signed QR without an amount cannot be handed off without breaking the signature; FamTally explains this and offers manual checkout instead.
- The app has no runtime dependency on Sarvam or any API key. See the README for the optional `tools/sarvam_dev.py` development helper.

## Reproduce

```bash
cd /home/lennox/Desktop/Sarvam
python3 -m http.server 8000 --bind 127.0.0.1

# in another terminal
node --test tests/unit.test.mjs
python3 tests/e2e.py chromium
python3 tests/e2e.py firefox
python3 tests/e2e.py brave
python3 tests/camera_fake.py
```

The E2E script expects Playwright for Python and its Chromium/Firefox browsers to be installed. The Brave run uses `/usr/bin/brave-browser` if present. `tests/camera_fake.py` needs `ffmpeg` and Playwright's Chromium. If port 8000 is already in use, start the server on another port and set `FAMTALLY_BASE`, for example `FAMTALLY_BASE=http://127.0.0.1:8001/ python3 tests/e2e.py chromium`.
