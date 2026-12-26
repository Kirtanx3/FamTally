#!/usr/bin/env python3
"""End-to-end checks for FamTally using Playwright.

Run with:
    python3 tests/e2e.py [chromium|firefox|brave]

Set FAMTALLY_BASE if the local server is not on http://127.0.0.1:8000/.
The suite uses synthetic QR images from demo-qr/ and simulated payments only.
"""
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
BASE = os.environ.get("FAMTALLY_BASE", "http://127.0.0.1:8000/")
QR = ROOT / "demo-qr"
BROWSER = sys.argv[1] if len(sys.argv) > 1 else "chromium"
SHOTS = Path("/tmp/opencode/shots")
SHOTS.mkdir(parents=True, exist_ok=True)

DEFAULT_LIMITS = {
    "Groceries & Bakery": 5000,
    "Fuel": 3000,
    "Bills": 4000,
    "Household": 2000,
    "Eating Out": 2000,
    "Transport": 1500,
    "Health": 1500,
    "School & Kids": 2000,
    "Personal Care": 1000,
    "Other": 1000,
}
ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

passed = []


def check(name, condition, detail=""):
    if not condition:
        raise AssertionError(f"{name}: {detail}")
    passed.append(name)
    print(f"  ok  {name}")


def fresh(browser, viewport=None, time=None, timezone_id="Asia/Kolkata", storage_state=None, user_agent=None, clear=True):
    context = browser.new_context(
        viewport=viewport or {"width": 390, "height": 844},
        timezone_id=timezone_id,
        storage_state=storage_state,
        user_agent=user_agent,
    )
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
    page.on("console", lambda message: errors.append(f"console {message.type}: {message.text}") if message.type == "error" else None)
    if time is not None:
        page.clock.install(time=time)
    page.goto(BASE, wait_until="networkidle")
    if clear:
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
    return context, page, errors


def go(page, hash_name):
    page.evaluate("(h) => { if (window.location.hash !== '#' + h) window.location.hash = h; }", hash_name)
    page.wait_for_timeout(60)


def configure_budget(page, overrides=None):
    go(page, "budget-section")
    limits = {**DEFAULT_LIMITS, **(overrides or {})}
    if not page.locator("#budget-settings").evaluate("el => el.open"):
        page.locator("#budget-settings summary").click()
    for category, rupees in limits.items():
        page.locator(f'input[data-category="{category}"]').fill(str(rupees))
    page.click("#settings button[type=submit]")
    page.wait_for_function("() => document.getElementById('settings-status').textContent.includes('Monthly budget saved')")
    page.wait_for_timeout(50)


def upload(page, name):
    go(page, "checkout-section")
    if page.locator("#details-form").is_visible():
        page.click("#details-clear")
    page.set_input_files("#qr-file", str(QR / name))
    page.wait_for_function(
        "() => !document.getElementById('details-form').hidden || !document.getElementById('scan-error').hidden",
        timeout=5000,
    )
    page.wait_for_timeout(50)


def log_expense(page, merchant, amount, category=None, method="cash", date=None):
    go(page, "activity-section")
    if not page.locator("#log-expense").evaluate("el => el.open"):
        page.locator("#log-expense summary").click()
    page.fill("#log-merchant", merchant)
    page.fill("#log-amount", str(amount))
    if category is not None:
        page.select_option("#log-category", category)
    page.select_option("#log-method", method)
    if date is not None:
        page.fill("#log-date", date)
    page.click("#log-form button[type=submit]")
    page.wait_for_timeout(100)


def stored(page):
    return page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-v1') || 'null')")


def pending(page):
    return page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-pending-v1') || 'null')")


def text(page, selector):
    return page.locator(selector).inner_text().strip()


def wait_manual(page):
    page.wait_for_selector("#handoff-title:has-text('Pay manually in your UPI app')", timeout=6000)


def row_text(page, category):
    return page.locator("#balances li", has_text=category).first.inner_text().replace("\n", " | ")


def test_setup_required_and_legacy_history(browser):
    print("monthly setup required, legacy weekly history preserved")
    context, page, errors = fresh(browser)
    check("budget is monthly", text(page, "#budget-title") == "Monthly budget")
    check("month pill is shown", len(text(page, "#budget-month")) > 0)
    check("household limit not applied yet", text(page, "#household-limit") == "Not set")
    check("household spent starts at zero", text(page, "#household-spent") == "₹0.00")
    check("household remaining asks for limits", text(page, "#household-remaining") == "Set limits")
    check("budget setup is open", page.locator("#budget-settings").evaluate("el => el.open"))
    check("setup note asks for monthly limits", "Set a monthly limit" in text(page, "#budget-setup-note") and "expense history is preserved" in text(page, "#budget-setup-note"), text(page, "#budget-setup-note"))
    check("ten household categories are listed", page.locator("#balances li").count() == 10)
    check("groceries row has no limit yet", "Set limit" in row_text(page, "Groceries & Bakery") and "no limit set" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))

    upload(page, "bakery-140.png")
    check("bakery QR suggests groceries", page.input_value("#category") == "Groceries & Bakery")
    page.click("#details-form button[type=submit]")
    check("budget check blocked until limits are set", "Set your monthly limits first" in text(page, "#details-error"), text(page, "#details-error"))
    check("no decision shown before setup", not page.locator("#result").is_visible())
    check("no entry recorded before setup", stored(page) is None or stored(page)["entries"] == [])

    # Seed the old weekly state with current-month and previous-month history.
    page.evaluate("""
      const now = new Date();
      const cur = new Date(now.getFullYear(), now.getMonth(), Math.max(1, now.getDate() - 1), 12, 0, 0).getTime();
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12, 0, 0).getTime();
      localStorage.setItem('ruk-ja-v1', JSON.stringify({
        limits: { Food: 50000, Travel: 35000, Shopping: 30000, Other: 20000 },
        goal: { name: 'Weekend trip', target: 200000 },
        entries: [
          { merchant: 'Campus Canteen', amount: 41000, category: 'Food', kind: 'paid', time: cur },
          { merchant: 'City Cab', amount: 5000, category: 'Travel', kind: 'paid', time: prev },
          { merchant: 'Old Skip', amount: 14000, category: 'Shopping', kind: 'skipped', time: cur }
        ]
      }));
    """)
    page.reload(wait_until="networkidle")
    check("legacy state still asks for monthly limits", page.locator("#budget-settings").evaluate("el => el.open") and text(page, "#household-limit") == "Not set")
    check("legacy note mentions retired weekly limits", "old weekly limits were retired" in text(page, "#budget-setup-note") and "expense history is preserved" in text(page, "#budget-setup-note"), text(page, "#budget-setup-note"))
    check("current-month legacy spend is counted", text(page, "#household-spent") == "₹410.00", text(page, "#household-spent"))
    check("legacy Food maps to Eating Out", "₹410.00 spent · no limit set" in row_text(page, "Eating Out"), row_text(page, "Eating Out"))
    check("legacy skip is not counted as spending", "₹0.00 spent" in row_text(page, "Household"), row_text(page, "Household"))
    check("legacy activity is preserved", "Campus Canteen" in text(page, "#activity") and "Eating Out (was Food)" in text(page, "#activity") and "Old Skip" in text(page, "#activity"), text(page, "#activity"))
    prev_key = page.evaluate("""() => { const d = new Date(); const p = new Date(d.getFullYear(), d.getMonth() - 1, 15); return `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}`; }""")
    go(page, "activity-section")
    page.select_option("#activity-month", prev_key)
    page.wait_for_timeout(100)
    check("previous-month legacy entry is accessible", "City Cab" in text(page, "#activity") and "Transport (was Travel)" in text(page, "#activity"), text(page, "#activity"))
    check("legacy entries remain in storage", len(stored(page)["entries"]) == 3)

    configure_budget(page)
    check("monthly budget applied after save", text(page, "#household-limit") == "₹23,000.00")
    check("household spent still includes legacy entry", text(page, "#household-spent") == "₹410.00")
    check("household remaining after setup", text(page, "#household-remaining") == "₹22,590.00 left", text(page, "#household-remaining"))
    check("Eating Out row uses new monthly limit", "₹1,590.00 left" in row_text(page, "Eating Out") and "₹410.00 spent of ₹2,000.00" in row_text(page, "Eating Out"), row_text(page, "Eating Out"))
    check("legacy entries survive budget save", len(stored(page)["entries"]) == 3 and stored(page)["limitsConfigured"] is True)
    check("legacy history still accessible after save", "Campus Canteen" in text(page, "#activity") or "City Cab" in text(page, "#activity"))
    check("no page errors", not errors, errors)
    context.close()


def test_demo_bakery_confirm_and_persist(browser):
    print("demo: ₹5,000 groceries budget, ₹140 bakery QR, confirm payment, reload")
    context, page, errors = fresh(browser)
    configure_budget(page, {"Groceries & Bakery": 5000})
    check("groceries budget is ₹5,000", "₹5,000.00 left" in row_text(page, "Groceries & Bakery") and "₹0.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    upload(page, "bakery-140.png")
    check("bakery payee shown", text(page, "#details-payee") == "Sunrise Bakery")
    check("bakery UPI shown", text(page, "#details-vpa") == "sunrise.bakery@okaxis")
    check("bakery amount prefilled", page.input_value("#amount") == "140.00" and page.locator("#amount").get_attribute("readonly") is not None)
    check("bakery suggests Groceries & Bakery", page.input_value("#category") == "Groceries & Bakery")
    check("suggestion hint is visible", "Suggested from the payee name: Groceries & Bakery" in text(page, "#category-hint"), text(page, "#category-hint"))
    page.click("#details-form button[type=submit]")
    check("decision shows ₹4,860 left", text(page, "#decision") == "You’ll have ₹4,860.00 left.", text(page, "#decision"))
    check("before purchase is ₹5,000", text(page, "#balance-before") == "₹5,000.00 left")
    check("after purchase is ₹4,860", text(page, "#balance-after") == "₹4,860.00 left")
    check("breakdown uses suggested category", "Sunrise Bakery · ₹140.00 · Groceries & Bakery" == text(page, "#breakdown"), text(page, "#breakdown"))
    check("skip impact preview", "₹0.00 → ₹140.00 of ₹2,000.00 (7%)" in text(page, "#skip-impact"), text(page, "#skip-impact"))
    page.click("#continue")
    check("opening panel shown", "Opening your UPI app" in text(page, "#handoff-title"))
    wait_manual(page)
    check("manual fallback shown", text(page, "#handoff-title") == "Pay manually in your UPI app")
    page.locator("#handoff-actions button", has_text="Mark as paid").click()
    check("paid status is user-confirmed", "Spend recorded as user-confirmed. Groceries & Bakery balance is now ₹4,860.00 left." == text(page, "#status"), text(page, "#status"))
    check("household spent is ₹140", text(page, "#household-spent") == "₹140.00", text(page, "#household-spent"))
    check("household remaining is ₹22,860", text(page, "#household-remaining") == "₹22,860.00 left", text(page, "#household-remaining"))
    check("groceries row shows ₹140 spent and ₹4,860 left", "₹4,860.00 left" in row_text(page, "Groceries & Bakery") and "₹140.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("activity labels user-confirmed", "Paid · user-confirmed" in text(page, "#activity") and "Sunrise Bakery · Groceries & Bakery" in text(page, "#activity"), text(page, "#activity"))
    data = stored(page)
    check("one paid entry stored", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "paid" and data["entries"][0]["confirmed"] == "user-confirmed" and data["entries"][0]["category"] == "Groceries & Bakery" and data["entries"][0]["method"] == "upi", json.dumps(data["entries"]))
    check("pending cleared after paid", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("₹140 spent persists after reload", text(page, "#household-spent") == "₹140.00" and "₹140.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("₹4,860 left persists after reload", "₹4,860.00 left" in row_text(page, "Groceries & Bakery") and text(page, "#household-remaining") == "₹22,860.00 left")
    check("activity persists after reload", "Paid · user-confirmed" in text(page, "#activity") and "Sunrise Bakery" in text(page, "#activity"))
    check("no page errors", not errors, errors)
    context.close()


def test_skip_leaves_spending_unchanged(browser):
    print("skip leaves monthly spending unchanged")
    context, page, errors = fresh(browser)
    configure_budget(page)
    upload(page, "bakery-140.png")
    page.click("#details-form button[type=submit]")
    page.click("#skip")
    check("skip status mentions goal", "Kept ₹140.00 toward Weekend trip" in text(page, "#status") and "No spend recorded" in text(page, "#status"), text(page, "#status"))
    check("household spent stays zero", text(page, "#household-spent") == "₹0.00", text(page, "#household-spent"))
    check("groceries spending stays zero", "₹5,000.00 left" in row_text(page, "Groceries & Bakery") and "₹0.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("goal moves to ₹140", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("activity shows skipped", "Skipped · kept" in text(page, "#activity") and "Sunrise Bakery" in text(page, "#activity"))
    data = stored(page)
    check("only a skipped entry was stored", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "skipped" and data["entries"][0].get("confirmed") is None, json.dumps(data["entries"]))
    page.reload(wait_until="networkidle")
    check("skip persists without spending", text(page, "#household-spent") == "₹0.00" and "₹5,000.00 left" in row_text(page, "Groceries & Bakery") and "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("no page errors", not errors, errors)
    context.close()


def test_category_suggestions_and_correction(browser):
    print("category suggestions for bakery/petrol and user correction")
    context, page, errors = fresh(browser)
    configure_budget(page)

    upload(page, "petrol-500.png")
    check("petrol pump suggests Fuel", page.input_value("#category") == "Fuel" and "Suggested from the payee name: Fuel" in text(page, "#category-hint"), text(page, "#category-hint"))
    page.click("#details-form button[type=submit]")
    check("Fuel before/after", text(page, "#balance-before") == "₹3,000.00 left" and text(page, "#balance-after") == "₹2,500.00 left", text(page, "#balance-after"))
    page.click("#reset")

    upload(page, "bakery-140.png")
    check("bakery suggests Groceries & Bakery", page.input_value("#category") == "Groceries & Bakery")
    page.select_option("#category", "Household")
    check("user can correct the category", page.input_value("#category") == "Household" and text(page, "#category-hint") == "Using your chosen category.", text(page, "#category-hint"))
    page.click("#details-form button[type=submit]")
    check("corrected category is used in the check", "Sunrise Bakery · ₹140.00 · Household" == text(page, "#breakdown") and text(page, "#balance-before") == "₹2,000.00 left" and text(page, "#balance-after") == "₹1,860.00 left", text(page, "#breakdown"))
    page.click("#reset")

    upload(page, "electricity-1200.png")
    check("electricity board suggests Bills", page.input_value("#category") == "Bills" and "Suggested from the payee name: Bills" in text(page, "#category-hint"), text(page, "#category-hint"))
    page.click("#details-form button[type=submit]")
    check("Bills before/after", text(page, "#balance-before") == "₹4,000.00 left" and text(page, "#balance-after") == "₹2,800.00 left", text(page, "#balance-after"))
    page.click("#reset")

    upload(page, "fixed-140.png")
    check("café suggests Eating Out", page.input_value("#category") == "Eating Out", page.input_value("#category"))
    page.click("#details-clear")

    page.click("#manual-toggle")
    page.fill("#manual-vpa", "sunrise.bakery@okaxis")
    page.fill("#manual-name", "Sunrise Bakery")
    page.fill("#manual-amount", "140")
    page.click("#manual-form button[type=submit]")
    check("manual bakery entry suggests Groceries & Bakery", page.input_value("#category") == "Groceries & Bakery")
    page.click("#details-clear")

    go(page, "activity-section")
    if not page.locator("#log-expense").evaluate("el => el.open"):
        page.locator("#log-expense summary").click()
    page.fill("#log-merchant", "Shree Petrol Pump")
    check("log form suggests Fuel", page.input_value("#log-category") == "Fuel" and "Suggested from the description: Fuel" in text(page, "#log-category-hint"), text(page, "#log-category-hint"))
    page.select_option("#log-category", "Transport")
    check("log form allows correction", text(page, "#log-category-hint") == "Using your chosen category.")
    page.fill("#log-merchant", "Sunrise Bakery")
    check("manual category choice is not overwritten", page.input_value("#log-category") == "Transport")
    page.fill("#log-amount", "100")
    page.click("#log-form button[type=submit]")
    page.wait_for_timeout(100)
    check("log uses corrected category", "Transport: ₹100.00 spent, ₹1,400.00 left" in text(page, "#status"), text(page, "#status"))
    check("no page errors", not errors, errors)
    context.close()


def test_manual_log_cash_and_already_paid(browser):
    print("manual logging: cash and already-paid expenses")
    context, page, errors = fresh(browser)
    configure_budget(page)

    log_expense(page, "Sunrise Bakery", 140, method="cash")
    check("cash log status", "Cash expense logged: ₹140.00 at Sunrise Bakery. Groceries & Bakery: ₹140.00 spent, ₹4,860.00 left." == text(page, "#status"), text(page, "#status"))
    check("cash log updates household totals", text(page, "#household-spent") == "₹140.00" and text(page, "#household-remaining") == "₹22,860.00 left")
    check("cash log updates groceries row", "₹4,860.00 left" in row_text(page, "Groceries & Bakery") and "₹140.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("cash log activity tag", "Cash · logged" in text(page, "#activity") and "Sunrise Bakery · Groceries & Bakery" in text(page, "#activity"), text(page, "#activity"))
    data = stored(page)
    check("cash entry stored as paid", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "paid" and data["entries"][0]["method"] == "cash" and data["entries"][0]["source"] == "manual-log" and data["entries"][0]["confirmed"] == "user-confirmed", json.dumps(data["entries"]))
    page.reload(wait_until="networkidle")
    check("cash log persists after reload", text(page, "#household-spent") == "₹140.00" and "Cash · logged" in text(page, "#activity"))

    prev_date = page.evaluate("""() => { const d = new Date(); const p = new Date(d.getFullYear(), d.getMonth() - 1, 15, 12, 0, 0); return `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}-15`; }""")
    prev_label = page.evaluate("""() => { const d = new Date(); const p = new Date(d.getFullYear(), d.getMonth() - 1, 15); return p.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }); }""")
    cur_label = page.evaluate("""() => new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })""")
    log_expense(page, "Shree Petrol Pump", 500, method="already-paid", date=prev_date)
    check("already-paid previous-month status", f"Already paid expense logged: ₹500.00 at Shree Petrol Pump. Logged in {prev_label}; {cur_label} totals are unchanged." == text(page, "#status"), text(page, "#status"))
    check("previous-month log does not change current totals", text(page, "#household-spent") == "₹140.00" and "₹0.00 spent of ₹3,000.00" in row_text(page, "Fuel"), row_text(page, "Fuel"))
    check("activity switches to the logged month", "Already paid · logged" in text(page, "#activity") and "Shree Petrol Pump · Fuel" in text(page, "#activity"), text(page, "#activity"))
    check("previous month is selected in the filter", page.input_value("#activity-month") == prev_date[:7], page.input_value("#activity-month"))
    page.select_option("#activity-month", page.evaluate("""() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }"""))
    page.wait_for_timeout(100)
    check("current month activity still shows cash log", "Cash · logged" in text(page, "#activity") and "Sunrise Bakery" in text(page, "#activity"), text(page, "#activity"))
    data = stored(page)
    check("both manual entries stored", len(data["entries"]) == 2 and any(entry["method"] == "already-paid" and entry["category"] == "Fuel" for entry in data["entries"]), json.dumps(data["entries"]))
    page.reload(wait_until="networkidle")
    check("current totals persist after previous-month log", text(page, "#household-spent") == "₹140.00" and "₹0.00 spent of ₹3,000.00" in row_text(page, "Fuel"))
    page.select_option("#activity-month", prev_date[:7])
    page.wait_for_timeout(100)
    check("previous-month entry accessible after reload", "Already paid · logged" in text(page, "#activity") and "Shree Petrol Pump" in text(page, "#activity"))

    # Validation: empty, zero amount, future date.
    if not page.locator("#log-expense").evaluate("el => el.open"):
        page.locator("#log-expense summary").click()
    page.click("#log-form button[type=submit]")
    check("empty log error", "Add a shop or description" in text(page, "#log-error"), text(page, "#log-error"))
    page.fill("#log-merchant", "Corner Shop")
    page.fill("#log-amount", "0")
    page.click("#log-form button[type=submit]")
    check("zero amount log error", "Enter an amount above ₹0" in text(page, "#log-error"), text(page, "#log-error"))
    page.fill("#log-amount", "10")
    tomorrow = page.evaluate("""() => { const d = new Date(); const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; }""")
    page.fill("#log-date", tomorrow)
    page.click("#log-form button[type=submit]")
    check("future date log error", "Date can’t be in the future" in text(page, "#log-error"), text(page, "#log-error"))
    check("invalid logs add no entries", len(stored(page)["entries"]) == 2)
    check("no page errors", not errors, errors)
    context.close()


def test_month_rollover_and_previous_month_history(browser):
    print("next calendar month starts fresh; previous month entries remain accessible")
    december = datetime(2026, 12, 15, 6, 30, tzinfo=timezone.utc)  # 12:00 IST
    january = datetime(2027, 1, 5, 6, 30, tzinfo=timezone.utc)     # 12:00 IST
    context, page, errors = fresh(browser, time=december)
    check("December 2026 is the current month", text(page, "#budget-month") == "December 2026", text(page, "#budget-month"))
    configure_budget(page, {"Groceries & Bakery": 5000})
    log_expense(page, "Sunrise Bakery", 140, method="cash")
    check("December groceries spent is ₹140", "₹140.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery") and "₹4,860.00 left" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("December household spent is ₹140", text(page, "#household-spent") == "₹140.00")
    state = context.storage_state()
    check("no page errors in December", not errors, errors)
    context.close()

    context2, page2, errors2 = fresh(browser, time=january, storage_state=state, clear=False)
    check("January 2027 is the current month", text(page2, "#budget-month") == "January 2027", text(page2, "#budget-month"))
    check("January household spending starts at zero", text(page2, "#household-spent") == "₹0.00", text(page2, "#household-spent"))
    check("January household remaining is full budget", text(page2, "#household-remaining") == "₹23,000.00 left", text(page2, "#household-remaining"))
    check("January groceries start fresh", "₹5,000.00 left" in row_text(page2, "Groceries & Bakery") and "₹0.00 spent of ₹5,000.00" in row_text(page2, "Groceries & Bakery"), row_text(page2, "Groceries & Bakery"))
    options = [option.inner_text() for option in page2.locator("#activity-month option").all()]
    check("month filter lists January and December", any("January 2027" in option for option in options) and any("December 2026" in option for option in options), options)
    check("January activity is empty", "No entries for January 2027" in text(page2, "#empty"), text(page2, "#empty"))
    go(page2, "activity-section")
    page2.select_option("#activity-month", "2026-12")
    page2.wait_for_timeout(100)
    check("December entry is still accessible", "Cash · logged" in text(page2, "#activity") and "Sunrise Bakery · Groceries & Bakery · 15 Dec 2026" in text(page2, "#activity"), text(page2, "#activity"))
    data = stored(page2)
    check("December entry remains in storage", len(data["entries"]) == 1 and data["entries"][0]["amount"] == 14000 and data["entries"][0]["category"] == "Groceries & Bakery")
    check("no page errors in January", not errors2, errors2)
    context2.close()


def test_missing_amount_handoff_fallback_and_paid(browser):
    print("missing amount, manual fallback, mark as paid")
    context, page, errors = fresh(browser)
    configure_budget(page)
    upload(page, "no-amount.png")
    check("payee from QR", text(page, "#details-payee") == "Chai Point")
    check("UPI address from QR", text(page, "#details-vpa") == "chai.point@ybl")
    check("amount empty when absent", page.input_value("#amount") == "")
    check("amount editable when absent", page.locator("#amount").get_attribute("readonly") is None)
    check("chai suggests Eating Out", page.input_value("#category") == "Eating Out", page.input_value("#category"))
    page.click("#details-form button[type=submit]")
    check("missing amount error", "Enter an amount above ₹0" in text(page, "#details-error"), text(page, "#details-error"))
    page.fill("#amount", "25")
    page.select_option("#category", "Transport")
    page.click("#details-form button[type=submit]")
    check("before Transport balance", text(page, "#balance-before") == "₹1,500.00 left")
    check("after Transport balance", text(page, "#balance-after") == "₹1,475.00 left")
    page.click("#continue")
    check("opening panel shown", "Opening your UPI app" in text(page, "#handoff-title"), text(page, "#handoff-title"))
    check("opening summary has payee", "Chai Point" in text(page, "#handoff-summary"))
    check("opening summary has amount", "₹25.00" in text(page, "#handoff-summary"))
    wait_manual(page)
    check("fallback manual panel", text(page, "#handoff-title") == "Pay manually in your UPI app")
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
    check("paid status is user-confirmed", "Spend recorded as user-confirmed. Transport balance is now ₹1,475.00 left." == text(page, "#status"), text(page, "#status"))
    check("Transport row updated", "₹1,475.00 left" in row_text(page, "Transport") and "₹25.00 spent of ₹1,500.00" in row_text(page, "Transport"), row_text(page, "Transport"))
    check("activity labels user-confirmed", "Paid · user-confirmed" in text(page, "#activity") and "Chai Point · Transport" in text(page, "#activity"), text(page, "#activity"))
    data = stored(page)
    check("one paid entry stored", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "paid" and data["entries"][0]["confirmed"] == "user-confirmed" and data["entries"][0]["category"] == "Transport", json.dumps(data["entries"]))
    check("pending cleared after paid", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("paid entry persists after reload", "Paid · user-confirmed" in text(page, "#activity") and "₹1,475.00 left" in row_text(page, "Transport"))
    check("no page errors", not errors, errors)
    context.close()


def test_cancel_and_double_taps(browser):
    print("cancel, double tap skip, double tap mark as paid")
    context, page, errors = fresh(browser)
    configure_budget(page)
    upload(page, "fixed-140.png")
    check("café suggests Eating Out", page.input_value("#category") == "Eating Out")
    page.click("#details-form button[type=submit]")
    check("café before/after", text(page, "#balance-before") == "₹2,000.00 left" and text(page, "#balance-after") == "₹1,860.00 left")
    page.click("#continue")
    wait_manual(page)
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("cancel returns to decision", page.locator("#result").is_visible() and "₹1,860.00 left" in text(page, "#decision"))
    check("cancel records nothing", stored(page) is None or stored(page)["entries"] == [])
    check("cancel clears pending", pending(page) is None)
    check("cancel status", "Payment not recorded" in text(page, "#status"), text(page, "#status"))

    page.evaluate("const b = document.getElementById('skip'); b.click(); b.click();")
    page.wait_for_timeout(100)
    data = stored(page)
    check("double tap skip records once", len(data["entries"]) == 1 and data["entries"][0]["kind"] == "skipped", json.dumps(data["entries"]))
    check("double tap skip goal is ₹140", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("double tap skip leaves spending unchanged", "₹0.00 spent of ₹2,000.00" in row_text(page, "Eating Out"), row_text(page, "Eating Out"))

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
    check("double tap paid updates Eating Out", "₹1,860.00 left" in row_text(page, "Eating Out") and "₹140.00 spent of ₹2,000.00" in row_text(page, "Eating Out"), row_text(page, "Eating Out"))
    check("no page errors", not errors, errors)
    context.close()


def test_signed_and_signed_no_amount(browser):
    print("signed fixed and signed without amount")
    context, page, errors = fresh(browser)
    configure_budget(page)
    upload(page, "signed-fixed.png")
    check("signed payee", text(page, "#details-payee") == "City Book Store")
    check("signed UPI", text(page, "#details-vpa") == "bookstore@okicici")
    check("signed amount fixed", page.input_value("#amount") == "99.00" and page.locator("#amount").get_attribute("readonly") is not None)
    check("signed note", "Signed QR" in text(page, "#details-note"), text(page, "#details-note"))
    check("book store suggests School & Kids", page.input_value("#category") == "School & Kids", page.input_value("#category"))
    page.click("#details-form button[type=submit]")
    check("signed before School & Kids", text(page, "#balance-before") == "₹2,000.00 left")
    check("signed after School & Kids", text(page, "#balance-after") == "₹1,901.00 left")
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

    page.set_input_files("#qr-file", str(ROOT / "demo-qr" / "README.md"))
    page.wait_for_timeout(150)
    check("non-image error", text(page, "#scan-error-title") == "That file isn’t an image", text(page, "#scan-error-title"))

    configure_budget(page)
    upload(page, "no-payee-name.png")
    check("missing payee name shown", text(page, "#details-payee") == "Not provided in QR")
    check("payee name input shown", page.locator("#details-payee-input").is_visible())
    page.click("#details-form button[type=submit]")
    check("missing payee name error", "Add the payee’s name" in text(page, "#details-error"), text(page, "#details-error"))
    page.fill("#details-payee-input", "Corner Kirana")
    check("entered payee name updates suggestion", page.input_value("#category") == "Groceries & Bakery", page.input_value("#category"))
    page.click("#details-form button[type=submit]")
    check("missing payee name can continue", "Corner Kirana · ₹60.00 · Groceries & Bakery" == text(page, "#breakdown") and text(page, "#balance-after") == "₹4,940.00 left", text(page, "#breakdown"))
    check("no page errors", not errors, errors)
    context.close()


def test_manual_entry_and_paste_link(browser):
    print("manual entry and pasted UPI link")
    context, page, errors = fresh(browser)
    configure_budget(page)
    go(page, "checkout-section")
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
    check("unknown shop defaults to Other", page.input_value("#category") == "Other", page.input_value("#category"))
    page.click("#details-form button[type=submit]")
    check("manual before/after", text(page, "#balance-before") == "₹1,000.00 left" and text(page, "#balance-after") == "₹920.00 left")
    page.click("#continue")
    wait_manual(page)
    check("manual handoff has copy link", page.locator("#handoff-actions button", has_text="Copy UPI link").count() == 1)
    page.locator("#handoff-actions button", has_text="Cancel").click()

    page.click("#details-clear")
    page.click("#manual-toggle")
    page.fill("#manual-vpa", "tea.stall@okaxis")
    page.fill("#manual-name", "Tea Stall")
    page.click("#manual-form button[type=submit]")
    check("manual missing amount asks", page.input_value("#amount") == "" and "Not provided" in text(page, "#amount-hint"), text(page, "#amount-hint"))
    check("tea stall suggests Eating Out", page.input_value("#category") == "Eating Out", page.input_value("#category"))
    page.click("#details-clear")

    page.click("#manual-toggle")
    page.locator("#manual-form details summary").click()
    page.fill("#manual-link", "upi://pay?pa=paste.shop@okaxis&pn=Paste%20Shop&am=50.00&cu=INR&tn=Pasted")
    page.click("#manual-link-use")
    check("pasted link payee", text(page, "#details-payee") == "Paste Shop")
    check("pasted link amount fixed", page.input_value("#amount") == "50.00" and page.locator("#amount").get_attribute("readonly") is not None)
    check("pasted link source", "Pasted UPI link" in text(page, "#details-source"))
    check("pasted link note", "Pasted" in text(page, "#details-note"))
    page.click("#details-form button[type=submit]")
    check("pasted link decision", text(page, "#balance-after") == "₹950.00 left", text(page, "#balance-after"))
    check("no page errors", not errors, errors)
    context.close()


def test_sample_isolation(browser):
    print("isolated sample: ₹140 bakery with ₹5,000 groceries budget")
    context, page, errors = fresh(browser)
    go(page, "checkout-section")
    page.click("#sample")
    check("sample decision", text(page, "#decision") == "You’ll have ₹4,860.00 left.", text(page, "#decision"))
    check("sample before is ₹5,000", text(page, "#balance-before") == "₹5,000.00 left", text(page, "#balance-before"))
    check("sample after is ₹4,860", text(page, "#balance-after") == "₹4,860.00 left", text(page, "#balance-after"))
    check("sample note visible", page.locator("#sample-note").is_visible())
    check("sample button says simulate", text(page, "#continue") == "Simulate UPI app")
    check("sample skip impact", "₹0.00 → ₹140.00 of ₹2,000.00 (7%)" in text(page, "#skip-impact"), text(page, "#skip-impact"))
    check("sample budget title", text(page, "#budget-title") == "Sample monthly budget")
    check("sample details shown", text(page, "#details-payee") == "Sunrise Bakery" and page.input_value("#amount") == "140.00" and page.input_value("#category") == "Groceries & Bakery")
    check("sample household totals", text(page, "#household-limit") == "₹23,000.00" and text(page, "#household-spent") == "₹0.00" and text(page, "#household-remaining") == "₹23,000.00 left")
    page.click("#skip")
    check("sample skip status", "Sample · Kept ₹140.00 toward Weekend trip" in text(page, "#status"), text(page, "#status"))
    check("sample goal updated", "₹140.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("sample skip leaves spending unchanged", "₹5,000.00 left" in row_text(page, "Groceries & Bakery") and "₹0.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("sample activity has skipped", "Skipped · kept" in text(page, "#activity") and "Sunrise Bakery" in text(page, "#activity"))
    check("sample never writes real storage", stored(page) is None or stored(page)["entries"] == [], json.dumps(stored(page)))
    check("sample never writes pending", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("sample gone after reload", text(page, "#household-limit") == "Not set" and text(page, "#household-spent") == "₹0.00" and "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("real activity still empty after sample reload", stored(page) is None or stored(page)["entries"] == [])

    page.click("#sample")
    page.click("#continue")
    check("sample opening panel", text(page, "#handoff-title") == "Simulated handoff", text(page, "#handoff-title"))
    check("sample opening says simulation", "No app opened" in text(page, "#handoff-fine"), text(page, "#handoff-fine"))
    page.locator("#handoff-actions button", has_text="Simulate returning to FamTally").click()
    check("sample returned panel", text(page, "#handoff-title") == "Payment not verified")
    check("sample returned copy", "doesn’t confirm payment" in text(page, "#handoff-copy"), text(page, "#handoff-copy"))
    page.locator("#handoff-actions button", has_text="Cancel").click()
    check("sample cancel returns to decision", page.locator("#result").is_visible() and "₹4,860.00 left" in text(page, "#balance-after"))
    check("sample cancel records nothing", "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    page.click("#continue")
    page.locator("#handoff-actions button", has_text="Simulate returning to FamTally").click()
    page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Mark as paid'); b.click(); b.click();")
    page.wait_for_timeout(100)
    check("sample paid status", "Sample · Spend recorded as user-confirmed. Groceries & Bakery balance is now ₹4,860.00 left." == text(page, "#status"), text(page, "#status"))
    check("sample paid updates groceries", "₹4,860.00 left" in row_text(page, "Groceries & Bakery") and "₹140.00 spent of ₹5,000.00" in row_text(page, "Groceries & Bakery"), row_text(page, "Groceries & Bakery"))
    check("sample paid activity", "Paid · user-confirmed" in text(page, "#activity") and "Sunrise Bakery" in text(page, "#activity"))
    check("sample double tap paid once", text(page, "#activity").count("Sunrise Bakery") == 1, text(page, "#activity"))
    check("sample paid never writes real storage", stored(page) is None or stored(page)["entries"] == [], json.dumps(stored(page)))
    page.reload(wait_until="networkidle")
    check("real state untouched after sample paid", text(page, "#household-limit") == "Not set" and text(page, "#household-spent") == "₹0.00" and "₹0.00 of ₹2,000.00 tracked" in text(page, "#goal-label"))
    check("no page errors", not errors, errors)
    context.close()


def test_pending_restore_after_reload(browser):
    print("pending handoff restored after reload")
    context, page, errors = fresh(browser)
    configure_budget(page)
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
    check("restored mark paid updates Eating Out", "₹1,860.00 left" in row_text(page, "Eating Out") and "₹140.00 spent of ₹2,000.00" in row_text(page, "Eating Out"), row_text(page, "Eating Out"))
    check("restored pending cleared", pending(page) is None)
    page.reload(wait_until="networkidle")
    check("restored paid persists", "Paid · user-confirmed" in text(page, "#activity") and "₹1,860.00 left" in row_text(page, "Eating Out"))
    check("no pending after reload", pending(page) is None)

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


def test_return_without_reload(browser):
    print("return to FamTally without reload (simulated app switch)")
    context, page, errors = fresh(browser)
    configure_budget(page)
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


def test_mobile_user_agent_handoff(browser):
    print("mobile user agent: same-tab handoff, return, fallback")
    context, page, errors = fresh(browser, user_agent=ANDROID_UA)
    configure_budget(page)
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
        go(page, "checkout-section")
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
            test_setup_required_and_legacy_history,
            test_demo_bakery_confirm_and_persist,
            test_skip_leaves_spending_unchanged,
            test_category_suggestions_and_correction,
            test_manual_log_cash_and_already_paid,
            test_month_rollover_and_previous_month_history,
            test_missing_amount_handoff_fallback_and_paid,
            test_cancel_and_double_taps,
            test_signed_and_signed_no_amount,
            test_invalid_qr_errors,
            test_manual_entry_and_paste_link,
            test_sample_isolation,
            test_pending_restore_after_reload,
            test_return_without_reload,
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
