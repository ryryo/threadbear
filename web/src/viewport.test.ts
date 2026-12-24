import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyVisualViewportState, syncVisualViewport, visualViewportState, type VisualViewportTarget } from './viewport.ts';

test('the usual viewport and effective resizes-content need no inline fixing', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 844, offsetTop: 0, scale: 1 }), { active: false });
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 843.4, offsetTop: 0.5, scale: 1 }), { active: false });
});

test('resizes-visual with the keyboard open uses the measured visible height', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 480, offsetTop: 0, scale: 1 }), {
    active: true,
    heightPx: 480,
    offsetTopPx: 0,
  });
});

test('a browser pan under the visible viewport is carried as the top offset and floors fractional height', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 480.8, offsetTop: 24.6, scale: 1 }), {
    active: true,
    heightPx: 480,
    offsetTopPx: 25,
  });
});

test('a taller documentElement clientHeight than visualViewport activates fixed sizing', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 420, clientHeight: 460, visualHeight: 420.9, offsetTop: 0, scale: 1 }), {
    active: true,
    heightPx: 420,
    offsetTopPx: 0,
  });
});

test('pinch zoom never traps the viewport or blocks zooming', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 560, offsetTop: 20, scale: 1.5 }), { active: false });
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 920, offsetTop: 0, scale: 0.85 }), { active: false });
});

test('rubber-band overscroll or a taller visual viewport leaves CSS defaults alone', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 844, offsetTop: -12, scale: 1 }), { active: false });
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 900, offsetTop: 0, scale: 1 }), { active: false });
});

test('a browser without visualViewport leaves the page untouched', () => {
  const remove = syncVisualViewport({} as Window);
  remove();
});

test('bad measurements and unsupported values leave the CSS defaults alone', () => {
  for (const measurements of [
    { innerHeight: 0, visualHeight: 480, offsetTop: 0, scale: 1 },
    { innerHeight: 844, visualHeight: 0, offsetTop: 0, scale: 1 },
    { innerHeight: 844, visualHeight: Number.NaN, offsetTop: 0, scale: 1 },
    { innerHeight: 844, visualHeight: 480, offsetTop: 0, scale: Number.POSITIVE_INFINITY },
    { innerHeight: 844, clientHeight: 0, visualHeight: 480, offsetTop: 0, scale: 1 },
    { innerHeight: 844, clientHeight: Number.NaN, visualHeight: 480, offsetTop: 0, scale: 1 },
    { innerHeight: 844, visualHeight: 480, offsetTop: 0, scale: 0 },
  ]) {
    assert.deepEqual(visualViewportState(measurements), { active: false });
  }
});

function fakeRoot() {
  const properties = new Map<string, string>();
  const attributes = new Map<string, string>();
  const root: VisualViewportTarget = {
    style: {
      setProperty: (name, value) => void properties.set(name, value),
      removeProperty: (name) => void properties.delete(name),
    },
    setAttribute: (name, value) => void attributes.set(name, value),
    removeAttribute: (name) => void attributes.delete(name),
  };
  return { root, properties, attributes };
}

test('opening then folding the keyboard sets and clears the variables', () => {
  const { root, properties, attributes } = fakeRoot();
  applyVisualViewportState(root, visualViewportState({ innerHeight: 844, visualHeight: 480, offsetTop: 0, scale: 1 }));
  assert.equal(properties.get('--app-height'), '480px');
  assert.equal(properties.get('--app-offset-top'), '0px');
  assert.equal(attributes.get('data-visual-viewport'), 'active');
  applyVisualViewportState(root, visualViewportState({ innerHeight: 844, visualHeight: 844, offsetTop: 0, scale: 1 }));
  assert.equal(properties.has('--app-height'), false);
  assert.equal(properties.has('--app-offset-top'), false);
  assert.equal(attributes.has('data-visual-viewport'), false);
});

test('a negative pan is clamped rather than pulling the app upward', () => {
  assert.deepEqual(visualViewportState({ innerHeight: 844, visualHeight: 480, offsetTop: -12, scale: 1 }), {
    active: true,
    heightPx: 480,
    offsetTopPx: 0,
  });
});
