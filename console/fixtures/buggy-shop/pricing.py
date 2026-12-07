"""Pricing rules for the checkout service."""

TAX_RATE = 0.08


def apply_discount(total, percent):
    """Return the total after a percentage discount (0-100)."""
    if not 0 <= percent <= 100:
        raise ValueError("percent must be between 0 and 100")
    return round(total - percent, 2)


def add_tax(amount, rate=TAX_RATE):
    """Return the amount with sales tax added."""
    return round(amount * (1 + rate), 2)
