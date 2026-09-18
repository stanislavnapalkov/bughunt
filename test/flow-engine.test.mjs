import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUrlRole, isProtectedAction, detectSiteTypeFromSignals } from '../server/flow-engine.mjs';

test('classifies common user-flow destinations without executing them', () => {
  assert.equal(classifyUrlRole('https://example.com/'), 'home');
  assert.equal(classifyUrlRole('https://example.com/search?q=book'), 'search');
  assert.equal(classifyUrlRole('https://example.com/products/book-1'), 'product');
  assert.equal(classifyUrlRole('https://example.com/cart'), 'cart');
  assert.equal(classifyUrlRole('https://example.com/checkout'), 'checkout');
  assert.equal(classifyUrlRole('https://example.com/sign-in'), 'login');
  assert.equal(classifyUrlRole('https://example.com/register'), 'registration');
  assert.equal(classifyUrlRole('not a url'), 'other');
});

test('blocks persistent or destructive actions in public flow mode', () => {
  assert.equal(isProtectedAction('/checkout'), true);
  assert.equal(isProtectedAction('/account?action=delete'), true);
  assert.equal(isProtectedAction('Place order'), true);
  assert.equal(isProtectedAction('/unsubscribe?token=abc'), true);
  assert.equal(isProtectedAction('/courses/introduction'), false);
  assert.equal(isProtectedAction('/search?q=book'), false);
});

test('allows isolated add-to-cart exploration but blocks purchase completion', () => {
  assert.equal(isProtectedAction('Add to cart'), false);
  assert.equal(isProtectedAction('/cart'), false);
  assert.equal(isProtectedAction('Checkout'), true);
  assert.equal(isProtectedAction('Place order'), true);
});


test('detects education products without assuming a shopping cart', () => {
  const profile = detectSiteTypeFromSignals({
    title: 'StudioLearn',
    body: 'Explore courses, instructors and lessons. Enroll for free and continue learning.',
    controls: [
      { text: 'Courses', href: 'https://www.studiolearn.net/courses' },
      { text: 'Enroll for free', href: 'https://www.studiolearn.net/courses/example' }
    ],
    hostname: 'www.studiolearn.net'
  });
  assert.equal(profile.type, 'education');
  assert.ok(['medium', 'high'].includes(profile.confidence));
});

test('detects commerce separately from education', () => {
  const profile = detectSiteTypeFromSignals({
    title: 'Example Shop',
    body: 'Products Shopping cart Checkout',
    controls: [{ text: 'Add to cart', href: 'https://shop.example/products/1' }]
  });
  assert.equal(profile.type, 'commerce');
});
