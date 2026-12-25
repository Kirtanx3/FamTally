#!/usr/bin/env python3
"""Camera-scan check using Chromium's fake video device.

Requires ffmpeg (to turn demo-qr/fixed-140.png into a Y4M video) and Playwright
for Python. Start the local server first, then run:

    python3 tests/camera_fake.py

This exercises the real getUserMedia + canvas + jsQR camera loop with a
synthetic QR video. It is not a physical-camera test.
"""
import os
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
BASE = os.environ.get("FAMTALLY_BASE", "http://127.0.0.1:8000/")
QR = ROOT / "demo-qr" / "fixed-140.png"


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        y4m = Path(tmp) / "qr.y4m"
        subprocess.run(
            [
                "ffmpeg", "-y", "-loop", "1", "-i", str(QR),
                "-vf", "scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2:white",
                "-t", "3", "-r", "10", "-pix_fmt", "yuv420p", str(y4m),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with sync_playwright() as p:
            browser = p.chromium.launch(args=[
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                f"--use-file-for-fake-video-capture={y4m}",
            ])
            context = browser.new_context(viewport={"width": 390, "height": 844}, permissions=["camera"])
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(BASE, wait_until="networkidle")
            page.evaluate("localStorage.clear()")
            page.reload(wait_until="networkidle")
            page.click("#scan-camera")
            page.wait_for_selector("#details-form:not([hidden])", timeout=8000)
            assert page.locator("#details-payee").inner_text() == "Campus Café"
            assert page.locator("#details-vpa").inner_text() == "campus.cafe@okaxis"
            assert page.input_value("#amount") == "140.00"
            assert page.input_value("#category") == "Eating Out"
            assert "Scanned with camera" in page.locator("#details-source").inner_text()
            assert not errors, errors
            print("camera fake-device check passed: Campus Café / campus.cafe@okaxis / ₹140.00")
            browser.close()


if __name__ == "__main__":
    main()
