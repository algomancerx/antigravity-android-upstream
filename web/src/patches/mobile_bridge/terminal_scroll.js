/**
 * patches/mobile_bridge/terminal_scroll.js - touch scrolling & inertia for xterm.js v6.
 *
 * Antigravity bundles xterm.js v6, which replaces native overflow scrolling on
 * `.xterm-viewport` with a custom `.xterm-scrollable-element` that only listens
 * for mouse `wheel` events. On Android WebView this prevents finger swiping from
 * scrolling the terminal scrollback buffer.
 *
 * This patch adds:
 * - `touch-action: none` and `overscroll-behavior: contain` on `.xterm` surfaces
 *   so vertical drags do not leak to the parent chat/page.
 * - Single-finger touch-to-WheelEvent forwarding with a small tap threshold so
 *   tapping still focuses the terminal and opens the keyboard.
 * - Interruptible momentum/inertia fling on release.
 */
var terminalScrollInstalled = false;

function ensureTerminalScrollStyles() {
  if (!doc || doc.getElementById('ag-mb-terminal-scroll-styles')) return;
  var style = doc.createElement('style');
  style.id = 'ag-mb-terminal-scroll-styles';
  style.textContent = [
    '.xterm,',
    '.xterm .xterm-scrollable-element,',
    '.xterm .xterm-viewport,',
    '.xterm .xterm-screen {',
    '  touch-action: none !important;',
    '  overscroll-behavior: contain;',
    '}'
  ].join('\n');
  (doc.head || doc.documentElement).appendChild(style);
}

function findTerminalScrollTarget(el) {
  if (!el || !el.closest) return null;
  // Let xterm's own scrollbar thumb drag handle touches on the scrollbar.
  if (el.closest('.scrollbar, .slider')) return null;
  var xterm = el.closest('.xterm');
  if (!xterm) return null;
  return xterm.querySelector('.xterm-scrollable-element') || xterm.querySelector('.xterm-screen') || xterm;
}

function dispatchTerminalWheel(target, dx, dy, clientX, clientY) {
  if (!target || (!dx && !dy)) return;
  try {
    var ev = new WheelEvent('wheel', {
      deltaX: dx,
      deltaY: dy,
      deltaMode: 0,
      bubbles: true,
      cancelable: true,
      clientX: clientX || 0,
      clientY: clientY || 0
    });
    target.dispatchEvent(ev);
  } catch (_) {}
}

function installTerminalTouchScroll() {
  if (!doc || terminalScrollInstalled) return;
  terminalScrollInstalled = true;
  ensureTerminalScrollStyles();

  var DRAG_THRESHOLD_PX = 4;
  var MIN_VELOCITY = 0.08; // px/ms
  var MAX_VELOCITY = 3.5;  // px/ms
  var FRICTION = 0.94;     // per ~16.6ms frame

  var activeTarget = null;
  var startX = 0;
  var startY = 0;
  var lastX = 0;
  var lastY = 0;
  var lastTime = 0;
  var velocityY = 0;
  var dragging = false;
  var momentumRaf = 0;

  function stopMomentum() {
    if (momentumRaf) {
      try { global.cancelAnimationFrame(momentumRaf); } catch (_) {}
      momentumRaf = 0;
    }
  }

  function resetGesture() {
    activeTarget = null;
    dragging = false;
    velocityY = 0;
  }

  doc.addEventListener('touchstart', function (ev) {
    stopMomentum();
    if (!ev || !ev.touches || ev.touches.length !== 1) {
      resetGesture();
      return;
    }
    var target = findTerminalScrollTarget(ev.target);
    if (!target) {
      resetGesture();
      return;
    }
    var t = ev.touches[0];
    activeTarget = target;
    startX = lastX = t.clientX;
    startY = lastY = t.clientY;
    lastTime = Date.now();
    velocityY = 0;
    dragging = false;
  }, { passive: true });

  doc.addEventListener('touchmove', function (ev) {
    if (!activeTarget || !ev || !ev.touches || ev.touches.length !== 1) {
      return;
    }
    var t = ev.touches[0];
    var now = Date.now();
    var dx = lastX - t.clientX;
    var dy = lastY - t.clientY;
    var dt = Math.max(1, now - lastTime);

    if (!dragging) {
      var totalX = Math.abs(t.clientX - startX);
      var totalY = Math.abs(t.clientY - startY);
      if (totalX < DRAG_THRESHOLD_PX && totalY < DRAG_THRESHOLD_PX) {
        return;
      }
      dragging = true;
    }

    if (ev.cancelable) {
      ev.preventDefault();
    }

    var instVy = dy / dt;
    velocityY = velocityY * 0.4 + instVy * 0.6;
    if (velocityY > MAX_VELOCITY) velocityY = MAX_VELOCITY;
    if (velocityY < -MAX_VELOCITY) velocityY = -MAX_VELOCITY;

    var sendX = (Math.abs(dx) > Math.abs(dy) * 1.2) ? dx : 0;
    var sendY = sendX ? 0 : dy;
    dispatchTerminalWheel(activeTarget, sendX, sendY, t.clientX, t.clientY);

    lastX = t.clientX;
    lastY = t.clientY;
    lastTime = now;
  }, { passive: false });

  doc.addEventListener('touchend', function () {
    var target = activeTarget;
    var wasDragging = dragging;
    var vy = velocityY;
    var endX = lastX;
    var endY = lastY;
    var elapsed = Date.now() - lastTime;
    resetGesture();

    if (!wasDragging || !target || elapsed > 120 || Math.abs(vy) < MIN_VELOCITY) {
      return;
    }

    var lastFrame = Date.now();
    function step() {
      var now = Date.now();
      var dt = Math.min(34, Math.max(8, now - lastFrame));
      lastFrame = now;

      var deltaY = vy * dt;
      if (Math.abs(deltaY) < 0.5 || Math.abs(vy) < 0.02) {
        momentumRaf = 0;
        return;
      }
      if (!target.isConnected) {
        momentumRaf = 0;
        return;
      }
      dispatchTerminalWheel(target, 0, deltaY, endX, endY);
      vy *= Math.pow(FRICTION, dt / 16.67);
      momentumRaf = global.requestAnimationFrame(step);
    }
    momentumRaf = global.requestAnimationFrame(step);
  }, { passive: true });

  doc.addEventListener('touchcancel', function () {
    stopMomentum();
    resetGesture();
  }, { passive: true });
}
