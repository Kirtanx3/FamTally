#!/usr/bin/env python3
"""Optional Sarvam-assisted development helper (not used by the app at runtime).

Ruk Ja runs entirely in the browser and never calls Sarvam or any other API.
When SARVAM_API_KEY is set in .env, this script asks Sarvam to review the
user-facing microcopy and propose extra synthetic UPI QR edge cases for tests.
The output is written to docs/sarvam-review.md for a human to review; nothing
is applied automatically.

Usage:
    python3 tools/sarvam_dev.py            # call Sarvam if a key is configured
    python3 tools/sarvam_dev.py --dry-run  # print the prompt without calling
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"
OUT_PATH = ROOT / "docs" / "sarvam-review.md"
MODEL = "sarvam-105b-conversations"


def load_env() -> None:
    if not ENV_PATH.exists():
        return
    for line in ENV_PATH.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def build_prompt() -> str:
    html = (ROOT / "index.html").read_text()
    app = (ROOT / "app.mjs").read_text()
    upi = (ROOT / "upi.mjs").read_text()
    return f"""Review the user-facing copy of Ruk Ja, a mobile-first UPI budget-check app for students and first-job earners in India.

Product rules that the copy must never contradict:
- Ruk Ja checks a purchase against a weekly budget before the user pays.
- Skipping records the amount toward a savings goal as money the user chose to keep. It never records a spend and never moves money.
- Opening a UPI app or returning to Ruk Ja does not verify payment. A spend is recorded only after the user explicitly taps "Mark as paid", and it is labeled "user-confirmed".
- PIN entry and payment authorization stay inside the user's UPI app. Ruk Ja never asks for a PIN.
- Fixed-amount and signed QR details must be preserved exactly. A signed QR without an amount cannot be handed off safely, so manual checkout is offered.
- The sample is isolated from real activity.

Tasks:
1. Flag any copy that is unclear, too long for a phone screen, or could make a user think Ruk Ja verified a payment or moved money.
2. Suggest concise rewrites for the most important strings (scan errors, handoff panel, return panel, skip confirmation).
3. Propose 5 extra synthetic UPI QR payloads for edge-case tests. Use fake UPI IDs only and explain the expected result for each.

Return Markdown with the headings: Copy review, Suggested rewrites, Extra synthetic QR payloads.

--- index.html ---
{html}

--- app.mjs (first 14000 characters) ---
{app[:14000]}

--- upi.mjs (first 8000 characters) ---
{upi[:8000]}
"""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="print the prompt and exit without calling Sarvam")
    args = parser.parse_args()

    load_env()
    prompt = build_prompt()
    if args.dry_run:
        print(prompt)
        return 0

    api_key = os.environ.get("SARVAM_API_KEY", "").strip()
    if not api_key:
        print("SARVAM_API_KEY is empty in .env; skipping the Sarvam review.")
        print("The app does not need this key. Add a key to .env and rerun to generate docs/sarvam-review.md.")
        return 0

    try:
        from sarvamai import SarvamAI
    except ImportError:
        print("The sarvamai package is not installed. Install it with: pip install sarvamai", file=sys.stderr)
        return 1

    client = SarvamAI(api_subscription_key=api_key)
    try:
        response = client.chat.completions(
            model=MODEL,
            messages=[
                {"role": "system", "content": "You are a careful product writer and QA reviewer for a fintech-adjacent budget app. Be concise and concrete."},
                {"role": "user", "content": prompt},
            ],
        )
        content = response.choices[0].message.content
    except Exception as error:  # noqa: BLE001 - surface the API error to the developer
        print(f"Sarvam request failed: {error}", file=sys.stderr)
        return 1

    OUT_PATH.parent.mkdir(exist_ok=True)
    OUT_PATH.write_text(f"# Sarvam copy review\n\nModel: `{MODEL}`\n\n{content}\n")
    print(f"Wrote {OUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
