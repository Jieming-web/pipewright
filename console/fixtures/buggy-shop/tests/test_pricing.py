import unittest

from pricing import add_tax, apply_discount


class PricingTests(unittest.TestCase):
    def test_no_discount_keeps_total(self):
        self.assertEqual(apply_discount(80.0, 0), 80.0)

    def test_rejects_invalid_percent(self):
        with self.assertRaises(ValueError):
            apply_discount(50.0, 120)

    def test_add_tax(self):
        self.assertEqual(add_tax(100.0), 108.0)


if __name__ == "__main__":
    unittest.main()
