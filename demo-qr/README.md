# Synthetic demo QR codes

All payloads are fake and for testing only.

- `fixed-140.png` — `upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR&tn=Filter%20coffee%20and%20sandwich`
- `no-amount.png` — `upi://pay?pa=chai.point@ybl&pn=Chai%20Point&cu=INR&tn=Cutting%20chai`
- `signed-fixed.png` — `upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&am=99.00&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D&mode=04&orgid=159761`
- `signed-no-amount.png` — `upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D`
- `invalid-link.png` — `https://example.com/pay?pa=campus.cafe@okaxis`
- `unsupported.png` — `bitcoin:bc1qdemoaddress?amount=0.001`
- `vpa-only.png` — `campus.cafe@okaxis`
- `missing-payee.png` — `upi://pay?pn=Campus%20Caf%C3%A9&am=140.00&cu=INR`
- `invalid-amount.png` — `upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.999&cu=INR`
- `duplicate-pa.png` — `upi://pay?pa=campus.cafe@okaxis&pa=someone.else@ybl&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR`
- `usd.png` — `upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=10.00&cu=USD`
- `no-payee-name.png` — `upi://pay?pa=corner.kirana@okhdfcbank&am=60.00&cu=INR`
- `not-a-qr.png` — an image with no QR code
