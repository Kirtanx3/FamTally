#!/usr/bin/env python3
"""Generate synthetic UPI QR images used by the demo buttons and tests.

Every payload below is fake: the UPI IDs, names and signatures are invented for
testing Ruk Ja. No real merchant or bank is represented.
"""
from pathlib import Path

import qrcode
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "demo-qr"

PAYLOADS = {
    # Fixed amount, unsigned: the happy path for the ₹140 Campus Café demo.
    "fixed-140": "upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR&tn=Filter%20coffee%20and%20sandwich",
    # Household demo QRs: bakery -> Groceries & Bakery, petrol -> Fuel, power -> Bills.
    "bakery-140": "upi://pay?pa=sunrise.bakery@okaxis&pn=Sunrise%20Bakery&am=140.00&cu=INR&tn=Bread%20and%20cakes",
    "petrol-500": "upi://pay?pa=shree.petrol@okhdfcbank&pn=Shree%20Petrol%20Pump&am=500.00&cu=INR&tn=Diesel",
    "electricity-1200": "upi://pay?pa=city.power@okicici&pn=City%20Electricity%20Board&am=1200.00&cu=INR&tn=Electricity%20bill",
    "grocery-850": "upi://pay?pa=green.basket@ybl&pn=Green%20Basket%20Groceries&am=850.00&cu=INR&tn=Monthly%20groceries",
    # No amount, unsigned: Ruk Ja must ask for an amount and append it on handoff.
    "no-amount": "upi://pay?pa=chai.point@ybl&pn=Chai%20Point&cu=INR&tn=Cutting%20chai",
    # Fixed amount + fake signature: handoff must be byte-for-byte the original.
    "signed-fixed": "upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&am=99.00&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D&mode=04&orgid=159761",
    # Signed but no amount: adding an amount would break the signature, so manual checkout.
    "signed-no-amount": "upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D",
    # Invalid / unsupported payloads for actionable error tests.
    "invalid-link": "https://example.com/pay?pa=campus.cafe@okaxis",
    "unsupported": "bitcoin:bc1qdemoaddress?amount=0.001",
    "vpa-only": "campus.cafe@okaxis",
    "missing-payee": "upi://pay?pn=Campus%20Caf%C3%A9&am=140.00&cu=INR",
    "invalid-amount": "upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.999&cu=INR",
    "duplicate-pa": "upi://pay?pa=campus.cafe@okaxis&pa=someone.else@ybl&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR",
    "usd": "upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=10.00&cu=USD",
    "no-payee-name": "upi://pay?pa=corner.kirana@okhdfcbank&am=60.00&cu=INR",
}


def make_qr(name: str, payload: str) -> None:
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=10,
        border=4,
    )
    qr.add_data(payload)
    qr.make(fit=True)
    image = qr.make_image(fill_color="black", back_color="white").convert("RGB")
    image.save(OUT / f"{name}.png")


def make_not_a_qr() -> None:
    image = Image.new("RGB", (480, 480), "#f2f5ef")
    draw = ImageDraw.Draw(image)
    for y in range(480):
        shade = 210 - int(y * 0.18)
        draw.line([(0, y), (480, y)], fill=(shade, 225, shade - 10))
    draw.rectangle([60, 180, 420, 300], fill="#ffffff", outline="#174a37", width=4)
    draw.text((105, 228), "NO QR CODE HERE", fill="#174a37")
    image.save(OUT / "not-a-qr.png")


def main() -> None:
    OUT.mkdir(exist_ok=True)
    for name, payload in PAYLOADS.items():
        make_qr(name, payload)
    make_not_a_qr()
    lines = ["# Synthetic demo QR codes", "", "All payloads are fake and for testing only.", ""]
    for name, payload in PAYLOADS.items():
        lines.append(f"- `{name}.png` — `{payload}`")
    lines.append("- `not-a-qr.png` — an image with no QR code")
    (OUT / "README.md").write_text("\n".join(lines) + "\n")
    print(f"Wrote {len(PAYLOADS) + 1} images to {OUT}")


if __name__ == "__main__":
    main()
