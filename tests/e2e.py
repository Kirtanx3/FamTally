#!/usr/bin/env python3
"""End-to-end checks for FamTally using Playwright.

Run with:
    PYTHONPATH=/tmp/opencode/pylibs python3 tests/e2e.py [chromium|firefox]

The script uses synthetic QR images from demo-qr/ and never opens a real UPI
app. On desktop browsers the upi:// handoff is expected to fall back to manual
checkout; the return flow is exercised through the isolated sample and through
a reload while a handoff is pending.
"""
import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
BASE = "http://127.0.0.1:8000/"
QR = ROOT / "demo-qr"
BROWSER = sys.argv[1] if len(sys.argv) > 1 else "chromium"
SHOTS = Path("/tmp/opencode/shots")
SHOTS.mkdir(parents=True, exist_ok=True)

passed = []


def check(name, condition, detail=""):
    if not condition:
        raise AssertionError(f"{name}: {detail}")
    passed.append(name)
    print(f"  ok  {name}")


def fresh(browser, viewport=None):
    context = browser.new_context(viewport=viewport or {"width": 390, "height": 844})
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
    page.on("console", lambda message: errors.append(f"console {message.type}: {message.text}") if message.type == "error" else None)
    page.goto(BASE, wait_until="networkidle")
    page.evaluate("localStorage.clear()")
    page.reload(wait_until="networkidle")
    return context, page, errors


def upload(page, name):
    if page.locator("#details-form").is_visible():
        page.click("#details-clear")
    page.set_input_files("#qr-file", str(QR / name))
    page.wait_for_function(
        "() => !document.getElementById('details-form').hidden || !document.getElementById('scan-error').hidden",
        timeout=5000,
    )
    page.wait_for_timeout(50)


def stored(page):
    return page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-v1') || 'null')")


def pending(page):
    return page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-pending-v1') || 'null')")


def text(page, selector):
    return page.locator(selector).inner_text().strip()


def wait_manual(page):
    page.wait_for_selector("#handoff-title:has-text('Pay manually in your UPI app')", timeout=6000)


def test_fixed_skip_and_persistence(browser):
    print("fixed QR, skip, goal, persistence")
    context, page, errors = fresh(browser)
    check("starts with empty real activity", stored(page) is None or stored(page)["entries"] == [])
    upload(page, "fixed-140.png")
    check("scanned payee name", text(page, "#details-payee") == "Campus Café", text(page, "#details-payee"))
    check("scanned UPI address", text(page, "#details-vpa") == "campus.cafe@okaxis")
    check("fixed amount prefilled", page.input_value("#amount") == "140.00")
    check("fixed amount is read-only", page.locator("#amount").get_attribute("readonly") is not None)
    check("source badge", "Scanned from QR image" in text(page, "#details-source"))
    check("note from QR shown", "Filter coffee" in text(page, "#details-note"))
    page.click("#details-form button[type=submit]")
    check("decision over/under text", "₹360.00 left" in text(page, "#decision"), text(page, "#decision"))
    check("before balance", text(page, "#balance-before") == "₹500.00 left")
    check("after balance", text(page, "#balance-after") == "₹360.00 left")
    check("skip impact preview", "₹0.00 → ₹140.00 of ₹2,000.00 (7%)" in text(page, "#skip-impact"), text(page, "#skip-impact"))
    check("skip button label", text(page, "#skip") == "Skip")
    check("open UPI app button", text(page, "#continue") == "Open UPI app")
    page.click("#skip")
    check("skip status mentions goal", "Kept ₹140.00 toward Weekend trip" in text(page, "#status") and "No spend recorded" in text(page, "#status"), text(page, "#status"))
    check("skip did not change Food balance", "Food · ₹500.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("goal label updated", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"), text(page, "#goal-label"))
    check("goal percent updated", text(page, "#goal-percent") == "7% of goal")
    check("activity shows skipped", "Skipped · kept" in text(page, "#activity") and "Campus Café" in text(page, "#activity"))
    data = stored(page)
    check("only a skipped entry was stored", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "skipped" and data["entries"][0].get("confirmed") is None, json.dumps(data["entries"]))
    page.reload(wait_until="networkidle")
    check("goal persists after reload", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("activity persists after reload", "Skipped · kept" in text(page, "#activity"))
    check("balance persists after reload", "Food · ₹500.00 left" in text(page, "#balances"))
    check("no page errors", not errors, errors)
    context.close()


def test_missing_amount_handoff_fallback_and_paid(browser):
    print("missing amount, manual fallback, mark as paid, double tap")
    context, page, errors = fresh(browser)
    upload(page, "no-amount.png")
    check("payee from QR", text(page, "#details-payee") == "Chai Point")
    check("UPI address from QR", text(page, "#details-vpa") == "chai.point@ybl")
    check("amount empty when absent", page.input_value("#amount") == "")
    check("amount editable when absent", page.locator("#amount").get_attribute("readonly") is None)
    check("amount hint asks for amount", "Enter the amount" in text(page, "#amount-hint"))
    page.click("#details-form button[type=submit]")
    check("missing amount error", "Enter an amount above ₹0" in text(page, "#details-error"), text(page, "#details-error"))
    page.fill("#amount", "25")
    page.select_option("#category", "Travel")
    page.click("#details-form button[type=submit]")
    check("before Travel balance", text(page, "#balance-before") == "₹350.00 left")
    check("after Travel balance", text(page, "#balance-after") == "₹325.00 left")
    page.click("#continue")
    check("opening panel shown", "Opening your UPI app" in text(page, "#handoff-title"), text(page, "#handoff-title"))
    check("opening summary has payee", "Chai Point" in text(page, "#handoff-summary"))
    check("opening summary has amount", "₹25.00" in text(page, "#handoff-summary"))
    wait_manual(page)
    check("fallback manual panel", "Pay manually in your UPI app" == text(page, "#handoff-title"))
    check("fallback explains no app opened", "No UPI app opened automatically" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    check("manual panel has copy UPI ID", page.locator("#handoff-actions button", has_text="Copy UPI ID").count() == 1)
    check("manual panel has copy amount", page.locator("#handoff-actions button", has_text="Copy amount").count() == 1)
    check("manual panel has copy link", page.locator("#handoff-actions button", has_text="Copy UPI link").count() == 1)
    check("manual panel has mark paid", page.locator("#handoff-actions button", has_text="Mark as paid").count() == 1)
    check("manual panel has cancel", page.locator("#handoff-actions button", has_text="Cancel").count() == 1)
    check("pending handoff stored as manual", pending(page)["stage"] == "manual")
    check("pending keeps original raw QR", pending(page)["purchase"]["upi"]["raw"].startswith("upi://pay?pa=chai.point@ybl"))
    page.locator("#handoff-actions button", has_text="Copy UPI ID").click()
    page.wait_for_function("() => document.getElementById('handoff-status').textContent.trim().length > 0", timeout=3000)
    check("copy feedback", "UPI ID copied" in text(page, "#handoff-status") or "chai.point@ybl" in text(page, "#handoff-status"), text(page, "#handoff-status"))
    page.locator("#handoff-actions button", has_text="Mark as paid").click()
    check("paid status is user-confirmed", "Spend recorded as user-confirmed" in text(page, "#status"), text(page, "#status"))
    check("Travel balance after paid", "Travel · ₹325.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("activity labels user-confirmed", "Paid · user-confirmed" in text(page, "#activity"), text(page, "#activity"))
    data = stored(page)
    check("one paid entry stored", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "paid" and data["entries"][0]["confirmed"] == "user-confirmed", json.dumps(data["entries"]))
    check("pending cleared after paid", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("paid entry persists after reload", "Paid · user-confirmed" in text(page, "#activity") and "Travel · ₹325.00 left" in text(page, "#balances"))
    check("no page errors", not errors, errors)
    context.close()


def test_cancel_and_double_taps(browser):
    print("cancel, double tap skip, double tap mark as paid")
    context, page, errors = fresh(browser)
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    wait_manual(page)
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("cancel returns to decision", page.locator("#result").is_visible() and "₹360.00 left" in text(page, "#decision"))
    check("cancel records nothing", stored(page) is None or stored(page)["entries"] == [])
    check("cancel clears pending", pending(page) is None)
    check("cancel status", "Payment not recorded" in text(page, "#status"), text(page, "#status"))

    # Double tap Skip synchronously.
    page.evaluate("const b = document.getElementById('skip'); b.click(); b.click();")
    page.wait_for_timeout(100)
    data = stored(page)
    check("double tap skip records once", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "skipped", json.dumps(data["entries"]))
    check("double tap skip goal is ₹140", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))

    # Double tap Mark as paid synchronously.
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    wait_manual(page)
    page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Mark as paid'); b.click(); b.click();")
    page.wait_for_timeout(100)
    data = stored(page)
    paid = [entry for entry in data["entries"] if entry["kind"] == "paid"]
    check("double tap mark paid records once", len(paid) == 1 and len(data["entries"]) == 2, json.dumps(data["entries"]))
    check("double tap paid is user-confirmed", paid[0]["confirmed"] == "user-confirmed")
    check("double tap paid balance", "Food · ₹360.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("no page errors", not errors, errors)
    context.close()


def test_signed_and_signed_no_amount(browser):
    print("signed fixed and signed without amount")
    context, page, errors = fresh(browser)
    upload(page, "signed-fixed.png")
    check("signed payee", text(page, "#details-payee") == "City Book Store")
    check("signed UPI", text(page, "#details-vpa") == "bookstore@okicici")
    check("signed amount fixed", page.input_value("#amount") == "99.00" and page.locator("#amount").get_attribute("readonly") is not None)
    check("signed note", "Signed QR" in text(page, "#details-note"), text(page, "#details-note"))
    page.select_option("#category", "Shopping")
    page.click("#details-form button[type=submit]")
    check("signed before Shopping", text(page, "#balance-before") == "₹300.00 left")
    check("signed after Shopping", text(page, "#balance-after") == "₹201.00 left")
    page.click("#continue")
    wait_manual(page)
    data = pending(page)
    check("signed pending keeps signature", data["purchase"]["upi"]["signed"] is True and "sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D" in data["purchase"]["upi"]["raw"])
    check("signed pending keeps mode and orgid", "mode=04" in data["purchase"]["upi"]["raw"] and "orgid=159761" in data["purchase"]["upi"]["raw"])
    page.locator("#handoff-actions button", has_text="Cancel").click()

    upload(page, "signed-no-amount.png")
    check("signed no amount asks for amount", page.input_value("#amount") == "" and page.locator("#amount").get_attribute("readonly") is None)
    check("signed no amount note", "can’t add one without breaking the signature" in text(page, "#details-note"), text(page, "#details-note"))
    page.fill("#amount", "99")
    page.select_option("#category", "Shopping")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    check("signed no amount goes straight to manual", text(page, "#handoff-title") == "Pay manually in your UPI app", text(page, "#handoff-title"))
    check("signed no amount explains signature", "signature" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    check("signed no amount has no retry button", page.locator("#handoff-actions button", has_text="Try opening UPI app again").count() == 0)
    check("signed no amount has no copy link", page.locator("#handoff-actions button", has_text="Copy UPI link").count() == 0)
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("signed no amount cancel records nothing", stored(page) is None or stored(page)["entries"] == [])
    check("no page errors", not errors, errors)
    context.close()


def test_invalid_qr_errors(browser):
    print("invalid and unsupported QR errors")
    context, page, errors = fresh(browser)
    cases = [
        ("invalid-link.png", "This is a website link, not a UPI payment", "opens a website"),
        ("unsupported.png", "Unsupported QR code", "bitcoin:"),
        ("not-a-qr.png", "No QR code found in that image", "sharper"),
        ("missing-payee.png", "This QR is missing a payee", "payee address"),
        ("invalid-amount.png", "This QR has an invalid amount", "140.999"),
        ("duplicate-pa.png", "This QR is ambiguous", "more than one"),
        ("usd.png", "Unsupported currency", "USD"),
    ]
    for filename, title, message_part in cases:
        upload(page, filename)
        check(f"{filename} error title", text(page, "#scan-error-title") == title, text(page, "#scan-error-title"))
        check(f"{filename} error message", message_part in text(page, "#scan-error-message"), text(page, "#scan-error-message"))
        check(f"{filename} offers manual entry", page.locator("#scan-error-manual").is_visible())
        check(f"{filename} records nothing", stored(page) is None or stored(page)["entries"] == [])

    upload(page, "vpa-only.png")
    check("vpa-only error title", text(page, "#scan-error-title") == "This QR has a UPI ID, not a payment link")
    check("vpa-only offers use UPI ID", page.locator("#scan-error-use-vpa").is_visible())
    page.click("#scan-error-use-vpa")
    check("vpa-only prefills manual UPI ID", page.input_value("#manual-vpa") == "campus.cafe@okaxis")
    page.click("#manual-cancel")

    # Non-image upload.
    page.set_input_files("#qr-file", str(ROOT / "demo-qr" / "README.md"))
    page.wait_for_timeout(150)
    check("non-image error", text(page, "#scan-error-title") == "That file isn’t an image", text(page, "#scan-error-title"))

    # QR without a payee name asks for one.
    upload(page, "no-payee-name.png")
    check("missing payee name shown", text(page, "#details-payee") == "Not provided in QR")
    check("payee name input shown", page.locator("#details-payee-input").is_visible())
    page.click("#details-form button[type=submit]")
    check("missing payee name error", "Add the payee’s name" in text(page, "#details-error"), text(page, "#details-error"))
    page.fill("#details-payee-input", "Corner Kirana")
    page.click("#details-form button[type=submit]")
    check("missing payee name can continue", "Corner Kirana" in text(page, "#breakdown") and text(page, "#balance-after") == "₹440.00 left", text(page, "#breakdown"))
    check("no page errors", not errors, errors)
    context.close()


def test_manual_entry_and_paste_link(browser):
    print("manual entry and pasted UPI link")
    context, page, errors = fresh(browser)
    page.click("#manual-toggle")
    page.click("#manual-form button[type=submit]")
    check("manual empty error", "Check the UPI ID" in text(page, "#manual-error"), text(page, "#manual-error"))
    page.fill("#manual-vpa", "not-a-vpa")
    page.fill("#manual-name", "Corner Shop")
    page.click("#manual-form button[type=submit]")
    check("manual invalid VPA error", "Check the UPI ID" in text(page, "#manual-error"))
    page.fill("#manual-vpa", "corner.shop@ybl")
    page.fill("#manual-amount", "80")
    page.click("#manual-form button[type=submit]")
    check("manual details payee", text(page, "#details-payee") == "Corner Shop")
    check("manual details UPI", text(page, "#details-vpa") == "corner.shop@ybl")
    check("manual amount prefilled", page.input_value("#amount") == "80.00")
    check("manual amount editable", page.locator("#amount").get_attribute("readonly") is None)
    check("manual source badge", "Entered manually" in text(page, "#details-source"))
    check("manual note", "No QR scanned" in text(page, "#details-note"))
    page.click("#details-form button[type=submit]")
    check("manual before/after", text(page, "#balance-before") == "₹500.00 left" and text(page, "#balance-after") == "₹420.00 left")
    page.click("#continue")
    wait_manual(page)
    check("manual handoff has copy link", page.locator("#handoff-actions button", has_text="Copy UPI link").count() == 1)
    page.locator("#handoff-actions button", has_text="Cancel").click()

    # Manual entry with no amount asks for one.
    page.click("#details-clear")
    page.click("#manual-toggle")
    page.fill("#manual-vpa", "tea.stall@okaxis")
    page.fill("#manual-name", "Tea Stall")
    page.click("#manual-form button[type=submit]")
    check("manual missing amount asks", page.input_value("#amount") == "" and "Not provided" in text(page, "#amount-hint"), text(page, "#amount-hint"))
    page.click("#details-clear")

    # Paste a UPI link.
    page.click("#manual-toggle")
    page.locator("#manual-form details summary").click()
    page.fill("#manual-link", "upi://pay?pa=paste.shop@okaxis&pn=Paste%20Shop&am=50.00&cu=INR&tn=Pasted")
    page.click("#manual-link-use")
    check("pasted link payee", text(page, "#details-payee") == "Paste Shop")
    check("pasted link amount fixed", page.input_value("#amount") == "50.00" and page.locator("#amount").get_attribute("readonly") is not None)
    check("pasted link source", "Pasted UPI link" in text(page, "#details-source"))
    check("pasted link note", "Pasted" in text(page, "#details-note"))
    page.click("#details-form button[type=submit]")
    check("pasted link decision", text(page, "#balance-after") == "₹450.00 left")
    check("no page errors", not errors, errors)
    context.close()


def test_sample_isolation(browser):
    print("isolated sample: ₹140 food with ₹90 remaining")
    context, page, errors = fresh(browser)
    page.click("#sample")
    check("sample decision over budget", "This puts you ₹50.00 over budget." == text(page, "#decision"), text(page, "#decision"))
    check("sample before is ₹90", text(page, "#balance-before") == "₹90.00 left", text(page, "#balance-before"))
    check("sample after is ₹50 over", text(page, "#balance-after") == "₹50.00 over", text(page, "#balance-after"))
    check("sample note visible", page.locator("#sample-note").is_visible())
    check("sample button says simulate", text(page, "#continue") == "Simulate UPI app")
    check("sample skip impact", "₹0.00 → ₹140.00 of ₹2,000.00 (7%)" in text(page, "#skip-impact"), text(page, "#skip-impact"))
    check("sample budget title", text(page, "#budget-title") == "Sample weekly budget")
    check("sample details shown", text(page, "#details-payee") == "Campus Café" and page.input_value("#amount") == "140.00")
    page.click("#skip")
    check("sample skip status", "Sample · Kept ₹140.00 toward Weekend trip" in text(page, "#status"), text(page, "#status"))
    check("sample goal updated", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("sample skip did not change Food balance", "Food · ₹90.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("sample activity has skipped", "Skipped · kept" in text(page, "#activity") and "Campus Café" in text(page, "#activity"))
    check("sample never writes real storage", stored(page) is None or stored(page)["entries"] == [], json.dumps(stored(page)))
    check("sample never writes pending", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("sample gone after reload", "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label") and "Food · ₹500.00 left" in text(page, "#balances"))
    check("real activity still empty after sample reload", stored(page) is None or stored(page)["entries"] == [])

    # Sample handoff: simulate leaving, returning, cancel, then mark as paid.
    page.click("#sample")
    page.click("#continue")
    check("sample opening panel", text(page, "#handoff-title") == "Simulated handoff", text(page, "#handoff-title"))
    check("sample opening says simulation", "No app opened" in text(page, "#handoff-fine"), text(page, "#handoff-fine"))
    page.locator("#handoff-actions button", has_text="Simulate returning to FamTally").click()
    check("sample returned panel", text(page, "#handoff-title") == "Payment not verified")
    check("sample returned copy", "doesn’t confirm payment" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("sample cancel returns to decision", page.locator("#result").is_visible() and "₹50.00 over" in text(page, "#balance-after"))
    check("sample cancel records nothing", "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    page.click("#continue")
    page.locator("#handoff-actions button", has_text="Simulate returning to FamTally").click()
    page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Mark as paid'); b.click(); b.click();")
    page.wait_for_timeout(100)
    check("sample paid status", "Sample · Spend recorded as user-confirmed" in text(page, "#status"), text(page, "#status"))
    check("sample paid balance over", "Food · ₹50.00 over" in text(page, "#balances"), text(page, "#balances"))
    check("sample paid activity", "Paid · user-confirmed" in text(page, "#activity") and "Campus Café" in text(page, "#activity"))
    check("sample double tap paid once", text(page, "#activity").count("Campus Café") == 1, text(page, "#activity"))
    check("sample paid never writes real storage", stored(page) is None or stored(page)["entries"] == [], json.dumps(stored(page)))
    page.reload(wait_until="networkidle")
    check("real state untouched after sample paid", "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label") and "Food · ₹500.00 left" in text(page, "#balances"))
    check("no page errors", not errors, errors)
    context.close()


def test_pending_restore_after_reload(browser):
    print("pending handoff restored after reload")
    context, page, errors = fresh(browser)
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    check("opening before reload", "Opening your UPI app" in text(page, "#handoff-title"))
    check("pending stored while opening", pending(page)["stage"] == "opening")
    page.reload(wait_until="networkidle")
    check("restored returned panel", text(page, "#handoff-title") == "Payment not verified", text(page, "#handoff-title"))
    check("restored copy mentions reload", "restored after reload" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    check("restored summary has payee", "Campus Café" in text(page, "#handoff-summary"))
    check("restored summary has amount", "₹140.00" in text(page, "#handoff-summary"))
    check("restored does not record yet", stored(page) is None or stored(page)["entries"] == [])
    page.locator("#handoff-actions button", has_text="Mark as paid").click()
    check("restored mark paid records once", len(stored(page)["entries"]) == 1 and stored(page)["entries"][0]["confirmed"] == "user-confirmed")
    check("restored pending cleared", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("restored paid persists", "Paid · user-confirmed" in text(page, "#activity") and "Food · ₹360.00 left" in text(page, "#balances"))
    check("no pending after reload", pending(page) is None)

    # Restore then cancel.
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    page.reload(wait_until="networkidle")
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("restored cancel returns to decision", page.locator("#result").is_visible())
    check("restored cancel records nothing new", len(stored(page)["entries"]) == 1)
    check("restored cancel clears pending", pending(page) is None)
    check("no page errors", not errors, errors)
    context.close()


def test_existing_data_compatibility(browser):
    print("existing ruk-ja-v1 data is reused")
    context, page, errors = fresh(browser)
    page.evaluate("""
      localStorage.setItem('ruk-ja-v1', JSON.stringify({
        limits: { Food: 50000, Travel: 35000, Shopping: 30000, Other: 20000 },
        goal: { name: 'Weekend trip', target: 200000 },
        entries: [{ merchant: 'Campus Canteen', amount: 41000, category: 'Food', kind: 'paid', time: Date.now() - 1000 }]
      }));
    """)
    page.reload(wait_until="networkidle")
    check("legacy paid entry reduces Food to ₹90", "Food · ₹90.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("legacy paid entry shown without new label", "Paid" in text(page, "#activity") and "user-confirmed" not in text(page, "#activity"), text(page, "#activity"))
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    check("₹140 against ₹90 is ₹50 over", text(page, "#decision") == "This puts you ₹50.00 over budget.", text(page, "#decision"))
    check("before is ₹90", text(page, "#balance-before") == "₹90.00 left")
    check("after is ₹50 over", text(page, "#balance-after") == "₹50.00 over")
    page.click("#skip")
    check("skip keeps Food at ₹90", "Food · ₹90.00 left" in text(page, "#balances"), text(page, "#balances"))
    check("skip adds ₹140 to goal", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    data = stored(page)
    check("legacy entry preserved and skip added", len(data["entries"]) == 2 and data["entries"][0]["kind"] == "skipped" and data["entries"][1]["merchant"] == "Campus Canteen", json.dumps(data["entries"]))
    page.reload(wait_until="networkidle")
    check("legacy data and skip persist", "Food · ₹90.00 left" in text(page, "#balances") and "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("no page errors", not errors, errors)
    context.close()


def test_return_without_reload(browser):
    print("return to FamTally without reload (simulated app switch)")
    context, page, errors = fresh(browser)
    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    check("opening before simulated switch", "Opening your UPI app" in text(page, "#handoff-title"))
    page.evaluate("""
      window.__hidden = false;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
      window.__hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    """)
    page.wait_for_timeout(100)
    check("still opening while away", "Opening your UPI app" in text(page, "#handoff-title"))
    page.evaluate("""
      window.__hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    """)
    page.wait_for_timeout(100)
    check("returned panel after coming back", text(page, "#handoff-title") == "Payment not verified", text(page, "#handoff-title"))
    check("returned copy says not verified", "doesn’t confirm payment" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    check("returned offers mark as paid", page.locator("#handoff-actions button", has_text="Mark as paid").count() == 1)
    check("returned offers cancel", page.locator("#handoff-actions button", has_text="Cancel").count() == 1)
    check("returned offers manual checkout", page.locator("#handoff-actions button", has_text="Pay manually instead").count() == 1)
    check("return alone records nothing", stored(page) is None or stored(page)["entries"] == [])
    page.locator("#handoff-actions button", has_text="Mark as paid").click()
    check("mark paid after return records once", len(stored(page)["entries"]) == 1 and stored(page)["entries"][0]["confirmed"] == "user-confirmed")
    check("mark paid after return clears pending", pending(page) is None)
    check("no page errors", not errors, errors)
    context.close()


ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"


def test_mobile_user_agent_handoff(browser):
    print("mobile user agent: same-tab handoff, return, fallback")
    context = browser.new_context(viewport={"width": 390, "height": 844}, user_agent=ANDROID_UA)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
    page.on("console", lambda message: errors.append(f"console {message.type}: {message.text}") if message.type == "error" else None)
    page.goto(BASE, wait_until="networkidle")
    page.evaluate("localStorage.clear()")
    page.reload(wait_until="networkidle")

    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    check("mobile opening panel", "Opening your UPI app" in text(page, "#handoff-title"), text(page, "#handoff-title"))
    page.evaluate("""
      window.__hidden = false;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
      window.__hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      window.__hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    """)
    page.wait_for_timeout(100)
    check("mobile return shows returned panel", text(page, "#handoff-title") == "Payment not verified", text(page, "#handoff-title"))
    # Use a JS click here: headless Brave leaves a same-tab upi:// navigation
    # pending, which blocks synthetic mouse events but not the app's handlers.
    page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Mark as paid'); b.click();")
    page.wait_for_timeout(100)
    check("mobile mark paid records once", len(stored(page)["entries"]) == 1 and stored(page)["entries"][0]["confirmed"] == "user-confirmed")

    upload(page, "fixed-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#continue")
    wait_manual(page)
    check("mobile fallback manual panel", text(page, "#handoff-title") == "Pay manually in your UPI app")
    page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Cancel'); b.click();")
    page.wait_for_timeout(100)
    check("mobile cancel records nothing new", len(stored(page)["entries"]) == 1)
    check("mobile no page errors", not errors, errors)
    context.close()


def test_quick_check_and_settings(browser):
    print("quick check and settings")
    context, page, errors = fresh(browser)
    page.locator("#quick-check summary").click()
    page.fill("#merchant", "Campus Canteen")
    page.fill("#quick-amount", "410")
    page.click("#purchase button[type=submit]")
    check("quick check before", text(page, "#balance-before") == "₹500.00 left")
    check("quick check after", text(page, "#balance-after") == "₹90.00 left")
    page.click("#continue")
    check("quick check manual panel", text(page, "#handoff-title") == "Pay manually in your UPI app")
    check("quick check manual copy", "No UPI QR was scanned" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    check("quick check has no copy UPI ID", page.locator("#handoff-actions button", has_text="Copy UPI ID").count() == 0)
    page.locator("#handoff-actions button", has_text="Cancel").click()
    page.click("#skip")
    check("quick check skip adds goal", "₹410.00 of ₹2,000.00 tracked" in text(page, "#goal-label"), text(page, "#goal-label"))

    page.locator("section[aria-labelledby='budget-title'] details summary").click()
    page.fill("#goal-name", "Laptop fund")
    page.fill("#goal-target", "5000")
    page.click("#settings button[type=submit]")
    check("settings saved", text(page, "#settings-status") == "Settings saved.")
    check("goal renamed", "Laptop fund · ₹410.00 of ₹5,000.00 tracked" in text(page, "#goal-label"), text(page, "#goal-label"))
    page.reload(wait_until="networkidle")
    check("settings persist", "Laptop fund · ₹410.00 of ₹5,000.00 tracked" in text(page, "#goal-label"))
    check("no page errors", not errors, errors)
    context.close()


def test_camera_error_path(browser):
    print("camera unavailable error paths")
    for error_name, expected in [("NotAllowedError", "permission was blocked"), ("NotFoundError", "No camera was found")]:
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script(
            "Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('simulated', '%s')) } });" % error_name
        )
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
        page.goto(BASE, wait_until="networkidle")
        page.click("#scan-camera")
        page.wait_for_selector("#scan-error:not([hidden])", timeout=3000)
        title = text(page, "#scan-error-title")
        message = text(page, "#scan-error-message")
        check(f"{error_name} camera error title", title == "Camera unavailable", title)
        check(f"{error_name} camera error is actionable", expected in message and "upload a qr image" in message.lower(), message)
        check(f"{error_name} camera error offers manual entry", page.locator("#scan-error-manual").is_visible())
        check(f"{error_name} no page errors", not errors, errors)
        context.close()


def main():
    with sync_playwright() as p:
        if BROWSER == "brave":
            browser = p.chromium.launch(executable_path="/usr/bin/brave-browser", args=["--no-sandbox"])
        else:
            browser_type = getattr(p, BROWSER)
            browser = browser_type.launch()
        print(f"Browser: {BROWSER} {browser.version}")
        tests = [
            test_fixed_skip_and_persistence,
            test_missing_amount_handoff_fallback_and_paid,
            test_cancel_and_double_taps,
            test_signed_and_signed_no_amount,
            test_invalid_qr_errors,
            test_manual_entry_and_paste_link,
            test_sample_isolation,
            test_pending_restore_after_reload,
            test_existing_data_compatibility,
            test_return_without_reload,
            test_quick_check_and_settings,
            test_camera_error_path,
        ]
        for test in tests:
            test(browser)
        if BROWSER != "brave":
            # Headless Brave leaves a same-tab upi:// navigation pending, which
            # blocks synthetic mouse events; the desktop Brave path is covered
            # by the tests above. Chromium and Firefox cover the mobile-UA path.
            test_mobile_user_agent_handoff(browser)
        browser.close()
    print(f"\n{BROWSER}: {len(passed)} checks passed")


if __name__ == "__main__":
    main()
