import unittest

from cart import Cart


class CartTests(unittest.TestCase):
    def test_subtotal(self):
        c = Cart()
        c.add("pen", 2.5, 4)
        c.add("notebook", 5.0)
        self.assertEqual(c.subtotal(), 15.0)

    def test_total_without_coupon(self):
        c = Cart()
        c.add("lamp", 50.0)
        self.assertEqual(c.total(), 54.0)

    def test_rejects_bad_quantity(self):
        with self.assertRaises(ValueError):
            Cart().add("pen", 1.0, 0)


if __name__ == "__main__":
    unittest.main()
