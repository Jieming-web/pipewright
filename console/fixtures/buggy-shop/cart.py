"""Shopping cart totals."""

from pricing import add_tax, apply_discount


class Cart:
    def __init__(self):
        self.items = []

    def add(self, name, price, qty=1):
        if price < 0 or qty < 1:
            raise ValueError("price must be >= 0 and qty >= 1")
        self.items.append((name, price, qty))

    def subtotal(self):
        return round(sum(price * qty for _, price, qty in self.items), 2)

    def total(self, coupon_percent=0):
        """Subtotal, minus the coupon, plus tax."""
        return add_tax(apply_discount(self.subtotal(), coupon_percent))
