# Synthetic demo QR codes

All payloads are fake and for testing only.

- `fixed-140.png` — `upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR&tn=Filter%20coffee%20and%20sandwich`
- `bakery-140.png` — `upi://pay?pa=sunrise.bakery@okaxis&pn=Sunrise%20Bakery&am=140.00&cu=INR&tn=Bread%20and%20cakes`
- `petrol-500.png` — `upi://pay?pa=shree.petrol@okhdfcbank&pn=Shree%20Petrol%20Pump&am=500.00&cu=INR&tn=Diesel`
- `electricity-1200.png` — `upi://pay?pa=city.power@okicici&pn=City%20Electricity%20Board&am=1200.00&cu=INR&tn=Electricity%20bill`
- `grocery-850.png` — `upi://pay?pa=green.basket@ybl&pn=Green%20Basket%20Groceries&am=850.00&cu=INR&tn=Monthly%20groceries`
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
