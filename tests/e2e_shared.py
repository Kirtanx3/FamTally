#!/usr/bin/env python3
"""End-to-end checks for the FamTally shared household ledger.

Starts its own Node server with a temporary SQLite database, then drives two
separate browser sessions (plus a non-member) with Playwright.

Run with:
    python3 tests/e2e_shared.py [chromium|firefox|brave]
"""
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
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
PASSWORD = "password123"
passed = []


def check(name, condition, detail=""):
    if not condition:
        raise AssertionError(f"{name}: {detail}")
    passed.append(name)
    print(f"  ok  {name}")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_server():
    port = free_port()
    temp_dir = tempfile.mkdtemp(prefix="famtally-e2e-")
    db_path = os.path.join(temp_dir, "famtally.sqlite")
    env = {
        **os.environ,
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "FAMTALLY_DB": db_path,
        "INVITE_TTL_MINUTES": "60",
    }
    proc = subprocess.Popen(
        ["node", "server.mjs"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    base = f"http://127.0.0.1:{port}/"
    deadline = time.time() + 10
    while time.time() < deadline:
        if proc.poll() is not None:
            output = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(f"server exited early: {output}")
        try:
            with urllib.request.urlopen(base + "api/health", timeout=1) as response:
                if response.status == 200:
                    return proc, base, db_path, temp_dir
        except Exception:
            time.sleep(0.1)
    proc.terminate()
    raise RuntimeError("server did not become healthy in time")


def stop_server(proc, temp_dir):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
    shutil.rmtree(temp_dir, ignore_errors=True)


def open_page(browser, url, clear=False):
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
    page.on("console", lambda message: errors.append(f"console {message.type}: {message.text}") if message.type == "error" else None)
    page.goto(url, wait_until="networkidle")
    if clear:
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
    return context, page, errors


def go(page, hash_name):
    page.evaluate("(h) => { if (window.location.hash !== '#' + h) window.location.hash = h; }", hash_name)
    page.wait_for_timeout(80)


def text(page, selector):
    return page.locator(selector).inner_text().strip()


def row_text(page, category):
    return page.locator("#balances li", has_text=category).first.inner_text().replace("\n", " | ")


def register(page, name, email):
    page.fill("#auth-name", name)
    page.fill("#auth-email", email)
    page.fill("#auth-password", PASSWORD)
    page.click("#auth-register")
    page.wait_for_selector("#auth-signed-in:not([hidden])", timeout=5000)
    page.wait_for_timeout(150)


def create_household(page, name):
    page.fill("#household-name-input", name)
    page.click("#create-household-form button[type=submit]")
    page.wait_for_function("(n) => document.getElementById('household-name').textContent === n", arg=name, timeout=5000)
    page.wait_for_timeout(150)


def configure_shared_budget(page, overrides=None):
    go(page, "budget-section")
    limits = {**DEFAULT_LIMITS, **(overrides or {})}
    if not page.locator("#budget-settings").evaluate("el => el.open"):
        page.locator("#budget-settings summary").click()
    for category, rupees in limits.items():
        page.locator(f'input[data-category="{category}"]').fill(str(rupees))
    page.click("#settings button[type=submit]")
    page.wait_for_function("() => document.getElementById('settings-status').textContent.includes('Monthly budget saved')", timeout=5000)
    page.wait_for_timeout(150)


def create_invite(page):
    go(page, "household-section")
    page.click("#create-invite")
    page.wait_for_function("() => document.getElementById('invite-link').value.includes('?invite=')", timeout=5000)
    return page.input_value("#invite-link")


def household_id(page):
    return page.evaluate("async () => (await (await fetch('/api/me')).json()).households[0].id")


def shared_state(page, hid):
    return page.evaluate(
        "async (id) => (await (await fetch('/api/households/' + encodeURIComponent(id))).json()).state",
        hid,
    )


def sample_paid(page, double_click=True):
    go(page, "checkout-section")
    page.click("#sample")
    page.wait_for_selector("#result:not([hidden])", timeout=5000)
    page.click("#continue")
    page.wait_for_selector("#handoff-title:has-text('Simulated handoff')", timeout=5000)
    page.locator("#handoff-actions button", has_text="Simulate returning to FamTally").click()
    page.wait_for_selector("#handoff-title:has-text('Payment not verified')", timeout=5000)
    if double_click:
        page.evaluate("const b = [...document.querySelectorAll('#handoff-actions button')].find(x => x.textContent === 'Mark as paid'); b.click(); b.click();")
    else:
        page.locator("#handoff-actions button", has_text="Mark as paid").click()
    page.wait_for_function("() => document.getElementById('status').textContent.includes('Spend recorded as user-confirmed')", timeout=5000)
    page.wait_for_timeout(200)


def test_acceptance_flow(browser, base):
    print("acceptance: create household, invite, accept, ₹140 sample, sync, reload, non-member, duplicate")
    context_a, page_a, errors_a = open_page(browser, base, clear=True)
    go(page_a, "household-section")
    register(page_a, "Asha", "asha@example.com")
    create_household(page_a, "Sharma family")
    hid = household_id(page_a)
    configure_shared_budget(page_a, {"Groceries & Bakery": 5000})
    check("owner sees shared ₹5,000 groceries limit", "₹5,000.00 left" in row_text(page_a, "Groceries & Bakery"), row_text(page_a, "Groceries & Bakery"))
    invite_link = create_invite(page_a)
    check("invite link is expiring and shareable", "?invite=" in invite_link and "#household-section" in invite_link, invite_link)
    check("invite expiry is shown", "Expires" in text(page_a, "#invite-expiry-text"), text(page_a, "#invite-expiry-text"))

    context_b, page_b, errors_b = open_page(browser, invite_link)
    check("invitee lands on household screen", page_b.evaluate("location.hash") == "#household-section")
    check("invitee sees invite notice", "household invite" in text(page_b, "#invite-notice"), text(page_b, "#invite-notice"))
    register(page_b, "Ravi", "ravi@example.com")
    check("invite token is prefilled after sign-in", page_b.input_value("#invite-token") != "")
    page_b.click("#accept-invite-form button[type=submit]")
    page_b.wait_for_function("() => document.getElementById('household-status').textContent.includes('Joined')", timeout=5000)
    page_b.wait_for_timeout(200)
    members = text(page_b, "#household-members")
    check("both members are listed", "Asha" in members and "Ravi" in members, members)
    check("invitee is viewing the shared ledger", page_b.input_value("#household-select") == hid, page_b.input_value("#household-select"))

    sample_paid(page_b, double_click=True)
    check("shared status attributes the expense to Ravi", "by Ravi" in text(page_b, "#status"), text(page_b, "#status"))
    check("invitee sees ₹140 spent", text(page_b, "#household-spent") == "₹140.00", text(page_b, "#household-spent"))
    check("invitee sees ₹4,860 left", "₹4,860.00 left" in row_text(page_b, "Groceries & Bakery") and "₹140.00 spent of ₹5,000.00" in row_text(page_b, "Groceries & Bakery"), row_text(page_b, "Groceries & Bakery"))
    check("invitee activity shows member attribution", "Added by Ravi" in text(page_b, "#activity") and "Sunrise Bakery" in text(page_b, "#activity"), text(page_b, "#activity"))

    state_b = shared_state(page_b, hid)
    check("duplicate confirmation records only one expense", len(state_b["entries"]) == 1 and state_b["entries"][0]["amount"] == 14000, json.dumps(state_b["entries"]))
    check("server attributes entry to Ravi", state_b["entries"][0]["memberName"] == "Ravi", json.dumps(state_b["entries"][0]))
    duplicate = context_b.request.post(
        base + f"api/households/{hid}/entries",
        data={"entry": state_b["entries"][0]},
    )
    duplicate_body = duplicate.json()
    check("API duplicate returns duplicate=true", duplicate.status == 200 and duplicate_body.get("duplicate") is True, duplicate_body)
    check("API duplicate leaves one expense", len(duplicate_body["state"]["entries"]) == 1, json.dumps(duplicate_body["state"]["entries"]))

    page_a.reload(wait_until="networkidle")
    page_a.wait_for_function("() => document.getElementById('household-spent').textContent === '₹140.00'", timeout=5000)
    go(page_a, "home-section")
    check("owner sees ₹140 spent after reload", text(page_a, "#household-spent") == "₹140.00", text(page_a, "#household-spent"))
    go(page_a, "budget-section")
    check("owner sees ₹4,860 left after reload", "₹4,860.00 left" in row_text(page_a, "Groceries & Bakery") and "₹140.00 spent of ₹5,000.00" in row_text(page_a, "Groceries & Bakery"), row_text(page_a, "Groceries & Bakery"))
    go(page_a, "activity-section")
    check("owner sees member attribution after reload", "Added by Ravi" in text(page_a, "#activity") and "Sunrise Bakery" in text(page_a, "#activity"), text(page_a, "#activity"))

    page_b.reload(wait_until="networkidle")
    page_b.wait_for_function("() => document.getElementById('household-spent').textContent === '₹140.00'", timeout=5000)
    go(page_b, "home-section")
    check("invitee sees ₹140 spent after reload", text(page_b, "#household-spent") == "₹140.00", text(page_b, "#household-spent"))
    go(page_b, "budget-section")
    check("invitee sees ₹4,860 left after reload", "₹4,860.00 left" in row_text(page_b, "Groceries & Bakery"), row_text(page_b, "Groceries & Bakery"))
    go(page_b, "activity-section")
    check("invitee sees member attribution after reload", "Added by Ravi" in text(page_b, "#activity"), text(page_b, "#activity"))

    # Non-member cannot read or write the household ledger.
    context_c, page_c, errors_c = open_page(browser, base, clear=True)
    go(page_c, "household-section")
    register(page_c, "Charlie", "charlie@example.com")
    options = [option.inner_text() for option in page_c.locator("#household-select option").all()]
    check("non-member UI does not list the household", len(options) == 1 and "This device only" in options[0], options)
    check("non-member GET is forbidden", context_c.request.get(base + f"api/households/{hid}").status == 403)
    check("non-member budget write is forbidden", context_c.request.put(
        base + f"api/households/{hid}/budget",
        data={"limits": {k: v * 100 for k, v in DEFAULT_LIMITS.items()}, "goal": {"name": "Hijack", "target": 1}},
    ).status == 403)
    check("non-member entry write is forbidden", context_c.request.post(
        base + f"api/households/{hid}/entries",
        data={"entry": {"id": "evil-1", "merchant": "Evil", "amount": 100, "category": "Other", "kind": "paid", "time": int(time.time() * 1000)}},
    ).status == 403)
    check("non-member import is forbidden", context_c.request.post(
        base + f"api/households/{hid}/import",
        data={"confirm": True, "state": {"entries": []}},
    ).status == 403)
    check("non-member invite creation is forbidden", context_c.request.post(
        base + f"api/households/{hid}/invites",
        data={"expiresInMinutes": 60},
    ).status == 403)
    check("non-member invite list is forbidden", context_c.request.get(base + f"api/households/{hid}/invites").status == 403)

    check("no owner page errors", not errors_a, errors_a)
    check("no invitee page errors", not errors_b, errors_b)
    check("no non-member page errors", not errors_c, errors_c)
    context_a.close()
    context_b.close()
    context_c.close()


def test_explicit_transfer_and_local_ledger(browser, base):
    print("explicit transfer: local ledger stays intact, shared household starts empty")
    context, page, errors = open_page(browser, base, clear=True)
    local_state = {
        "version": 2,
        "limitsConfigured": True,
        "limits": {k: v * 100 for k, v in DEFAULT_LIMITS.items()},
        "goal": {"name": "Local goal", "target": 200000},
        "entries": [{
            "id": "local-1",
            "merchant": "Local Shop",
            "amount": 50000,
            "category": "Household",
            "kind": "paid",
            "time": int(time.time() * 1000),
            "source": "manual-log",
            "method": "cash",
            "confirmed": "user-confirmed",
            "upi": None,
        }],
    }
    page.evaluate("(state) => localStorage.setItem('ruk-ja-v1', JSON.stringify(state))", local_state)
    page.reload(wait_until="networkidle")
    check("single-device ledger still shows its expense", text(page, "#household-spent") == "₹500.00", text(page, "#household-spent"))

    go(page, "household-section")
    register(page, "Asha Transfer", "asha.transfer@example.com")
    create_household(page, "Transfer house")
    hid = household_id(page)
    check("shared household starts empty (no automatic transfer)", len(shared_state(page, hid)["entries"]) == 0)
    check("shared view shows zero spent", text(page, "#household-spent") == "₹0.00", text(page, "#household-spent"))
    stored_local = page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-v1'))")
    check("local ledger is still stored on device", len(stored_local["entries"]) == 1 and stored_local["entries"][0]["merchant"] == "Local Shop")

    go(page, "household-section")
    page.click("#transfer-local")
    check("transfer asks for explicit confirmation", page.locator("#transfer-confirm-box").is_visible())
    check("transfer confirmation explains the copy", "Local Shop" not in text(page, "#transfer-confirm-text") and "1 expense" in text(page, "#transfer-confirm-text"), text(page, "#transfer-confirm-text"))
    page.click("#transfer-confirm")
    page.wait_for_function("() => document.getElementById('household-status').textContent.includes('Copied')", timeout=5000)
    page.wait_for_timeout(200)
    state = shared_state(page, hid)
    check("transfer copies the expense into the household", len(state["entries"]) == 1 and state["entries"][0]["merchant"] == "Local Shop", json.dumps(state["entries"]))
    check("transferred entry is attributed to the importer", state["entries"][0]["memberName"] == "Asha Transfer", json.dumps(state["entries"][0]))
    check("transfer copies monthly limits", state["limitsConfigured"] is True and state["limits"]["Groceries & Bakery"] == 500000)
    stored_local = page.evaluate("JSON.parse(localStorage.getItem('ruk-ja-v1'))")
    check("local ledger is not deleted by transfer", len(stored_local["entries"]) == 1 and stored_local["entries"][0]["merchant"] == "Local Shop")

    sample_paid(page, double_click=False)
    check("shared household now has both expenses", text(page, "#household-spent") == "₹640.00", text(page, "#household-spent"))
    go(page, "household-section")
    page.select_option("#household-select", "local")
    page.wait_for_timeout(200)
    check("switching back to this device shows the local ledger", text(page, "#household-spent") == "₹500.00", text(page, "#household-spent"))
    page.select_option("#household-select", hid)
    page.wait_for_timeout(200)
    check("switching back to the household shows shared totals", text(page, "#household-spent") == "₹640.00", text(page, "#household-spent"))
    check("no page errors", not errors, errors)
    context.close()


def test_expired_invite_ui(browser, base, db_path):
    print("expired invite is rejected in the UI")
    context_a, page_a, errors_a = open_page(browser, base, clear=True)
    go(page_a, "household-section")
    register(page_a, "Expiry Owner", "expiry.owner@example.com")
    create_household(page_a, "Expiry house")
    link = create_invite(page_a)
    token = urllib.parse.parse_qs(urllib.parse.urlparse(link).query)["invite"][0]
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    with sqlite3.connect(db_path) as db:
        db.execute("UPDATE invites SET expires_at = ? WHERE token_hash = ?", (int(time.time() * 1000) - 1000, token_hash))
        db.commit()

    context_b, page_b, errors_b = open_page(browser, link)
    register(page_b, "Late Ravi", "late.ravi@example.com")
    page_b.click("#accept-invite-form button[type=submit]")
    page_b.wait_for_selector("#invite-error:not([hidden])", timeout=5000)
    check("expired invite shows an actionable error", "expired" in text(page_b, "#invite-error").lower(), text(page_b, "#invite-error"))
    options = [option.inner_text() for option in page_b.locator("#household-select option").all()]
    check("expired invite does not join the household", len(options) == 1, options)
    check("no owner page errors", not errors_a, errors_a)
    # The browser logs the expected 410 response for the expired invite.
    unexpected_b = [error for error in errors_b if "410" not in error]
    check("no invitee page errors", not unexpected_b, unexpected_b)
    context_a.close()
    context_b.close()


def test_shared_pending_handoff_restore(browser, base):
    print("shared pending UPI handoff restores after reload and records to the household")
    context_a, page_a, errors_a = open_page(browser, base, clear=True)
    go(page_a, "household-section")
    register(page_a, "Pending Owner", "pending.owner@example.com")
    create_household(page_a, "Pending house")
    hid = household_id(page_a)
    configure_shared_budget(page_a, {"Groceries & Bakery": 5000})
    link = create_invite(page_a)

    context_b, page_b, errors_b = open_page(browser, link)
    register(page_b, "Pending Ravi", "pending.ravi@example.com")
    page_b.click("#accept-invite-form button[type=submit]")
    page_b.wait_for_function("() => document.getElementById('household-status').textContent.includes('Joined')", timeout=5000)
    page_b.wait_for_timeout(200)

    go(page_b, "checkout-section")
    page_b.set_input_files("#qr-file", str(ROOT / "demo-qr" / "bakery-140.png"))
    page_b.wait_for_selector("#details-form:not([hidden])", timeout=5000)
    page_b.click("#details-form button[type=submit]")
    page_b.wait_for_selector("#result:not([hidden])", timeout=5000)
    page_b.click("#continue")
    page_b.wait_for_selector("#handoff-title:has-text('Pay manually in your UPI app')", timeout=6000)
    page_b.reload(wait_until="networkidle")
    page_b.wait_for_selector("#handoff-title:has-text('Payment not verified')", timeout=5000)
    check("shared pending handoff is restored after reload", "restored after reload" in text(page_b, "#handoff-copy"), text(page_b, "#handoff-copy"))
    page_b.locator("#handoff-actions button", has_text="Mark as paid").click()
    page_b.wait_for_function("() => document.getElementById('status').textContent.includes('by Pending Ravi')", timeout=5000)
    page_b.wait_for_timeout(200)
    state = shared_state(page_b, hid)
    check("restored shared handoff records one attributed expense", len(state["entries"]) == 1 and state["entries"][0]["memberName"] == "Pending Ravi", json.dumps(state["entries"]))
    check("restored shared handoff updates the budget", "₹4,860.00 left" in row_text(page_b, "Groceries & Bakery"), row_text(page_b, "Groceries & Bakery"))
    check("no owner page errors", not errors_a, errors_a)
    check("no invitee page errors", not errors_b, errors_b)
    context_a.close()
    context_b.close()


def main():
    proc, base, db_path, temp_dir = start_server()
    try:
        with sync_playwright() as p:
            if BROWSER == "brave":
                browser = p.chromium.launch(executable_path="/usr/bin/brave-browser", args=["--no-sandbox"])
            else:
                browser = getattr(p, BROWSER).launch()
            print(f"Browser: {BROWSER} {browser.version}")
            print(f"Server: {base}")
            test_acceptance_flow(browser, base)
            test_explicit_transfer_and_local_ledger(browser, base)
            test_expired_invite_ui(browser, base, db_path)
            test_shared_pending_handoff_restore(browser, base)
            browser.close()
    finally:
        stop_server(proc, temp_dir)
    print(f"\n{BROWSER}: {len(passed)} shared-household checks passed")


if __name__ == "__main__":
    main()
