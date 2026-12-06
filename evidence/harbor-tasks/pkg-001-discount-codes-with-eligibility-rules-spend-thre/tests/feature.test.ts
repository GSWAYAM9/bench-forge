import { ShoppingCart } from '../src/cart';

test('applies case-insensitive percent promo only to eligible categories with max cap and post-discount tax', () => {
  const cart = new ShoppingCart(0.1);
  cart.registerPromoCode({
    code: 'BOOKS20',
    kind: 'percent',
    value: 20,
    eligibleCategories: ['books'],
    minEligibleSubtotalCents: 4000,
    maxDiscountCents: 900,
  });

  cart.addItem({ sku: 'B1', name: 'Compilers', category: 'books', unitPriceCents: 5000, quantity: 1 });
  cart.addItem({ sku: 'G1', name: 'Gift Card', category: 'giftcards', unitPriceCents: 3000, quantity: 1 });

  const res = cart.applyPromoCode('  books20 ');
  assert.equal(res.applied, true);
  assert.equal(res.discountCents, 900);

  const summary = cart.getSummary();
  assert.equal(summary.subtotalCents, 8000);
  assert.equal(summary.discountCents, 900);
  assert.equal(summary.taxCents, 710);
  assert.equal(summary.totalCents, 7810);
});

test('enforces spend threshold against eligible items only, not excluded items', () => {
  const cart = new ShoppingCart(0);
  cart.registerPromoCode({
    code: 'SAVE10',
    kind: 'fixed',
    value: 1000,
    excludedCategories: ['giftcards'],
    minEligibleSubtotalCents: 5000,
  });

  cart.addItem({ sku: 'M1', name: 'Mug', category: 'home', unitPriceCents: 3000, quantity: 1 });
  cart.addItem({ sku: 'GC', name: 'Gift Card', category: 'giftcards', unitPriceCents: 5000, quantity: 1 });

  const rejected = cart.applyPromoCode('SAVE10');
  assert.equal(rejected.applied, false);
  assert.equal(rejected.reason, 'BELOW_MIN_SPEND');
  assert.equal(cart.getSummary().discountCents, 0);
});

test('clamps fixed discount to eligible subtotal and re-evaluates after cart mutation', () => {
  const cart = new ShoppingCart(0);
  cart.registerPromoCode({
    code: 'BIG20',
    kind: 'fixed',
    value: 2000,
    eligibleCategories: ['office'],
    minEligibleSubtotalCents: 1000,
  });

  cart.addItem({ sku: 'P1', name: 'Notebook', category: 'office', unitPriceCents: 1200, quantity: 1 });
  cart.addItem({ sku: 'H1', name: 'Lamp', category: 'home', unitPriceCents: 4000, quantity: 1 });

  const applied = cart.applyPromoCode('BIG20');
  assert.equal(applied.applied, true);
  assert.equal(applied.discountCents, 1200);
  assert.equal(cart.getSummary().totalCents, 4000);

  cart.removeItem('P1');
  assert.equal(cart.getSummary().discountCents, 0);
  assert.equal(cart.getSummary().totalCents, 4000);
});

test('failed promo application preserves previously active valid promo code', () => {
  const cart = new ShoppingCart(0);
  cart.registerPromoCode({ code: 'GOOD5', kind: 'fixed', value: 500 });
  cart.registerPromoCode({ code: 'HIGH', kind: 'fixed', value: 2500, minEligibleSubtotalCents: 10000 });

  cart.addItem({ sku: 'A1', name: 'Cable', category: 'tech', unitPriceCents: 2000, quantity: 1 });
  assert.equal(cart.applyPromoCode('GOOD5').applied, true);

  const failed = cart.applyPromoCode('HIGH');
  assert.equal(failed.applied, false);
  assert.equal(cart.getSummary().discountCents, 500);
});
