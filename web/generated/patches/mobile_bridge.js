(function(){
/**
 * patches/mobile_bridge/config.js - guard, state, and native bridge helpers.
 *
 * First fragment: if the patch already installed, exit the whole IIFE.
 * Zero dependency on minified identifiers inside upstream main.js.
 */
'use strict';

if (window.__agMobileBridge && window.__agMobileBridge.__installed) {
  return;
}

var global = window;
var doc = global.document;

var STORAGE_KEYS = {
  desktopMode: 'ag_desktop_mode',
  extraKeys: 'ag_extra_keys_visible',
  pillTop: 'ag_mb_pill_top',
  previewPort: 'ag_mb_preview_port'
};

var PREVIEW_PRESETS = [3000, 5173, 8000, 8080];

var state = {
  installed: false,
  drawerOpen: false,
  lastEditable: null,
  lastTerminal: null,
  terminalActive: false,
  pendingShare: null,
  shareDeliveries: 0,
  extraKeyDispatches: 0,
  voiceDeliveries: 0,
  imagePastes: 0,
  pasteInterceptorInstalled: false,
  dictating: false,
  voiceInterim: '',
  voiceServiceActive: false,
  voiceServiceMuted: false,
  activeVoiceSockets: [],
  activeMicTracks: [],
  toastTimer: 0,
  uiMounted: false
};

function getAndroid() {
  try {
    return global.Android || global.AndroidBridge || null;
  } catch (_) {
    return null;
  }
}

function getNativeToken() {
  try {
    return typeof global.__AG_NATIVE_BRIDGE_TOKEN__ === 'string'
      ? global.__AG_NATIVE_BRIDGE_TOKEN__
      : '';
  } catch (_) {
    return '';
  }
}

function readStorage(key) {
  try {
    return global.localStorage ? global.localStorage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

function writeStorage(key, val) {
  try {
    if (global.localStorage) global.localStorage.setItem(key, String(val));
  } catch (_) {}
}

function getDesktopModeState() {
  var android = getAndroid();
  try {
    if (android && typeof android.isDesktopMode === 'function') {
      return !!android.isDesktopMode();
    }
  } catch (_) {}
  return readStorage(STORAGE_KEYS.desktopMode) === 'true';
}

function setDesktopModeState(enabled) {
  var next = !!enabled;
  writeStorage(STORAGE_KEYS.desktopMode, next);
  var android = getAndroid();
  try {
    if (android && typeof android.setDesktopMode === 'function') {
      android.setDesktopMode(next);
      return true;
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] setDesktopMode failed:', e); } catch (_) {}
  }
  return false;
}

function getExtraKeysState() {
  var android = getAndroid();
  try {
    if (android && typeof android.isExtraKeysVisible === 'function') {
      return !!android.isExtraKeysVisible();
    }
  } catch (_) {}
  return readStorage(STORAGE_KEYS.extraKeys) === 'true';
}

function setExtraKeysState(visible) {
  var next = !!visible;
  writeStorage(STORAGE_KEYS.extraKeys, next);
  var android = getAndroid();
  try {
    if (android && typeof android.setExtraKeysVisible === 'function') {
      android.setExtraKeysVisible(next);
      return true;
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] setExtraKeysVisible failed:', e); } catch (_) {}
  }
  return false;
}

function setTerminalActiveState(active) {
  var next = !!active;
  if (state.terminalActive === next) return false;
  state.terminalActive = next;
  var android = getAndroid();
  try {
    if (android && typeof android.setTerminalActive === 'function') {
      android.setTerminalActive(next);
      return true;
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] setTerminalActive failed:', e); } catch (_) {}
  }
  return false;
}

function normalizeLocalPreviewUrl(raw) {
  var s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^\d{1,5}$/.test(s)) {
    var portNum = parseInt(s, 10);
    if (portNum < 1 || portNum > 65535) return '';
    return 'http://localhost:' + portNum;
  }
  if (/^(localhost|127\.0\.0\.1)(:\d{1,5})?(\/.*)?$/i.test(s)) {
    s = 'http://' + s;
  }
  try {
    var parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    var host = (parsed.hostname || '').toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1') return '';
    return parsed.toString();
  } catch (_) {
    return '';
  }
}

function triggerLocalPreview(rawUrl) {
  var url = normalizeLocalPreviewUrl(rawUrl);
  if (!url) return { ok: false, reason: 'invalid_url' };
  var android = getAndroid();
  try {
    if (android && typeof android.openLocalPreview === 'function') {
      var opened = android.openLocalPreview(getNativeToken(), url);
      if (opened === false) return { ok: false, reason: 'native_rejected' };
      return { ok: true, url: url };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] openLocalPreview failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  return { ok: false, reason: 'bridge_unavailable' };
}

function triggerRemotePortal() {
  var android = getAndroid();
  try {
    if (android && typeof android.openRemotePortal === 'function') {
      var opened = android.openRemotePortal(getNativeToken());
      if (opened === false) return { ok: false, reason: 'native_rejected' };
      return { ok: true, url: 'https://antigravity.google.com' };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] openRemotePortal failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  return { ok: false, reason: 'bridge_unavailable' };
}

/**
 * patches/mobile_bridge/composer.js - composer discovery & React-safe insertion.
 */
function isOwnBridgeElement(el) {
  if (!el || el.nodeType !== 1) return false;
  try {
    if (el.closest && el.closest('[data-ag-mobile-bridge="true"]')) return true;
  } catch (_) {}
  return false;
}

function isTerminalElement(el) {
  if (!el || el.nodeType !== 1) return false;
  try {
    if (el.classList && el.classList.contains('xterm-helper-textarea')) return true;
    if (el.closest && el.closest('.xterm, .xterm-screen, [data-terminal="true"]')) return true;
  } catch (_) {}
  return false;
}

function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (isOwnBridgeElement(el) || isTerminalElement(el)) return false;
  var tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') {
    return !el.disabled && !el.readOnly;
  }
  if (tag === 'INPUT') {
    if (el.disabled || el.readOnly) return false;
    var t = (el.type || 'text').toLowerCase();
    return t === 'text' || t === 'search' || t === 'url' || t === 'email';
  }
  if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
    return true;
  }
  if (el.getAttribute('role') === 'textbox' && el.getAttribute('aria-readonly') !== 'true') {
    return true;
  }
  return false;
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  try {
    var style = global.getComputedStyle ? global.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
      return false;
    }
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect) return true;
    return rect.width > 8 && rect.height > 8;
  } catch (_) {
    return true;
  }
}

function scoreComposerCandidate(el) {
  var score = 0;
  var tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') score += 30;
  else if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') score += 35;
  else if (el.getAttribute('role') === 'textbox') score += 25;
  else score += 5;

  var attrs = (
    (el.getAttribute('placeholder') || '') + ' ' +
    (el.getAttribute('aria-label') || '') + ' ' +
    (el.getAttribute('data-testid') || '') + ' ' +
    (el.getAttribute('data-placeholder') || '') + ' ' +
    (el.className && typeof el.className === 'string' ? el.className : '')
  ).toLowerCase();

  if (/ask|message|prompt|chat|composer|cascade|agent|send/.test(attrs)) score += 40;
  if (/search|filter|find/.test(attrs)) score -= 25;

  try {
    var rect = el.getBoundingClientRect();
    if (rect.width >= 160) score += 15;
    if (rect.height >= 24) score += 10;
    if (global.innerHeight && rect.bottom > global.innerHeight * 0.45) score += 15;
  } catch (_) {}

  if (el === doc.activeElement) score += 50;
  if (el === state.lastEditable) score += 20;
  return score;
}

function findComposer() {
  if (!doc) return null;
  var active = doc.activeElement;
  if (isEditableElement(active) && isElementVisible(active)) {
    return active;
  }
  if (state.lastEditable && isEditableElement(state.lastEditable) && isElementVisible(state.lastEditable)) {
    return state.lastEditable;
  }
  var selector = 'textarea, [contenteditable="true"], [role="textbox"], input[type="text"], input:not([type])';
  var nodes = [];
  try {
    nodes = doc.querySelectorAll(selector);
  } catch (_) {
    return null;
  }
  var best = null;
  var bestScore = -9999;
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (!isEditableElement(el) || !isElementVisible(el)) continue;
    var s = scoreComposerCandidate(el);
    if (s > bestScore) {
      bestScore = s;
      best = el;
    }
  }
  return best;
}

function dispatchInputEvents(el, insertedText) {
  try {
    if (typeof global.InputEvent === 'function') {
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        inputType: 'insertText',
        data: insertedText
      }));
    } else {
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: false }));
    }
  } catch (_) {
    try {
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: false }));
    } catch (_) {}
  }
  try {
    el.dispatchEvent(new Event('change', { bubbles: true, cancelable: false }));
  } catch (_) {}
}

function setNativeControlValue(el, nextValue) {
  var tag = (el.tagName || '').toUpperCase();
  var proto = tag === 'TEXTAREA'
    ? (global.HTMLTextAreaElement && global.HTMLTextAreaElement.prototype)
    : (global.HTMLInputElement && global.HTMLInputElement.prototype);
  var desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (desc && typeof desc.set === 'function') {
    desc.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
}

function insertIntoTextControl(el, text, separatorIfNonEmpty) {
  try { el.focus(); } catch (_) {}
  var current = typeof el.value === 'string' ? el.value : '';
  var start = typeof el.selectionStart === 'number' ? el.selectionStart : current.length;
  var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : current.length;
  if (start < 0 || start > current.length) start = current.length;
  if (end < start || end > current.length) end = start;

  var insert = text;
  if (separatorIfNonEmpty && start > 0 && !/\s$/.test(current.slice(0, start))) {
    insert = separatorIfNonEmpty + insert;
  }
  var nextValue = current.slice(0, start) + insert + current.slice(end);
  setNativeControlValue(el, nextValue);
  var caret = start + insert.length;
  try {
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(caret, caret);
    }
  } catch (_) {}
  dispatchInputEvents(el, insert);
  return true;
}

function insertIntoContentEditable(el, text, separatorIfNonEmpty) {
  try { el.focus(); } catch (_) {}
  var existing = (el.textContent || '');
  var insert = text;
  if (separatorIfNonEmpty && existing.length > 0 && !/\s$/.test(existing)) {
    insert = separatorIfNonEmpty + insert;
  }

  // Ensure selection is inside el before inserting.
  var sel = global.getSelection ? global.getSelection() : null;
  if (sel) {
    var inside = sel.rangeCount > 0 && el.contains(sel.anchorNode);
    if (!inside) {
      try {
        var endRange = doc.createRange();
        endRange.selectNodeContents(el);
        endRange.collapse(false);
        sel.removeAllRanges();
        sel.addRange(endRange);
      } catch (_) {}
    }
  }

  var beforeText = el.textContent || '';
  var execOk = false;
  try {
    if (typeof doc.execCommand === 'function') {
      execOk = doc.execCommand('insertText', false, insert);
    }
  } catch (_) {
    execOk = false;
  }

  if (execOk && (el.textContent || '') !== beforeText) {
    return true;
  }

  // Fallback for rich editors that ignore execCommand: dispatch beforeinput + Range insertion + input.
  try {
    if (typeof global.InputEvent === 'function') {
      var bi = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: 'insertText',
        data: insert
      });
      if (!el.dispatchEvent(bi)) {
        // Editor handled beforeinput directly (e.g. Lexical / Slate / ProseMirror).
        return true;
      }
    }
  } catch (_) {}

  try {
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      var range = sel.getRangeAt(0);
      range.deleteContents();
      var node = doc.createTextNode(insert);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      el.appendChild(doc.createTextNode(insert));
    }
    dispatchInputEvents(el, insert);
    return true;
  } catch (_) {
    return false;
  }
}

function insertTextIntoEditable(el, text, separatorIfNonEmpty) {
  if (!el || !text) return false;
  var tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    return insertIntoTextControl(el, text, separatorIfNonEmpty);
  }
  return insertIntoContentEditable(el, text, separatorIfNonEmpty);
}

/**
 * patches/mobile_bridge/share.js - Android Share Sheet receiver & paste banner.
 */
function parseSharedPayload(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    var trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.charAt(0) === '{') {
      try {
        return JSON.parse(trimmed);
      } catch (_) {}
    }
    return { text: trimmed, subject: '', files: [] };
  }
  if (typeof raw === 'object') {
    return raw;
  }
  return null;
}

function formatSharedPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  var parts = [];
  var subject = typeof payload.subject === 'string' ? payload.subject.trim() : '';
  var text = typeof payload.text === 'string' ? payload.text.trim() : '';

  if (subject && (!text || text.indexOf(subject) === -1)) {
    parts.push(subject);
  }
  if (text) {
    parts.push(text);
  }

  var files = Array.isArray(payload.files) ? payload.files : [];
  if (files.length > 0) {
    var fileLines = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || typeof f !== 'object') continue;
      var path = typeof f.path === 'string' ? f.path.trim() : '';
      var name = typeof f.name === 'string' ? f.name.trim() : '';
      var mime = typeof f.mime === 'string' ? f.mime.trim() : '';
      if (path) {
        var meta = name ? name + (mime ? ' (' + mime + ')' : '') : mime;
        fileLines.push(meta ? ('[Shared file: ' + meta + '] ' + path) : ('[Shared file] ' + path));
      } else if (name) {
        fileLines.push('[Shared file: ' + name + (mime ? ' (' + mime + ')' : '') + ']');
      }
    }
    if (fileLines.length > 0) {
      parts.push(fileLines.join('\n'));
    }
  }

  return parts.join('\n\n').trim();
}

function removeShareBanner() {
  if (!doc) return;
  var existing = doc.getElementById('ag-mb-share-banner');
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing);
  }
  if (typeof syncDrawerState === 'function') syncDrawerState();
}

function applyBufferedShare() {
  if (!state.pendingShare || !state.pendingShare.formatted) {
    removeShareBanner();
    return false;
  }
  var composer = findComposer();
  if (composer && insertTextIntoEditable(composer, state.pendingShare.formatted, '\n')) {
    state.pendingShare = null;
    removeShareBanner();
    if (typeof showBridgeToast === 'function') {
      showBridgeToast('Shared content pasted into chat');
    }
    return true;
  }
  // No composer yet: copy to clipboard as an immediate fallback while keeping banner ready.
  try {
    if (global.navigator && global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
      global.navigator.clipboard.writeText(state.pendingShare.formatted);
      if (typeof showBridgeToast === 'function') {
        showBridgeToast('Copied to clipboard — open a chat and tap to paste');
      }
      return false;
    }
  } catch (_) {}
  if (typeof showBridgeToast === 'function') {
    showBridgeToast('Open a chat input, then tap banner to paste');
  }
  return false;
}

function showShareBanner() {
  if (!doc || !doc.body) return;
  if (typeof ensureBridgeStyles === 'function') ensureBridgeStyles();

  var banner = doc.getElementById('ag-mb-share-banner');
  if (!banner) {
    banner = doc.createElement('div');
    banner.id = 'ag-mb-share-banner';
    banner.setAttribute('data-ag-mobile-bridge', 'true');
    banner.setAttribute('role', 'status');

    var actionBtn = doc.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'ag-mb-share-action';
    actionBtn.textContent = 'Shared content ready \u2014 tap to paste into chat';
    actionBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      applyBufferedShare();
    });

    var closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-mb-share-close';
    closeBtn.setAttribute('aria-label', 'Dismiss shared content');
    closeBtn.textContent = '\u00d7';
    closeBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      state.pendingShare = null;
      removeShareBanner();
    });

    banner.appendChild(actionBtn);
    banner.appendChild(closeBtn);
    doc.body.appendChild(banner);
  }
  if (typeof syncDrawerState === 'function') syncDrawerState();
}

function deliverSharedPayload(rawPayload) {
  var payload = parseSharedPayload(rawPayload);
  var formatted = formatSharedPayload(payload);
  if (!formatted) {
    return { ok: false, reason: 'empty_payload' };
  }
  state.shareDeliveries++;

  var composer = findComposer();
  if (composer && insertTextIntoEditable(composer, formatted, '\n')) {
    state.pendingShare = null;
    removeShareBanner();
    if (typeof showBridgeToast === 'function') {
      showBridgeToast('Shared content inserted');
    }
    return { ok: true, inserted: true, buffered: false };
  }

  state.pendingShare = {
    payload: payload,
    formatted: formatted,
    receivedAt: Date.now()
  };
  if (doc && doc.body) {
    showShareBanner();
  } else if (doc) {
    doc.addEventListener('DOMContentLoaded', function onReady() {
      doc.removeEventListener('DOMContentLoaded', onReady);
      if (state.pendingShare) showShareBanner();
    });
  }
  return { ok: true, inserted: false, buffered: true };
}

/**
 * patches/mobile_bridge/extra_keys.js - Extra-Keys dispatcher for xterm & chat.
 */
var KEY_ALIASES = {
  ESC: 'Escape',
  ESCAPE: 'Escape',
  TAB: 'Tab',
  ENTER: 'Enter',
  RETURN: 'Enter',
  UP: 'ArrowUp',
  ARROWUP: 'ArrowUp',
  DOWN: 'ArrowDown',
  ARROWDOWN: 'ArrowDown',
  LEFT: 'ArrowLeft',
  ARROWLEFT: 'ArrowLeft',
  RIGHT: 'ArrowRight',
  ARROWRIGHT: 'ArrowRight',
  BACKSPACE: 'Backspace',
  DELETE: 'Delete',
  HOME: 'Home',
  END: 'End',
  PGUP: 'PageUp',
  PAGEUP: 'PageUp',
  PGDN: 'PageDown',
  PAGEDOWN: 'PageDown'
};

var SPECIAL_KEY_META = {
  Escape: { code: 'Escape', keyCode: 27, ansi: '\x1b' },
  Tab: { code: 'Tab', keyCode: 9, ansi: '\t' },
  Enter: { code: 'Enter', keyCode: 13, ansi: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8, ansi: '\x7f' },
  Delete: { code: 'Delete', keyCode: 46, ansi: '\x1b[3~' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38, ansi: '\x1b[A' },
  ArrowDown: { code: 'ArrowDown', keyCode: 40, ansi: '\x1b[B' },
  ArrowRight: { code: 'ArrowRight', keyCode: 39, ansi: '\x1b[C' },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37, ansi: '\x1b[D' },
  Home: { code: 'Home', keyCode: 36, ansi: '\x1b[H' },
  End: { code: 'End', keyCode: 35, ansi: '\x1b[F' },
  PageUp: { code: 'PageUp', keyCode: 33, ansi: '\x1b[5~' },
  PageDown: { code: 'PageDown', keyCode: 34, ansi: '\x1b[6~' }
};

var CHAR_CODE_MAP = {
  '/': { code: 'Slash', keyCode: 191 },
  '@': { code: 'Digit2', keyCode: 50, shiftKey: true },
  '|': { code: 'Backslash', keyCode: 220, shiftKey: true },
  '~': { code: 'Backquote', keyCode: 192, shiftKey: true },
  '-': { code: 'Minus', keyCode: 189 },
  '_': { code: 'Minus', keyCode: 189, shiftKey: true },
  '[': { code: 'BracketLeft', keyCode: 219 },
  ']': { code: 'BracketRight', keyCode: 221 },
  '\\': { code: 'Backslash', keyCode: 220 }
};

function normalizeExtraKeyName(rawKey) {
  var s = String(rawKey == null ? '' : rawKey);
  if (!s) return '';
  var upper = s.trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(KEY_ALIASES, upper)) {
    return KEY_ALIASES[upper];
  }
  return s;
}

function resolveKeyMeta(key, ctrl, alt) {
  var isCtrl = !!ctrl;
  var isAlt = !!alt;
  if (Object.prototype.hasOwnProperty.call(SPECIAL_KEY_META, key)) {
    var sp = SPECIAL_KEY_META[key];
    var ansi = sp.ansi;
    var modCode = (isCtrl && isAlt) ? 7 : (isCtrl ? 5 : (isAlt ? 3 : 0));
    if (modCode > 0) {
      if (key === 'ArrowUp') ansi = '\x1b[1;' + modCode + 'A';
      else if (key === 'ArrowDown') ansi = '\x1b[1;' + modCode + 'B';
      else if (key === 'ArrowRight') ansi = '\x1b[1;' + modCode + 'C';
      else if (key === 'ArrowLeft') ansi = '\x1b[1;' + modCode + 'D';
      else if (key === 'Home') ansi = '\x1b[1;' + modCode + 'H';
      else if (key === 'End') ansi = '\x1b[1;' + modCode + 'F';
      else if (key === 'PageUp') ansi = '\x1b[5;' + modCode + '~';
      else if (key === 'PageDown') ansi = '\x1b[6;' + modCode + '~';
      else if (key === 'Delete') ansi = '\x1b[3;' + modCode + '~';
      else if (isAlt && key === 'Backspace') ansi = '\x1b\x7f';
      else if (isAlt && key === 'Tab') ansi = '\x1b\t';
      else if (isAlt && key === 'Enter') ansi = '\x1b\r';
    }
    return {
      key: key,
      code: sp.code,
      keyCode: sp.keyCode,
      shiftKey: false,
      ctrlKey: isCtrl,
      altKey: isAlt,
      ansi: ansi,
      isPrintable: false
    };
  }

  var ch = key.length === 1 ? key : key.charAt(0);
  var upperCode = ch.toUpperCase().charCodeAt(0);
  var ctrlAnsi = null;
  if (isCtrl) {
    if (upperCode >= 65 && upperCode <= 90) {
      // Ctrl+A..Z -> \x01..\x1a (Ctrl+C=\x03, Ctrl+D=\x04, Ctrl+L=\x0c, Ctrl+Z=\x1a)
      ctrlAnsi = String.fromCharCode(upperCode - 64);
    } else if (ch === '[' || ch === '3') {
      ctrlAnsi = '\x1b';
    } else if (ch === '\\' || ch === '4') {
      ctrlAnsi = '\x1c';
    } else if (ch === ']' || ch === '5') {
      ctrlAnsi = '\x1d';
    } else if (ch === '^' || ch === '6') {
      ctrlAnsi = '\x1e';
    } else if (ch === '_' || ch === '/' || ch === '7') {
      ctrlAnsi = '\x1f';
    }
  }

  var mapped = CHAR_CODE_MAP[ch];
  var code = mapped ? mapped.code : (upperCode >= 65 && upperCode <= 90 ? ('Key' + ch.toUpperCase()) : '');
  var keyCode = mapped ? mapped.keyCode : upperCode;
  var shiftKey = mapped ? !!mapped.shiftKey : (ch !== ch.toLowerCase() && ch === ch.toUpperCase());
  var finalAnsi = isCtrl ? (ctrlAnsi || ch) : ch;
  if (isAlt) {
    finalAnsi = '\x1b' + finalAnsi;
  }

  return {
    key: ch,
    code: code,
    keyCode: keyCode,
    shiftKey: shiftKey,
    ctrlKey: isCtrl,
    altKey: isAlt,
    ansi: finalAnsi,
    isPrintable: !isCtrl && !isAlt && ch.length === 1
  };
}

function buildKeyboardEvent(type, meta) {
  var init = {
    key: meta.key,
    code: meta.code || '',
    keyCode: meta.keyCode || 0,
    which: meta.keyCode || 0,
    ctrlKey: !!meta.ctrlKey,
    shiftKey: !!meta.shiftKey,
    altKey: !!meta.altKey,
    metaKey: false,
    bubbles: true,
    cancelable: true,
    composed: true
  };
  var ev = new KeyboardEvent(type, init);
  // Chromium WebView leaves legacy keyCode/which as 0 on synthetic KeyboardEvent unless defined.
  try {
    if (ev.keyCode !== meta.keyCode) {
      Object.defineProperty(ev, 'keyCode', { value: meta.keyCode });
    }
    if (ev.which !== meta.keyCode) {
      Object.defineProperty(ev, 'which', { value: meta.keyCode });
    }
  } catch (_) {}
  return ev;
}

function findActiveTerminalTextarea() {
  if (!doc) return null;
  var active = doc.activeElement;
  if (active && isTerminalElement(active)) {
    if ((active.tagName || '').toUpperCase() === 'TEXTAREA') return active;
    var nested = active.querySelector ? active.querySelector('.xterm-helper-textarea, textarea') : null;
    if (nested) return nested;
    var root = active.closest ? active.closest('.xterm') : null;
    if (root) {
      var helper = root.querySelector('.xterm-helper-textarea, textarea');
      if (helper) return helper;
    }
  }
  if (state.lastTerminal && state.lastTerminal.isConnected && isElementVisible(state.lastTerminal.closest ? (state.lastTerminal.closest('.xterm') || state.lastTerminal) : state.lastTerminal)) {
    // Only use remembered terminal if no non-terminal editable element is currently focused.
    if (!isEditableElement(active)) {
      return state.lastTerminal;
    }
  }
  return null;
}

function sendToTerminal(textarea, meta) {
  try { textarea.focus({ preventScroll: true }); } catch (_) {
    try { textarea.focus(); } catch (_) {}
  }

  var downEv = buildKeyboardEvent('keydown', meta);
  var notCancelled = textarea.dispatchEvent(downEv);

  // If xterm.js did not already consume the keydown (e.g. printable char or custom terminal),
  // feed the exact byte / ANSI sequence through the helper textarea input pipeline.
  if (notCancelled && meta.ansi) {
    if (meta.isPrintable) {
      try {
        textarea.dispatchEvent(buildKeyboardEvent('keypress', meta));
      } catch (_) {}
    }
    try {
      setNativeControlValue(textarea, meta.ansi);
      if (typeof global.InputEvent === 'function') {
        textarea.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: false,
          composed: true,
          inputType: 'insertText',
          data: meta.ansi
        }));
      } else {
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
      setNativeControlValue(textarea, '');
    } catch (_) {}
  }

  try {
    textarea.dispatchEvent(buildKeyboardEvent('keyup', meta));
  } catch (_) {}

  return { ok: true, target: 'terminal', key: meta.key, ctrl: meta.ctrlKey, alt: meta.altKey, ansi: meta.ansi };
}

function sendToChatOrDocument(meta) {
  var target = findComposer();
  if (!target) {
    target = (doc && doc.activeElement && !isOwnBridgeElement(doc.activeElement))
      ? doc.activeElement
      : (doc && (doc.body || doc.documentElement));
  }
  if (!target) {
    return { ok: false, reason: 'no_target' };
  }

  if (isEditableElement(target)) {
    try { target.focus(); } catch (_) {}
    var downEv = buildKeyboardEvent('keydown', meta);
    var notCancelled = target.dispatchEvent(downEv);
    if (notCancelled && meta.isPrintable) {
      insertTextIntoEditable(target, meta.key, '');
    }
    try { target.dispatchEvent(buildKeyboardEvent('keyup', meta)); } catch (_) {}
    if (meta.key === 'Escape' && notCancelled && doc) {
      try { doc.dispatchEvent(buildKeyboardEvent('keydown', meta)); } catch (_) {}
    }
    return { ok: true, target: 'composer', key: meta.key, ctrl: meta.ctrlKey, alt: meta.altKey };
  }

  var docDown = buildKeyboardEvent('keydown', meta);
  target.dispatchEvent(docDown);
  try { target.dispatchEvent(buildKeyboardEvent('keyup', meta)); } catch (_) {}
  return { ok: true, target: 'document', key: meta.key, ctrl: meta.ctrlKey, alt: meta.altKey };
}

function dispatchExtraKey(rawKey, ctrl, alt) {
  var key = normalizeExtraKeyName(rawKey);
  if (!key) return { ok: false, reason: 'empty_key' };
  state.extraKeyDispatches++;

  var meta = resolveKeyMeta(key, !!ctrl, !!alt);
  var terminalTextarea = findActiveTerminalTextarea();
  if (terminalTextarea) {
    return sendToTerminal(terminalTextarea, meta);
  }
  return sendToChatOrDocument(meta);
}

/**
 * patches/mobile_bridge/voice.js - native Android Voice Service & Dictation bridge.
 *
 * - Exposes window.__agDeliverVoiceText(text, isFinal) for Android SpeechRecognizer.
 * - Exposes window.__agVoiceServiceStateChanged({active, muted}) for VoiceForegroundService.
 * - Non-invasively observes window.WebSocket for /voice/ws sessions so Live Voice
 *   Call automatically starts/stops VoiceForegroundService (AudioFocus + notification).
 */
function isVoiceServiceActiveNative() {
  var android = getAndroid();
  try {
    if (android && typeof android.isVoiceServiceActive === 'function') {
      return !!android.isVoiceServiceActive();
    }
  } catch (_) {}
  return !!state.voiceServiceActive;
}

function isVoiceMutedNative() {
  var android = getAndroid();
  try {
    if (android && typeof android.isVoiceMuted === 'function') {
      return !!android.isVoiceMuted();
    }
  } catch (_) {}
  return !!state.voiceServiceMuted;
}

function isVoiceDictatingNative() {
  var android = getAndroid();
  try {
    if (android && typeof android.isVoiceDictating === 'function') {
      return !!android.isVoiceDictating();
    }
  } catch (_) {}
  return !!state.dictating;
}

function startNativeVoiceService() {
  var android = getAndroid();
  try {
    if (android && typeof android.startVoiceService === 'function') {
      var res = android.startVoiceService(getNativeToken());
      if (res === false) return { ok: false, reason: 'native_rejected' };
      state.voiceServiceActive = true;
      if (typeof syncDrawerState === 'function') syncDrawerState();
      return { ok: true };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] startVoiceService failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  return { ok: false, reason: 'bridge_unavailable' };
}

function stopNativeVoiceService() {
  var android = getAndroid();
  try {
    if (android && typeof android.stopVoiceService === 'function') {
      var res = android.stopVoiceService(getNativeToken());
      if (res === false) return { ok: false, reason: 'native_rejected' };
      state.voiceServiceActive = false;
      state.voiceServiceMuted = false;
      if (typeof syncDrawerState === 'function') syncDrawerState();
      return { ok: true };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] stopVoiceService failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  return { ok: false, reason: 'bridge_unavailable' };
}

function setNativeVoiceMuted(muted) {
  var next = !!muted;
  applyMicTracksMute(next);
  var android = getAndroid();
  try {
    if (android && typeof android.setVoiceMuted === 'function') {
      var res = android.setVoiceMuted(getNativeToken(), next);
      if (res === false) return { ok: false, reason: 'native_rejected' };
      state.voiceServiceMuted = next;
      if (typeof syncDrawerState === 'function') syncDrawerState();
      return { ok: true, muted: next };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] setVoiceMuted failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  state.voiceServiceMuted = next;
  if (typeof syncDrawerState === 'function') syncDrawerState();
  return { ok: false, reason: 'bridge_unavailable' };
}

function startNativeVoiceDictation() {
  var android = getAndroid();
  try {
    if (android && typeof android.startVoiceDictation === 'function') {
      var res = android.startVoiceDictation(getNativeToken());
      if (res === false) return { ok: false, reason: 'native_rejected' };
      state.dictating = true;
      state.voiceInterim = '';
      if (typeof syncDrawerState === 'function') syncDrawerState();
      if (typeof showBridgeToast === 'function') showBridgeToast('Listening\u2026');
      return { ok: true };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] startVoiceDictation failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
  return { ok: false, reason: 'bridge_unavailable' };
}

function stopNativeVoiceDictation() {
  var android = getAndroid();
  state.dictating = false;
  state.voiceInterim = '';
  try {
    if (android && typeof android.stopVoiceDictation === 'function') {
      android.stopVoiceDictation(getNativeToken());
      if (typeof syncDrawerState === 'function') syncDrawerState();
      return { ok: true };
    }
  } catch (e) {
    try { console.warn('[agMobileBridge] stopVoiceDictation failed:', e); } catch (_) {}
    if (typeof syncDrawerState === 'function') syncDrawerState();
    return { ok: false, reason: 'bridge_error' };
  }
  if (typeof syncDrawerState === 'function') syncDrawerState();
  return { ok: false, reason: 'bridge_unavailable' };
}

function applyMicTracksMute(muted) {
  var alive = [];
  for (var i = 0; i < state.activeMicTracks.length; i++) {
    var tr = state.activeMicTracks[i];
    if (!tr || tr.readyState === 'ended') continue;
    try { tr.enabled = !muted; } catch (_) {}
    alive.push(tr);
  }
  state.activeMicTracks = alive;
}

function deliverVoiceText(text, isFinal) {
  var str = typeof text === 'string' ? text.trim() : '';
  var finalFlag = isFinal !== false;

  if (!finalFlag) {
    state.dictating = true;
    state.voiceInterim = str;
    if (typeof syncDrawerState === 'function') syncDrawerState();
    if (str && typeof showBridgeToast === 'function') {
      showBridgeToast('\ud83c\udfa4 ' + (str.length > 64 ? str.slice(0, 61) + '\u2026' : str));
    }
    return { ok: true, interim: true, text: str };
  }

  state.dictating = false;
  state.voiceInterim = '';
  if (typeof syncDrawerState === 'function') syncDrawerState();

  if (!str) {
    return { ok: false, reason: 'empty_transcript' };
  }

  state.voiceDeliveries++;
  var composer = findComposer();
  if (composer && insertTextIntoEditable(composer, str, ' ')) {
    if (typeof showBridgeToast === 'function') {
      showBridgeToast('Voice text inserted');
    }
    return { ok: true, inserted: true, text: str };
  }

  // No composer mounted yet: reuse Share Sheet buffer banner so text is never lost.
  return deliverSharedPayload({ text: str });
}

function onVoiceDictationStateChanged(payload) {
  var info = payload;
  if (typeof payload === 'string') {
    try { info = JSON.parse(payload); } catch (_) { info = null; }
  }
  if (!info || typeof info !== 'object') return;
  state.dictating = !!info.listening;
  if (!state.dictating) {
    state.voiceInterim = '';
  }
  if (typeof syncDrawerState === 'function') syncDrawerState();
  if (info.error && typeof showBridgeToast === 'function') {
    showBridgeToast('Voice dictation: ' + String(info.error));
  }
}

function onVoiceServiceStateChanged(payload) {
  var info = payload;
  if (typeof payload === 'string') {
    try { info = JSON.parse(payload); } catch (_) { info = null; }
  }
  if (!info || typeof info !== 'object') return;

  var active = !!info.active;
  var muted = !!info.muted;
  var wasActive = state.voiceServiceActive;
  state.voiceServiceActive = active;
  state.voiceServiceMuted = active ? muted : false;

  applyMicTracksMute(state.voiceServiceMuted);

  // If the user tapped "Stop Voice" in the Android notification shade, close active /voice/ws sockets.
  if (!active && wasActive && state.activeVoiceSockets.length > 0) {
    var sockets = state.activeVoiceSockets.slice();
    state.activeVoiceSockets = [];
    for (var i = 0; i < sockets.length; i++) {
      try {
        if (sockets[i] && sockets[i].readyState <= 1) {
          sockets[i].close(1000, 'stopped_from_notification');
        }
      } catch (_) {}
    }
  }

  if (typeof syncDrawerState === 'function') syncDrawerState();
  try {
    if (typeof global.CustomEvent === 'function') {
      global.dispatchEvent(new CustomEvent('ag-voice-service-state', {
        detail: { active: state.voiceServiceActive, muted: state.voiceServiceMuted }
      }));
    }
  } catch (_) {}
}

function isVoiceWebSocketUrl(url) {
  if (!url) return false;
  return /\/voice\/ws(?:[?#]|$)/i.test(String(url));
}

function trackVoiceSocket(ws) {
  if (!ws) return;
  var cleaned = false;
  function onOpen() {
    if (cleaned) return;
    if (state.activeVoiceSockets.indexOf(ws) === -1) {
      state.activeVoiceSockets.push(ws);
    }
    if (state.activeVoiceSockets.length === 1) {
      startNativeVoiceService();
    }
  }
  function onDone() {
    if (cleaned) return;
    cleaned = true;
    var idx = state.activeVoiceSockets.indexOf(ws);
    if (idx >= 0) state.activeVoiceSockets.splice(idx, 1);
    if (state.activeVoiceSockets.length === 0 && state.voiceServiceActive) {
      stopNativeVoiceService();
    }
  }
  try {
    ws.addEventListener('open', onOpen);
    ws.addEventListener('close', onDone);
    ws.addEventListener('error', onDone);
  } catch (_) {}
}

function installVoiceWebSocketHook() {
  var NativeWS = global.WebSocket;
  if (typeof NativeWS !== 'function' || NativeWS.__agVoiceWrapped) return;

  function WrappedWebSocket(url, protocols) {
    var ws;
    if (typeof Reflect === 'object' && typeof Reflect.construct === 'function') {
      ws = arguments.length > 1
        ? Reflect.construct(NativeWS, [url, protocols], new.target || WrappedWebSocket)
        : Reflect.construct(NativeWS, [url], new.target || WrappedWebSocket);
    } else {
      ws = arguments.length > 1 ? new NativeWS(url, protocols) : new NativeWS(url);
    }
    if (isVoiceWebSocketUrl(url)) {
      trackVoiceSocket(ws);
    }
    return ws;
  }

  WrappedWebSocket.prototype = NativeWS.prototype;
  WrappedWebSocket.CONNECTING = NativeWS.CONNECTING;
  WrappedWebSocket.OPEN = NativeWS.OPEN;
  WrappedWebSocket.CLOSING = NativeWS.CLOSING;
  WrappedWebSocket.CLOSED = NativeWS.CLOSED;
  WrappedWebSocket.__agVoiceWrapped = true;

  try {
    global.WebSocket = WrappedWebSocket;
  } catch (_) {}
}

function installMicTrackObserver() {
  try {
    var md = global.navigator && global.navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function' || md.getUserMedia.__agVoiceWrapped) return;
    var origGum = md.getUserMedia.bind(md);
    var wrappedGum = function (constraints) {
      var promise = origGum(constraints);
      if (promise && typeof promise.then === 'function' && constraints && constraints.audio) {
        promise.then(function (stream) {
          if (!stream || typeof stream.getAudioTracks !== 'function') return;
          var tracks = stream.getAudioTracks();
          for (var i = 0; i < tracks.length; i++) {
            var tr = tracks[i];
            if (!tr) continue;
            if (state.voiceServiceMuted) {
              try { tr.enabled = false; } catch (_) {}
            }
            if (state.activeMicTracks.indexOf(tr) === -1) {
              state.activeMicTracks.push(tr);
            }
            try {
              tr.addEventListener('ended', function (ev) {
                var idx = state.activeMicTracks.indexOf(ev.target);
                if (idx >= 0) state.activeMicTracks.splice(idx, 1);
              });
            } catch (_) {}
          }
        }, function () {});
      }
      return promise;
    };
    wrappedGum.__agVoiceWrapped = true;
    md.getUserMedia = wrappedGum;
  } catch (_) {}
}

/**
 * patches/mobile_bridge/clipboard_image.js - Android clipboard & IME image paste.
 *
 * Handles screenshots/images pasted via:
 *   1. IME commitContent / OnReceiveContentListener -> window.__agDeliverPastedImage(base64, mime, filename)
 *   2. Android ClipboardManager fallback on empty WebView `paste` events
 *   3. One-tap "Paste Image" button in Quick Controls
 *
 * Targets v2.34.0's verified attachment paths cleanly without double-attaching:
 *   - Primary: ClipboardEvent('paste') on active Lexical composer (PASTE_COMMAND checks clipboardData.items[kind==='file'])
 *   - Fallback 1: DragEvent('drop') on composer / [data-media-drop-scope] (window drop listener)
 *   - Fallback 2: <input type="file"> FileList setter + change event
 */
var MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif'
};

function sanitizeImageMime(rawMime) {
  var m = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : '';
  if (!m || m.indexOf('image/') !== 0 || m === 'image/*') return 'image/png';
  var semi = m.indexOf(';');
  if (semi > 0) m = m.slice(0, semi).trim();
  return m || 'image/png';
}

function sanitizeImageFilename(rawName, mime) {
  var ext = MIME_TO_EXT[mime] || 'png';
  var name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return 'pasted-' + Date.now() + '.' + ext;
  name = name.replace(/[/\\:*?"<>|]+/g, '_');
  if (name.indexOf('.') === -1) name += '.' + ext;
  return name;
}

function base64ToUint8Array(rawBase64) {
  var b64 = String(rawBase64 || '').trim();
  if (!b64) return null;
  var comma = b64.indexOf(',');
  if (b64.indexOf('data:') === 0 && comma !== -1) {
    b64 = b64.slice(comma + 1);
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64) return null;
  try {
    var bin = global.atob(b64);
    var len = bin.length;
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch (_) {
    return null;
  }
}

function buildDataTransferWithFile(file) {
  if (typeof global.DataTransfer === 'function') {
    try {
      var dt = new global.DataTransfer();
      dt.items.add(file);
      return dt;
    } catch (_) {}
  }
  // Minimal DataTransfer fallback for environments lacking full DataTransfer constructor.
  var fakeItem = {
    kind: 'file',
    type: file.type,
    getAsFile: function () { return file; }
  };
  return {
    types: ['Files'],
    files: [file],
    items: [fakeItem],
    dropEffect: 'copy',
    getData: function () { return ''; },
    setData: function () {}
  };
}

function createSyntheticClipboardPasteEvent(dt) {
  var ev;
  if (typeof global.ClipboardEvent === 'function') {
    try {
      ev = new global.ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt
      });
    } catch (_) {
      ev = new global.ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true
      });
    }
  } else {
    ev = new global.Event('paste', { bubbles: true, cancelable: true, composed: true });
  }
  // Some Android WebView / Chromium builds ignore constructor clipboardData; force-attach dt.
  try {
    var hasFiles = ev.clipboardData && ev.clipboardData.files && ev.clipboardData.files.length > 0;
    var hasItems = ev.clipboardData && ev.clipboardData.items && ev.clipboardData.items.length > 0;
    if (!hasFiles && !hasItems) {
      Object.defineProperty(ev, 'clipboardData', {
        value: dt,
        configurable: true
      });
    }
  } catch (_) {}
  ev.__agSyntheticPaste = true;
  return ev;
}

function createSyntheticDropEvent(dt) {
  var ev;
  var Ctor = typeof global.DragEvent === 'function' ? global.DragEvent : global.Event;
  try {
    ev = new Ctor('drop', {
      bubbles: true,
      cancelable: true,
      composed: true,
      dataTransfer: dt
    });
  } catch (_) {
    ev = new global.Event('drop', { bubbles: true, cancelable: true, composed: true });
  }
  try {
    var hasFiles = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length > 0;
    if (!hasFiles) {
      Object.defineProperty(ev, 'dataTransfer', {
        value: dt,
        configurable: true
      });
    }
  } catch (_) {}
  ev.__agSyntheticDrop = true;
  return ev;
}

function findMediaFileInput() {
  if (!doc) return null;
  var inputs = [];
  try {
    inputs = doc.querySelectorAll('input[type="file"]');
  } catch (_) {
    return null;
  }
  var fallback = null;
  for (var i = 0; i < inputs.length; i++) {
    var inp = inputs[i];
    if (!inp || inp.disabled || isOwnBridgeElement(inp)) continue;
    var accept = (inp.getAttribute('accept') || '').toLowerCase();
    if (!accept || accept.indexOf('image') !== -1 || accept.indexOf('*/*') !== -1) {
      return inp;
    }
    if (!fallback) fallback = inp;
  }
  return fallback;
}

function deliverPastedImage(rawBase64, rawMime, rawFilename) {
  // Also accept object payload {base64, mime, name} if called that way.
  if (rawBase64 && typeof rawBase64 === 'object') {
    var obj = rawBase64;
    rawBase64 = obj.base64;
    rawMime = obj.mime || obj.mimeType;
    rawFilename = obj.name || obj.filename;
  }

  var mime = sanitizeImageMime(rawMime);
  var filename = sanitizeImageFilename(rawFilename, mime);
  var bytes = base64ToUint8Array(rawBase64);
  if (!bytes || bytes.length === 0) {
    return { ok: false, reason: 'invalid_base64' };
  }

  var FileCtor = global.File;
  var file;
  if (typeof FileCtor === 'function') {
    file = new FileCtor([bytes], filename, { type: mime, lastModified: Date.now() });
  } else {
    file = { name: filename, type: mime, size: bytes.length, bytes: bytes };
  }

  var dt = buildDataTransferWithFile(file);
  var composer = findComposer();

  // 1. Primary: synthetic ClipboardEvent('paste') on focused composer (Lexical PASTE_COMMAND).
  if (composer) {
    try { composer.focus(); } catch (_) {}
    var pasteEv = createSyntheticClipboardPasteEvent(dt);
    composer.dispatchEvent(pasteEv);
    if (pasteEv.defaultPrevented) {
      state.imagePastes++;
      if (typeof showBridgeToast === 'function') {
        showBridgeToast('Image pasted: ' + filename);
      }
      return { ok: true, method: 'paste', name: filename, mime: mime, size: bytes.length };
    }
  }

  // 2. Fallback 1: synthetic DragEvent('drop') targeting composer or [data-media-drop-scope].
  var dropTarget = composer;
  if (!dropTarget && doc) {
    try {
      dropTarget = doc.querySelector('[data-media-drop-scope]') || doc.body;
    } catch (_) {
      dropTarget = doc.body;
    }
  }
  if (dropTarget) {
    var dropEv = createSyntheticDropEvent(dt);
    dropTarget.dispatchEvent(dropEv);
    if (!dropEv.defaultPrevented && dropTarget !== global && typeof global.dispatchEvent === 'function') {
      // If mock/detached target didn't bubble to window, dispatch directly on window only when not prevented.
      try {
        if (!dropTarget.isConnected) {
          global.dispatchEvent(dropEv);
        }
      } catch (_) {}
    }
    if (dropEv.defaultPrevented) {
      state.imagePastes++;
      if (typeof showBridgeToast === 'function') {
        showBridgeToast('Image attached: ' + filename);
      }
      return { ok: true, method: 'drop', name: filename, mime: mime, size: bytes.length };
    }
  }

  // 3. Fallback 2: hidden <input type="file"> upload input.
  var fileInput = findMediaFileInput();
  if (fileInput) {
    try {
      try {
        fileInput.files = dt.files;
      } catch (_) {
        Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true });
      }
      fileInput.dispatchEvent(new global.Event('change', { bubbles: true }));
      state.imagePastes++;
      if (typeof showBridgeToast === 'function') {
        showBridgeToast('Image attached: ' + filename);
      }
      return { ok: true, method: 'file_input', name: filename, mime: mime, size: bytes.length };
    } catch (_) {}
  }

  if (typeof showBridgeToast === 'function') {
    showBridgeToast('Open a chat to paste image');
  }
  return { ok: false, reason: 'no_target', name: filename, mime: mime };
}

function readNativeClipboardImage() {
  var android = getAndroid();
  if (!android || typeof android.readClipboardImage !== 'function') {
    return { ok: false, reason: 'bridge_unavailable' };
  }
  try {
    var raw = android.readClipboardImage(getNativeToken());
    if (!raw) return { ok: false, reason: 'empty' };
    var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || !parsed.ok || !parsed.base64) {
      return { ok: false, reason: (parsed && parsed.error) || 'no_image' };
    }
    return parsed;
  } catch (e) {
    try { console.warn('[agMobileBridge] readClipboardImage failed:', e); } catch (_) {}
    return { ok: false, reason: 'bridge_error' };
  }
}

function hasNativeClipboardImage() {
  var android = getAndroid();
  try {
    if (android && typeof android.hasClipboardImage === 'function') {
      return !!android.hasClipboardImage();
    }
  } catch (_) {}
  return false;
}

function pasteImageFromNativeClipboard() {
  var img = readNativeClipboardImage();
  if (!img.ok) {
    if (typeof showBridgeToast === 'function') {
      showBridgeToast(img.reason === 'bridge_unavailable'
        ? 'Clipboard image bridge unavailable'
        : 'No image in clipboard');
    }
    return img;
  }
  return deliverPastedImage(img.base64, img.mime, img.name);
}

function clipboardEventHasImage(ev) {
  var cd = ev && ev.clipboardData;
  if (!cd) return false;
  var files = cd.files;
  if (files && files.length > 0) {
    for (var i = 0; i < files.length; i++) {
      if (files[i] && typeof files[i].type === 'string' && files[i].type.indexOf('image/') === 0) {
        return true;
      }
    }
  }
  var items = cd.items;
  if (items && items.length > 0) {
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      if (it && it.kind === 'file' && typeof it.type === 'string' && it.type.indexOf('image/') === 0) {
        return true;
      }
    }
  }
  return false;
}

function clipboardEventHasText(ev) {
  var cd = ev && ev.clipboardData;
  if (!cd || typeof cd.getData !== 'function') return false;
  try {
    if (cd.getData('text/plain')) return true;
    if (cd.getData('text/html')) return true;
  } catch (_) {}
  return false;
}

function installClipboardImageInterceptor() {
  if (!doc || state.pasteInterceptorInstalled) return;
  state.pasteInterceptorInstalled = true;

  doc.addEventListener('paste', function (ev) {
    if (!ev || ev.__agSyntheticPaste) return;
    if (ev.target && isOwnBridgeElement(ev.target)) return;
    if (ev.target && isTerminalElement(ev.target)) return;
    // WebView already supplied an image — let normal handling run untouched.
    if (clipboardEventHasImage(ev)) return;

    var hasText = clipboardEventHasText(ev);
    var nativeHasImg = hasNativeClipboardImage();
    // If WebView delivered text and native clipboard does not hold an image, let normal text paste run.
    if (hasText && !nativeHasImg) return;

    var android = getAndroid();
    if (!android || typeof android.readClipboardImage !== 'function') return;

    var img = readNativeClipboardImage();
    if (!img.ok) return;

    ev.preventDefault();
    ev.stopImmediatePropagation();
    deliverPastedImage(img.base64, img.mime, img.name);
  }, true);
}

/**
 * patches/mobile_bridge/scroll_top.js - floating Scroll-to-Top button for long conversations.
 *
 * Ports Desktop v2.40.0's floating scroll-to-top control in a thumb-friendly mobile form:
 * - Tracks the active vertical scroll container via capture-phase scroll events.
 * - Ignores short containers, code blocks, textareas, and narrow sidebars.
 * - Shows a compact theme-matched circular button when scrolled down >= 320px.
 * - Tapping smoothly returns to top: 0 (respecting prefers-reduced-motion).
 */
var scrollTopButton = null;
var scrollTopTarget = null;
var scrollTopLastY = 0;
var scrollTopHideTimer = 0;
var scrollTopInstalled = false;

function ensureScrollTopStyles() {
  if (!doc || doc.getElementById('ag-mb-scroll-top-styles')) return;
  var style = doc.createElement('style');
  style.id = 'ag-mb-scroll-top-styles';
  style.textContent = [
    '#ag-mb-scroll-top {',
    '  position: fixed;',
    '  right: max(14px, env(safe-area-inset-right));',
    '  bottom: max(92px, calc(env(safe-area-inset-bottom) + 78px));',
    '  z-index: 2147482990;',
    '  width: 40px; height: 40px;',
    '  border-radius: 999px;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.32));',
    '  background: var(--background, rgba(15,23,42,0.92));',
    '  color: var(--foreground, #f8fafc);',
    '  box-shadow: 0 6px 20px rgba(0,0,0,0.28);',
    '  display: flex; align-items: center; justify-content: center;',
    '  padding: 0; cursor: pointer;',
    '  opacity: 0; pointer-events: none;',
    '  transform: translateY(8px) scale(0.94);',
    '  transition: opacity 0.16s ease, transform 0.16s ease;',
    '  -webkit-tap-highlight-color: transparent;',
    '}',
    '#ag-mb-scroll-top.ag-mb-visible {',
    '  opacity: 0.94; pointer-events: auto;',
    '  transform: translateY(0) scale(1);',
    '}',
    '#ag-mb-scroll-top:active { transform: translateY(1px) scale(0.95); }',
    '@media (prefers-reduced-motion: reduce) {',
    '  #ag-mb-scroll-top { transition: none; }',
    '}'
  ].join('\n');
  (doc.head || doc.documentElement).appendChild(style);
}

function getOrCreateScrollTopButton() {
  if (!doc || !doc.body) return null;
  if (scrollTopButton && scrollTopButton.isConnected) return scrollTopButton;
  ensureScrollTopStyles();
  var btn = doc.createElement('button');
  btn.id = 'ag-mb-scroll-top';
  btn.type = 'button';
  btn.setAttribute('data-ag-mobile-bridge', 'true');
  btn.setAttribute('aria-label', 'Scroll to top');
  btn.setAttribute('title', 'Scroll to top');
  btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
  btn.addEventListener('click', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    scrollActiveConversationToTop();
  });
  doc.body.appendChild(btn);
  scrollTopButton = btn;
  return btn;
}

function isEligibleScrollContainer(el) {
  if (!el || el === doc) return false;
  if (isOwnBridgeElement(el)) return false;
  if (el === doc.documentElement || el === doc.body) {
    var rootScrollH = Math.max(
      (doc.documentElement && doc.documentElement.scrollHeight) || 0,
      (doc.body && doc.body.scrollHeight) || 0
    );
    var viewH = global.innerHeight || 0;
    return rootScrollH > viewH + 240;
  }
  var tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'PRE' || tag === 'CODE' || tag === 'SELECT') return false;
  var clientH = el.clientHeight || 0;
  var scrollH = el.scrollHeight || 0;
  var clientW = el.clientWidth || 0;
  var viewW = global.innerWidth || 0;
  if (scrollH < clientH + 240 || clientH < 200) return false;
  // Ignore narrow sidebars/drawers on wider layouts.
  if (viewW > 480 && clientW > 0 && clientW < Math.min(280, viewW * 0.45)) return false;
  return true;
}

function getContainerScrollTop(el) {
  if (!el) return 0;
  if (el === doc || el === doc.documentElement || el === doc.body) {
    return global.scrollY || global.pageYOffset || (doc.documentElement && doc.documentElement.scrollTop) || 0;
  }
  return el.scrollTop || 0;
}

function setScrollTopVisible(visible) {
  var btn = scrollTopButton || (visible ? getOrCreateScrollTopButton() : null);
  if (!btn) return;
  if (visible) {
    btn.classList.add('ag-mb-visible');
  } else {
    btn.classList.remove('ag-mb-visible');
  }
}

function prefersReducedMotion() {
  try {
    return !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (_) {
    return false;
  }
}

function scrollActiveConversationToTop() {
  var target = scrollTopTarget;
  if (!target || !isEligibleScrollContainer(target)) {
    target = doc && (doc.scrollingElement || doc.documentElement || doc.body);
  }
  if (!target) return;
  var behavior = prefersReducedMotion() ? 'auto' : 'smooth';
  try {
    if (typeof target.scrollTo === 'function') {
      target.scrollTo({ top: 0, behavior: behavior });
    } else if (target === doc.documentElement || target === doc.body) {
      global.scrollTo(0, 0);
    } else {
      target.scrollTop = 0;
    }
  } catch (_) {
    try { target.scrollTop = 0; } catch (__) {}
  }
  scrollTopLastY = 0;
  setScrollTopVisible(false);
}

function onScrollCapture(ev) {
  var target = ev && ev.target;
  if (target === doc) {
    target = doc.scrollingElement || doc.documentElement || doc.body;
  }
  if (!isEligibleScrollContainer(target)) return;

  var y = getContainerScrollTop(target);
  if (scrollTopTarget !== target) {
    scrollTopTarget = target;
    scrollTopLastY = y;
  }

  var maxScroll = Math.max(0, (target.scrollHeight || 0) - (target.clientHeight || global.innerHeight || 0));
  var delta = y - scrollTopLastY;
  scrollTopLastY = y;

  if (y < 260 || maxScroll < 240) {
    setScrollTopVisible(false);
    return;
  }

  // Reveal when user scrolls up away from the bottom, or is well above the bottom.
  if (delta < -6 || (y >= 420 && y < maxScroll - 160)) {
    setScrollTopVisible(true);
    if (scrollTopHideTimer) clearTimeout(scrollTopHideTimer);
    scrollTopHideTimer = setTimeout(function () {
      scrollTopHideTimer = 0;
      if (getContainerScrollTop(scrollTopTarget) < 260) {
        setScrollTopVisible(false);
      }
    }, 4500);
  } else if (delta > 16 && y > maxScroll - 80) {
    setScrollTopVisible(false);
  }
}

function installScrollToTop() {
  if (!doc || scrollTopInstalled) return;
  scrollTopInstalled = true;
  doc.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
}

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

/**
 * patches/mobile_bridge/image_zoom.js - touch pinch-zoom & double-tap zoom for lightbox images.
 *
 * Ports Desktop v2.42.0's image lightbox zoom + touch-zoom fix for Android WebView:
 * - Only activates on images inside modal/dialog/lightbox overlays.
 * - Supports 2-finger pinch zoom (1x–4x), 1-finger pan while zoomed, and double-tap toggle (1x <-> 2.2x).
 * - Calls preventDefault() only during active pinch/zoomed pan so full-window WebView zoom
 *   and accidental long-press context menus are avoided.
 */
var imageZoomInstalled = false;
var imageZoomState = {
  img: null,
  scale: 1,
  tx: 0,
  ty: 0,
  pinchStartDist: 0,
  pinchStartScale: 1,
  panStartX: 0,
  panStartY: 0,
  panStartTx: 0,
  panStartTy: 0,
  lastTapTime: 0,
  lastTapImg: null,
  mode: 'none'
};

var MIN_IMAGE_ZOOM = 1;
var MAX_IMAGE_ZOOM = 4;
var DOUBLE_TAP_ZOOM = 2.2;
var DOUBLE_TAP_MS = 300;

function isLightboxImage(el) {
  if (!el || (el.tagName || '').toUpperCase() !== 'IMG') return false;
  if (isOwnBridgeElement(el)) return false;
  if (typeof el.closest !== 'function') return false;
  try {
    return !!el.closest('[role="dialog"], [aria-modal="true"], [data-lightbox], .lightbox, .image-lightbox');
  } catch (_) {
    return false;
  }
}

function clampImageZoom(val) {
  return Math.max(MIN_IMAGE_ZOOM, Math.min(MAX_IMAGE_ZOOM, val));
}

function touchDistance(t1, t2) {
  var dx = (t2.clientX || 0) - (t1.clientX || 0);
  var dy = (t2.clientY || 0) - (t1.clientY || 0);
  return Math.sqrt(dx * dx + dy * dy);
}

function applyImageZoomTransform(img, scale, tx, ty) {
  if (!img || !img.style) return;
  if (scale <= 1.01) {
    img.style.transform = '';
    img.style.touchAction = '';
    imageZoomState.scale = 1;
    imageZoomState.tx = 0;
    imageZoomState.ty = 0;
    return;
  }
  img.style.touchAction = 'none';
  img.style.transformOrigin = 'center center';
  img.style.willChange = 'transform';
  img.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) scale(' + scale.toFixed(3) + ')';
}

function resetImageZoom() {
  if (imageZoomState.img) {
    applyImageZoomTransform(imageZoomState.img, 1, 0, 0);
  }
  imageZoomState.img = null;
  imageZoomState.scale = 1;
  imageZoomState.tx = 0;
  imageZoomState.ty = 0;
  imageZoomState.mode = 'none';
}

function onImageTouchStart(ev) {
  var target = ev && ev.target;
  if (!isLightboxImage(target)) return;
  var touches = ev.touches || [];
  if (imageZoomState.img && imageZoomState.img !== target) {
    resetImageZoom();
  }
  imageZoomState.img = target;

  if (touches.length === 2) {
    imageZoomState.mode = 'pinch';
    imageZoomState.pinchStartDist = Math.max(1, touchDistance(touches[0], touches[1]));
    imageZoomState.pinchStartScale = imageZoomState.scale || 1;
    if (ev.cancelable) ev.preventDefault();
    return;
  }

  if (touches.length === 1) {
    var now = Date.now();
    if (imageZoomState.lastTapImg === target && (now - imageZoomState.lastTapTime) < DOUBLE_TAP_MS) {
      imageZoomState.lastTapTime = 0;
      if (imageZoomState.scale > 1.05) {
        applyImageZoomTransform(target, 1, 0, 0);
      } else {
        imageZoomState.scale = DOUBLE_TAP_ZOOM;
        imageZoomState.tx = 0;
        imageZoomState.ty = 0;
        applyImageZoomTransform(target, DOUBLE_TAP_ZOOM, 0, 0);
      }
      if (ev.cancelable) ev.preventDefault();
      imageZoomState.mode = 'none';
      return;
    }
    imageZoomState.lastTapTime = now;
    imageZoomState.lastTapImg = target;

    if (imageZoomState.scale > 1.05) {
      imageZoomState.mode = 'pan';
      imageZoomState.panStartX = touches[0].clientX || 0;
      imageZoomState.panStartY = touches[0].clientY || 0;
      imageZoomState.panStartTx = imageZoomState.tx || 0;
      imageZoomState.panStartTy = imageZoomState.ty || 0;
    } else {
      imageZoomState.mode = 'none';
    }
  }
}

function onImageTouchMove(ev) {
  if (!imageZoomState.img || imageZoomState.mode === 'none') return;
  var touches = ev.touches || [];
  if (imageZoomState.mode === 'pinch' && touches.length === 2) {
    var dist = Math.max(1, touchDistance(touches[0], touches[1]));
    var nextScale = clampImageZoom(imageZoomState.pinchStartScale * (dist / imageZoomState.pinchStartDist));
    imageZoomState.scale = nextScale;
    applyImageZoomTransform(imageZoomState.img, nextScale, imageZoomState.tx, imageZoomState.ty);
    if (ev.cancelable) ev.preventDefault();
    return;
  }
  if (imageZoomState.mode === 'pan' && touches.length === 1 && imageZoomState.scale > 1.05) {
    var dx = (touches[0].clientX || 0) - imageZoomState.panStartX;
    var dy = (touches[0].clientY || 0) - imageZoomState.panStartY;
    imageZoomState.tx = imageZoomState.panStartTx + dx;
    imageZoomState.ty = imageZoomState.panStartTy + dy;
    applyImageZoomTransform(imageZoomState.img, imageZoomState.scale, imageZoomState.tx, imageZoomState.ty);
    if (ev.cancelable) ev.preventDefault();
  }
}

function onImageTouchEnd(ev) {
  var touches = ev && ev.touches ? ev.touches : [];
  if (touches.length === 0) {
    imageZoomState.mode = 'none';
    if (imageZoomState.img && imageZoomState.scale <= 1.05) {
      applyImageZoomTransform(imageZoomState.img, 1, 0, 0);
    }
  } else if (touches.length === 1 && imageZoomState.mode === 'pinch' && imageZoomState.scale > 1.05) {
    imageZoomState.mode = 'pan';
    imageZoomState.panStartX = touches[0].clientX || 0;
    imageZoomState.panStartY = touches[0].clientY || 0;
    imageZoomState.panStartTx = imageZoomState.tx || 0;
    imageZoomState.panStartTy = imageZoomState.ty || 0;
  }
}

function installImageLightboxZoom() {
  if (!doc || imageZoomInstalled) return;
  imageZoomInstalled = true;
  doc.addEventListener('touchstart', onImageTouchStart, { capture: true, passive: false });
  doc.addEventListener('touchmove', onImageTouchMove, { capture: true, passive: false });
  doc.addEventListener('touchend', onImageTouchEnd, { capture: true, passive: true });
  doc.addEventListener('touchcancel', onImageTouchEnd, { capture: true, passive: true });
}

/**
 * patches/mobile_bridge/controls.js - native Settings "Android Tools" section.
 *
 * Keeps the chat and Swarm screens 100% clean (zero floating pill overlay!).
 * Automatically injects a native-styled "Android Tools" card into Settings
 * (Appearance / Application) via MutationObserver, providing resilient access
 * to Desktop Mode, Extra-Keys Bar, Localhost Preview, PC Remote Control,
 * Voice Dictation / Voice Service, and Clipboard Image Paste independent of
 * upstream main.js internals.
 */
var settingsObserver = null;
var settingsScanTimer = 0;

function ensureBridgeStyles() {
  if (!doc || doc.getElementById('ag-mb-styles')) return;
  var style = doc.createElement('style');
  style.id = 'ag-mb-styles';
  style.textContent = [
    '#ag-mb-settings-section {',
    '  font-family: inherit;',
    '  color: var(--foreground, inherit);',
    '}',
    '.ag-mb-sec-heading {',
    '  font-size: inherit; font-weight: 500; margin: 0; color: var(--foreground, inherit);',
    '}',
    '.ag-mb-card {',
    '  border-radius: 12px; overflow: hidden;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.22));',
    '  background: transparent;',
    '}',
    '.ag-mb-row {',
    '  display: flex; align-items: center; justify-content: space-between; gap: 12px;',
    '  padding: 10px 14px; border-top: 1px solid var(--border, rgba(148,163,184,0.16));',
    '  background: transparent;',
    '}',
    '.ag-mb-row:first-child { border-top: 0; }',
    '.ag-mb-row-col {',
    '  display: flex; flex-direction: column; gap: 6px;',
    '  padding: 10px 14px; border-top: 1px solid var(--border, rgba(148,163,184,0.16));',
    '  background: transparent;',
    '}',
    '.ag-mb-row-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
    '.ag-mb-row-title { font-weight: 400; font-size: inherit; color: var(--foreground, inherit); }',
    '.ag-mb-row-sub { font-size: 12px; color: var(--muted-foreground, rgba(148,163,184,0.75)); }',
    '.ag-mb-toggle {',
    '  position: relative; width: 40px; height: 22px; flex: 0 0 auto;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.25));',
    '  border-radius: 999px; background: var(--muted, rgba(148,163,184,0.25)); cursor: pointer;',
    '  padding: 0; transition: background 0.16s ease, border-color 0.16s ease;',
    '}',
    '.ag-mb-toggle[aria-checked="true"] {',
    '  background: var(--primary, #2F71E3); border-color: var(--primary, #2F71E3);',
    '}',
    '.ag-mb-toggle::after {',
    '  content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;',
    '  border-radius: 50%; background: var(--primary-foreground, #ffffff); transition: transform 0.16s ease;',
    '}',
    '.ag-mb-toggle[aria-checked="true"]::after { transform: translateX(18px); }',
    '.ag-mb-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }',
    '.ag-mb-chip {',
    '  height: 30px; padding: 0 10px; border-radius: 8px; cursor: pointer;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.25)); background: transparent;',
    '  color: var(--foreground, inherit); font: 500 12px/1 var(--font-mono, ui-monospace, monospace);',
    '}',
    '.ag-mb-custom { display: flex; gap: 6px; margin-top: 4px; }',
    '.ag-mb-input {',
    '  flex: 1; min-width: 0; height: 34px; padding: 0 10px; border-radius: 8px;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.25)); background: transparent;',
    '  color: var(--foreground, inherit); font: 12px/1 var(--font-mono, ui-monospace, monospace);',
    '}',
    '.ag-mb-btn {',
    '  height: 34px; padding: 0 12px; border-radius: 8px; border: 0; cursor: pointer;',
    '  background: var(--primary, #2F71E3); color: var(--primary-foreground, #ffffff);',
    '  font-weight: 500; font-size: 12px; font-family: inherit;',
    '}',
    '.ag-mb-btn-secondary {',
    '  height: 34px; padding: 0 12px; border-radius: 8px; cursor: pointer;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.25)); background: transparent;',
    '  color: var(--foreground, inherit); font-weight: 500; font-size: 12px; font-family: inherit;',
    '}',
    '.ag-mb-btn[data-active="true"] { background: #ef4444; color: #ffffff; }',
    '.ag-mb-voice-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }',
    '.ag-mb-voice-status { font-size: 12px; color: var(--muted-foreground, rgba(148,163,184,0.75)); }',
    '#ag-mb-voice-interim { font-size: 12px; color: var(--muted-foreground, inherit); font-style: italic; display: none; }',
    '#ag-mb-voice-interim.ag-mb-visible { display: block; }',
    '#ag-mb-drawer-share { width: 100%; display: none; }',
    '#ag-mb-drawer-share.ag-mb-visible { display: block; }',
    '#ag-mb-drawer {',
    '  position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%);',
    '  z-index: 2147483001; width: min(320px, calc(100vw - 24px));',
    '  max-height: calc(100vh - 64px); overflow-y: auto; overscroll-behavior: contain;',
    '  border-radius: 14px; padding: 14px;',
    '  border: 1px solid var(--border, rgba(148,163,184,0.25));',
    '  background: var(--background, #0f172a); color: var(--foreground, #f1f5f9);',
    '  box-shadow: 0 18px 42px rgba(0,0,0,0.48);',
    '  font-family: inherit; font-size: 13px; line-height: 1.35;',
    '  display: none;',
    '}',
    '#ag-mb-drawer.ag-mb-open { display: block; }',
    '.ag-mb-hdr { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }',
    '.ag-mb-title { font-size: 14px; font-weight: 500; }',
    '.ag-mb-close {',
    '  width: 28px; height: 28px; border: 0; border-radius: 8px; cursor: pointer;',
    '  background: transparent; color: inherit; font-size: 18px; line-height: 1;',
    '}',
    '#ag-mb-share-banner {',
    '  position: fixed; left: 10px; right: 10px; top: max(10px, env(safe-area-inset-top));',
    '  z-index: 2147483002; display: flex; align-items: center; gap: 8px;',
    '  padding: 8px 10px; border-radius: 12px;',
    '  border: 1px solid var(--primary, #2F71E3); background: var(--background, #0f172a); color: var(--foreground, #f8fafc);',
    '  box-shadow: 0 8px 24px rgba(0,0,0,0.34);',
    '  font-family: inherit; font-size: 12px; font-weight: 500; line-height: 1.3;',
    '}',
    '.ag-mb-share-action {',
    '  flex: 1; text-align: left; border: 0; background: transparent; color: inherit;',
    '  font: inherit; padding: 4px 2px; cursor: pointer;',
    '}',
    '.ag-mb-share-close {',
    '  width: 28px; height: 28px; flex: 0 0 auto; border: 0; border-radius: 8px;',
    '  background: var(--muted, rgba(148,163,184,0.18)); color: inherit; font-size: 17px; cursor: pointer;',
    '}',
    '#ag-mb-toast {',
    '  position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%);',
    '  z-index: 2147483003; padding: 8px 14px; border-radius: 999px;',
    '  background: var(--background, rgba(15,23,42,0.92)); color: var(--foreground, #f8fafc);',
    '  border: 1px solid var(--border, rgba(148,163,184,0.28));',
    '  font-family: inherit; font-size: 12px; font-weight: 500; line-height: 1.2;',
    '  box-shadow: 0 6px 20px rgba(0,0,0,0.3); pointer-events: none; max-width: calc(100vw - 32px);',
    '  text-align: center;',
    '}'
  ].join('\n');
  (doc.head || doc.documentElement).appendChild(style);
}

function showBridgeToast(message) {
  if (!doc || !doc.body || !message) return;
  ensureBridgeStyles();
  var toast = doc.getElementById('ag-mb-toast');
  if (!toast) {
    toast = doc.createElement('div');
    toast.id = 'ag-mb-toast';
    toast.setAttribute('data-ag-mobile-bridge', 'true');
    toast.setAttribute('role', 'status');
    doc.body.appendChild(toast);
  }
  toast.textContent = String(message);
  toast.style.display = 'block';
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(function () {
    if (toast) toast.style.display = 'none';
    state.toastTimer = 0;
  }, 2400);
}

function syncDrawerState() {
  if (!doc) return;
  var desktopBtn = doc.getElementById('ag-mb-toggle-desktop');
  if (desktopBtn) {
    desktopBtn.setAttribute('aria-checked', getDesktopModeState() ? 'true' : 'false');
  }
  var extraBtn = doc.getElementById('ag-mb-toggle-extrakeys');
  if (extraBtn) {
    extraBtn.setAttribute('aria-checked', getExtraKeysState() ? 'true' : 'false');
  }
  var shareBtn = doc.getElementById('ag-mb-drawer-share');
  if (shareBtn) {
    if (state.pendingShare && state.pendingShare.formatted) {
      shareBtn.classList.add('ag-mb-visible');
    } else {
      shareBtn.classList.remove('ag-mb-visible');
    }
  }
  var dictateBtn = doc.getElementById('ag-mb-voice-dictate');
  if (dictateBtn) {
    dictateBtn.setAttribute('data-active', state.dictating ? 'true' : 'false');
    dictateBtn.textContent = state.dictating ? 'Stop Dictation' : '\ud83c\udfa4 Voice Dictation';
  }
  var interimEl = doc.getElementById('ag-mb-voice-interim');
  if (interimEl) {
    if (state.voiceInterim) {
      interimEl.textContent = '\u201c' + state.voiceInterim + '\u201d';
      interimEl.classList.add('ag-mb-visible');
    } else {
      interimEl.textContent = '';
      interimEl.classList.remove('ag-mb-visible');
    }
  }
  var voiceStatus = doc.getElementById('ag-mb-voice-status');
  var voiceActive = state.voiceServiceActive;
  if (voiceStatus) {
    voiceStatus.textContent = voiceActive
      ? ('Voice service: ' + (state.voiceServiceMuted ? 'Active (Muted)' : 'Active'))
      : 'Voice service: Idle';
  }
  var muteBtn = doc.getElementById('ag-mb-voice-mute');
  if (muteBtn) {
    muteBtn.style.display = voiceActive ? 'inline-block' : 'none';
    muteBtn.textContent = state.voiceServiceMuted ? 'Unmute' : 'Mute';
  }
  var stopSvcBtn = doc.getElementById('ag-mb-voice-stop');
  if (stopSvcBtn) {
    stopSvcBtn.style.display = voiceActive ? 'inline-block' : 'none';
  }
}

function createToggleRow(id, title, subtitle, onToggle) {
  var row = doc.createElement('div');
  row.className = 'ag-mb-row';

  var textCol = doc.createElement('div');
  textCol.className = 'ag-mb-row-label';
  var t = doc.createElement('span');
  t.className = 'ag-mb-row-title';
  t.textContent = title;
  var s = doc.createElement('span');
  s.className = 'ag-mb-row-sub';
  s.textContent = subtitle;
  textCol.appendChild(t);
  textCol.appendChild(s);

  var btn = doc.createElement('button');
  btn.id = id;
  btn.type = 'button';
  btn.className = 'ag-mb-toggle';
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-label', title);
  btn.setAttribute('aria-checked', 'false');
  btn.addEventListener('click', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var next = btn.getAttribute('aria-checked') !== 'true';
    onToggle(next);
    syncDrawerState();
  });

  row.appendChild(textCol);
  row.appendChild(btn);
  return row;
}

function buildAndroidToolsCard(onActionDone) {
  var card = doc.createElement('div');
  card.className = 'agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border ag-mb-card';

  card.appendChild(createToggleRow(
    'ag-mb-toggle-desktop',
    'Desktop Mode',
    'Use desktop viewport and user agent',
    function (next) {
      setDesktopModeState(next);
      showBridgeToast(next ? 'Desktop Mode enabled' : 'Desktop Mode disabled');
    }
  ));

  card.appendChild(createToggleRow(
    'ag-mb-toggle-extrakeys',
    'Extra-Keys Bar',
    'Show ESC, TAB, CTRL, arrows & symbols in terminal',
    function (next) {
      setExtraKeysState(next);
      showBridgeToast(next ? 'Extra-Keys Bar enabled for terminal' : 'Extra-Keys Bar disabled');
    }
  ));

  // Localhost Preview
  var previewRow = doc.createElement('div');
  previewRow.className = 'ag-mb-row-col';
  var previewLabel = doc.createElement('div');
  previewLabel.className = 'ag-mb-row-title';
  previewLabel.textContent = 'Localhost Preview';
  var previewSub = doc.createElement('div');
  previewSub.className = 'ag-mb-row-sub';
  previewSub.textContent = 'Open isolated preview for local dev servers';
  previewRow.appendChild(previewLabel);
  previewRow.appendChild(previewSub);

  var chips = doc.createElement('div');
  chips.className = 'ag-mb-chips';
  for (var i = 0; i < PREVIEW_PRESETS.length; i++) {
    var port = PREVIEW_PRESETS[i];
    var chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = 'ag-mb-chip';
    chip.textContent = ':' + port;
    chip.setAttribute('data-port', String(port));
    chip.addEventListener('click', function (ev) {
      var p = ev.currentTarget.getAttribute('data-port');
      writeStorage(STORAGE_KEYS.previewPort, p);
      var res = triggerLocalPreview('http://localhost:' + p);
      if (res.ok) {
        if (onActionDone) onActionDone();
      } else {
        showBridgeToast('Preview bridge unavailable');
      }
    });
    chips.appendChild(chip);
  }
  previewRow.appendChild(chips);

  var customRow = doc.createElement('div');
  customRow.className = 'ag-mb-custom';
  var portInput = doc.createElement('input');
  portInput.id = 'ag-mb-preview-input';
  portInput.className = 'ag-mb-input';
  portInput.type = 'text';
  portInput.placeholder = 'port or localhost:3000';
  portInput.value = readStorage(STORAGE_KEYS.previewPort) || '3000';

  var openBtn = doc.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'ag-mb-btn';
  openBtn.textContent = 'Open';
  openBtn.addEventListener('click', function () {
    var raw = (portInput.value || '').trim();
    var res = triggerLocalPreview(raw);
    if (res.ok) {
      writeStorage(STORAGE_KEYS.previewPort, raw);
      if (onActionDone) onActionDone();
    } else if (res.reason === 'invalid_url') {
      showBridgeToast('Enter a localhost port or URL');
    } else {
      showBridgeToast('Preview bridge unavailable');
    }
  });
  customRow.appendChild(portInput);
  customRow.appendChild(openBtn);
  previewRow.appendChild(customRow);
  card.appendChild(previewRow);

  // PC Remote Control
  var remoteRow = doc.createElement('div');
  remoteRow.className = 'ag-mb-row';
  var remoteText = doc.createElement('div');
  remoteText.className = 'ag-mb-row-label';
  var remoteTitle = doc.createElement('span');
  remoteTitle.className = 'ag-mb-row-title';
  remoteTitle.textContent = 'PC Remote Control';
  var remoteSub = doc.createElement('span');
  remoteSub.className = 'ag-mb-row-sub';
  remoteSub.textContent = 'Open antigravity.google.com dashboard';
  remoteText.appendChild(remoteTitle);
  remoteText.appendChild(remoteSub);

  var remoteBtn = doc.createElement('button');
  remoteBtn.id = 'ag-mb-remote-portal';
  remoteBtn.type = 'button';
  remoteBtn.className = 'ag-mb-btn';
  remoteBtn.textContent = 'Open';
  remoteBtn.addEventListener('click', function () {
    var res = triggerRemotePortal();
    if (res.ok) {
      if (onActionDone) onActionDone();
    } else {
      showBridgeToast('Remote Control bridge unavailable');
    }
  });
  remoteRow.appendChild(remoteText);
  remoteRow.appendChild(remoteBtn);
  card.appendChild(remoteRow);

  // Voice Dictation & Voice Service
  var voiceRowWrap = doc.createElement('div');
  voiceRowWrap.className = 'ag-mb-row-col';
  var voiceTitle = doc.createElement('div');
  voiceTitle.className = 'ag-mb-row-title';
  voiceTitle.textContent = 'Android Voice';
  var voiceBtns = doc.createElement('div');
  voiceBtns.className = 'ag-mb-voice-row';

  var dictateBtn = doc.createElement('button');
  dictateBtn.id = 'ag-mb-voice-dictate';
  dictateBtn.type = 'button';
  dictateBtn.className = 'ag-mb-btn';
  dictateBtn.textContent = '\ud83c\udfa4 Voice Dictation';
  dictateBtn.addEventListener('click', function () {
    if (state.dictating) {
      stopNativeVoiceDictation();
    } else {
      var res = startNativeVoiceDictation();
      if (!res.ok) {
        showBridgeToast('Voice dictation unavailable');
      }
    }
  });

  var muteBtn = doc.createElement('button');
  muteBtn.id = 'ag-mb-voice-mute';
  muteBtn.type = 'button';
  muteBtn.className = 'ag-mb-btn-secondary';
  muteBtn.style.display = 'none';
  muteBtn.textContent = 'Mute';
  muteBtn.addEventListener('click', function () {
    setNativeVoiceMuted(!state.voiceServiceMuted);
  });

  var stopSvcBtn = doc.createElement('button');
  stopSvcBtn.id = 'ag-mb-voice-stop';
  stopSvcBtn.type = 'button';
  stopSvcBtn.className = 'ag-mb-btn-secondary';
  stopSvcBtn.style.display = 'none';
  stopSvcBtn.textContent = 'Stop';
  stopSvcBtn.addEventListener('click', function () {
    stopNativeVoiceService();
    onVoiceServiceStateChanged({ active: false, muted: false });
  });

  var interimEl = doc.createElement('div');
  interimEl.id = 'ag-mb-voice-interim';

  var voiceStatus = doc.createElement('div');
  voiceStatus.id = 'ag-mb-voice-status';
  voiceStatus.className = 'ag-mb-voice-status';
  voiceStatus.textContent = 'Voice service: Idle';

  voiceBtns.appendChild(dictateBtn);
  voiceBtns.appendChild(muteBtn);
  voiceBtns.appendChild(stopSvcBtn);
  voiceRowWrap.appendChild(voiceTitle);
  voiceRowWrap.appendChild(voiceBtns);
  voiceRowWrap.appendChild(interimEl);
  voiceRowWrap.appendChild(voiceStatus);
  card.appendChild(voiceRowWrap);

  // Clipboard Image Paste
  var clipRow = doc.createElement('div');
  clipRow.className = 'ag-mb-row';
  var clipText = doc.createElement('div');
  clipText.className = 'ag-mb-row-label';
  var clipTitle = doc.createElement('span');
  clipTitle.className = 'ag-mb-row-title';
  clipTitle.textContent = 'Clipboard Image';
  var clipSub = doc.createElement('span');
  clipSub.className = 'ag-mb-row-sub';
  clipSub.textContent = 'Attach screenshot from Android clipboard';
  clipText.appendChild(clipTitle);
  clipText.appendChild(clipSub);

  var pasteImgBtn = doc.createElement('button');
  pasteImgBtn.id = 'ag-mb-paste-image';
  pasteImgBtn.type = 'button';
  pasteImgBtn.className = 'ag-mb-btn-secondary';
  pasteImgBtn.textContent = 'Paste Image';
  pasteImgBtn.addEventListener('click', function () {
    if (onActionDone) onActionDone();
    pasteImageFromNativeClipboard();
  });
  clipRow.appendChild(clipText);
  clipRow.appendChild(pasteImgBtn);
  card.appendChild(clipRow);

  // Buffered Share Sheet action (only visible when buffered)
  var shareWrap = doc.createElement('div');
  shareWrap.className = 'ag-mb-row-col';
  shareWrap.style.paddingTop = '0';
  shareWrap.style.paddingBottom = '0';
  shareWrap.style.borderTop = '0';
  var pasteBtn = doc.createElement('button');
  pasteBtn.id = 'ag-mb-drawer-share';
  pasteBtn.type = 'button';
  pasteBtn.className = 'ag-mb-btn';
  pasteBtn.style.margin = '10px 0';
  pasteBtn.textContent = 'Paste Shared Content into Chat';
  pasteBtn.addEventListener('click', function () {
    if (onActionDone) onActionDone();
    applyBufferedShare();
  });
  shareWrap.appendChild(pasteBtn);
  card.appendChild(shareWrap);

  return card;
}

function isSettingsHeadingPresent(el) {
  if (!el || !el.isConnected) return false;
  try {
    var style = global.getComputedStyle ? global.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) {
      return false;
    }
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect) return true;
    return rect.width > 0 && rect.height > 0;
  } catch (_) {
    return true;
  }
}

function findSettingsInjectionHost() {
  if (!doc) return null;

  // 1. Primary: match v2.35.2 / v2.42.0 Settings page wrapper (YU component), which renders
  //    <h2>Appearance|Application|General|Preferences|System</h2> inside a max-w-2xl column followed by
  //    a sibling content container (<div class="flex flex-col gap-8 w-full">).
  //    Using h2 avoids latching onto <h3>General</h3> subsections inside Account or
  //    Notifications screens. Do not reject opacity:0 during entrance transitions.
  var pageHeadings = [];
  try {
    pageHeadings = doc.querySelectorAll('h1, h2');
  } catch (_) {
    pageHeadings = [];
  }
  for (var p = 0; p < pageHeadings.length; p++) {
    var ph = pageHeadings[p];
    if (!ph || isOwnBridgeElement(ph)) continue;
    var pText = (ph.textContent || '').trim();
    if (!/^(Appearance|Application|General|Preferences|System)$/i.test(pText)) continue;
    if (!isSettingsHeadingPresent(ph)) continue;

    // Walk up to the YU page column (contains header block + children container).
    var walker = ph.parentNode;
    for (var d = 0; d < 6 && walker && walker !== doc.body; d++) {
      var cls = (walker.className && typeof walker.className === 'string') ? walker.className : '';
      if (/\bmax-w-2xl\b/.test(cls) && walker.children && walker.children.length >= 2) {
        var lastChild = walker.lastElementChild || walker.children[walker.children.length - 1];
        if (lastChild && !isOwnBridgeElement(lastChild) && /\bgap-8\b/.test(lastChild.className || '')) {
          return lastChild;
        }
        return walker;
      }
      walker = walker.parentNode;
    }
  }

  // 2. Fallback: match visible .agy-card sections (older layouts / minimal test DOMs).
  var cards = [];
  try {
    cards = doc.querySelectorAll('.agy-card');
  } catch (_) {
    return null;
  }
  if (!cards || cards.length === 0) return null;

  var preferredHost = null;
  for (var i = 0; i < cards.length; i++) {
    var card = cards[i];
    if (!card || isOwnBridgeElement(card) || !isElementVisible(card)) continue;
    var section = card.parentNode;
    var screen = section && section.parentNode ? section.parentNode : null;
    if (!screen || screen === doc.body || screen === doc.documentElement) continue;

    var headingMatch = false;
    var w = screen;
    for (var depth = 0; depth < 3 && w && w !== doc.body; depth++) {
      var headings = w.querySelectorAll ? w.querySelectorAll('h1, h2, h3, [role="heading"]') : [];
      for (var h = 0; h < headings.length; h++) {
        var hText = (headings[h].textContent || '').trim();
        if (/^(Appearance|Application|General|Preferences|System)$/i.test(hText)) {
          headingMatch = true;
          break;
        }
      }
      if (headingMatch) break;
      w = w.parentNode;
    }
    if (headingMatch) {
      preferredHost = screen;
      break;
    }

    var txt = ((card.textContent || '') + ' ' + (section.textContent || '') + ' ' + (screen.textContent || '')).slice(0, 1600);
    if (/\b(Appearance|Application|Preferences|System)\b/.test(txt) && /\b(Theme|Contrast|Font|Chat|Terminal|Conversation|General|Remote Control|Updates|Desktop Mode|Voice|Permissions)\b/.test(txt)) {
      preferredHost = screen;
      break;
    }
  }
  return preferredHost;
}

function tryInjectSettingsSection() {
  if (!doc || !doc.body) return false;
  var host = findSettingsInjectionHost();
  var existing = doc.getElementById('ag-mb-settings-section');

  if (existing && existing.isConnected) {
    // If the user switched to another matching Settings page or React moved nodes,
    // relocate the card into the currently active host instead of leaving it orphaned.
    if (host && !host.contains(existing)) {
      host.appendChild(existing);
    }
    syncDrawerState();
    return true;
  }

  if (!host) return false;

  // Close programmatic modal if open so element IDs stay unique.
  setDrawerOpen(false);
  var modal = doc.getElementById('ag-mb-drawer');
  if (modal && modal.parentNode) {
    modal.parentNode.removeChild(modal);
  }

  ensureBridgeStyles();
  var section = doc.createElement('div');
  section.id = 'ag-mb-settings-section';
  section.className = 'space-y-2';
  section.setAttribute('data-ag-mobile-bridge', 'true');

  var heading = doc.createElement('h3');
  heading.className = 'ag-mb-sec-heading m-0 font-medium text-foreground';
  heading.textContent = 'Android Tools';

  section.appendChild(heading);
  section.appendChild(buildAndroidToolsCard(null));
  host.appendChild(section);
  syncDrawerState();
  return true;
}

function scheduleSettingsScan() {
  if (settingsScanTimer) return;
  settingsScanTimer = setTimeout(function () {
    settingsScanTimer = 0;
    if (typeof syncTerminalActiveState === 'function') {
      syncTerminalActiveState();
    }
    tryInjectSettingsSection();
  }, 80);
}

function setDrawerOpen(open) {
  state.drawerOpen = !!open;
  if (!doc || !doc.body) return;

  var drawer = doc.getElementById('ag-mb-drawer');
  if (!state.drawerOpen) {
    if (drawer) drawer.classList.remove('ag-mb-open');
    return;
  }

  // If Settings section is currently mounted, remove it temporarily only if programmatic drawer opens;
  // usually openDrawer() is only called programmatically when Settings is closed.
  var existingSec = doc.getElementById('ag-mb-settings-section');
  if (existingSec && existingSec.parentNode) {
    existingSec.parentNode.removeChild(existingSec);
  }

  ensureBridgeStyles();
  if (!drawer) {
    drawer = doc.createElement('div');
    drawer.id = 'ag-mb-drawer';
    drawer.setAttribute('data-ag-mobile-bridge', 'true');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Android Tools');

    var header = doc.createElement('div');
    header.className = 'ag-mb-hdr';
    var title = doc.createElement('span');
    title.className = 'ag-mb-title';
    title.textContent = 'Android Tools';
    var closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-mb-close';
    closeBtn.setAttribute('aria-label', 'Close Android Tools');
    closeBtn.textContent = '\u00d7';
    closeBtn.addEventListener('click', function () { setDrawerOpen(false); });
    header.appendChild(title);
    header.appendChild(closeBtn);
    drawer.appendChild(header);
    drawer.appendChild(buildAndroidToolsCard(function () { setDrawerOpen(false); }));
    doc.body.appendChild(drawer);
  }
  syncDrawerState();
  drawer.classList.add('ag-mb-open');
}

function mountQuickControls() {
  if (state.uiMounted || !doc || !doc.body) return;
  state.uiMounted = true;
  ensureBridgeStyles();

  // No floating pill on the chat/Swarm canvas!
  // Watch doc.body (including React portals/dialogs outside #root) so the native
  // Android Tools card injects reliably on Settings (Appearance / Application / General).
  tryInjectSettingsSection();
  if (typeof global.MutationObserver === 'function') {
    try {
      settingsObserver = new global.MutationObserver(scheduleSettingsScan);
      settingsObserver.observe(doc.body, { childList: true, subtree: true });
    } catch (_) {}
  }

  // Re-scan after tab clicks and CSS fade-in transitions in case the heading
  // was not yet laid out when the initial MutationObserver callback fired.
  doc.addEventListener('click', function () {
    scheduleSettingsScan();
    setTimeout(tryInjectSettingsSection, 350);
  }, true);
  doc.addEventListener('transitionend', scheduleSettingsScan, true);
  doc.addEventListener('animationend', scheduleSettingsScan, true);
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('hashchange', scheduleSettingsScan, false);
    global.addEventListener('popstate', scheduleSettingsScan, false);
  }

  // Close programmatic modal when tapping outside.
  doc.addEventListener('pointerdown', function (ev) {
    if (!state.drawerOpen) return;
    var target = ev.target;
    if (target && isOwnBridgeElement(target)) return;
    setDrawerOpen(false);
  }, true);

  if (state.pendingShare && state.pendingShare.formatted) {
    showShareBanner();
  }
}

/**
 * patches/mobile_bridge/public-api.js - wire focus tracking, globals & UI mount.
 */
function resolveTerminalContainer(el) {
  if (!el || !el.closest) return el;
  try {
    return el.closest('.xterm, .xterm-screen, [data-terminal="true"]') || el;
  } catch (_) {
    return el;
  }
}

function syncTerminalActiveState() {
  if (!doc) return;
  var active = doc.activeElement;
  if (active && isTerminalElement(active)) {
    var container = resolveTerminalContainer(active);
    if (isElementVisible(container)) {
      setTerminalActiveState(true);
      return;
    }
  }
  if (state.terminalActive) {
    if (state.lastTerminal && state.lastTerminal.isConnected) {
      var lastContainer = resolveTerminalContainer(state.lastTerminal);
      if (isElementVisible(lastContainer) && !isEditableElement(active)) {
        return;
      }
    }
    setTerminalActiveState(false);
  }
}

function installFocusTracking() {
  if (!doc) return;
  doc.addEventListener('focusin', function (ev) {
    var el = ev.target;
    if (!el || isOwnBridgeElement(el)) return;
    if (isTerminalElement(el)) {
      if ((el.tagName || '').toUpperCase() === 'TEXTAREA') {
        state.lastTerminal = el;
      } else if (el.querySelector) {
        var helper = el.querySelector('.xterm-helper-textarea, textarea');
        if (helper) state.lastTerminal = helper;
      }
      setTerminalActiveState(true);
      return;
    }
    if (isEditableElement(el)) {
      state.lastEditable = el;
    }
    setTerminalActiveState(false);
  }, true);

  doc.addEventListener('focusout', function () {
    setTimeout(syncTerminalActiveState, 0);
  }, true);

  doc.addEventListener('pointerdown', function (ev) {
    var target = ev.target;
    if (!target || isOwnBridgeElement(target)) return;
    if (isTerminalElement(target)) {
      setTerminalActiveState(true);
      return;
    }
    if (isEditableElement(target)) {
      setTerminalActiveState(false);
      return;
    }
    // Check if user tapped outside the terminal (e.g. switching tabs or closing terminal).
    if (state.terminalActive) {
      setTimeout(syncTerminalActiveState, 0);
    }
  }, true);
}

function onExtraKeysVisibilityChanged(visible) {
  writeStorage(STORAGE_KEYS.extraKeys, !!visible);
  syncDrawerState();
}

function installMobileBridge() {
  if (state.installed) return;
  state.installed = true;
  state.voiceServiceActive = isVoiceServiceActiveNative();
  state.voiceServiceMuted = isVoiceMutedNative();
  state.dictating = isVoiceDictatingNative();
  installVoiceWebSocketHook();
  installMicTrackObserver();
  installClipboardImageInterceptor();
  installScrollToTop();
  installTerminalTouchScroll();
  installImageLightboxZoom();
  installFocusTracking();
  mountQuickControls();
  // Drain any payload stashed by native before mobile_bridge.js executed.
  if (global.__AG_PENDING_SHARED_PAYLOAD__) {
    var stashed = global.__AG_PENDING_SHARED_PAYLOAD__;
    global.__AG_PENDING_SHARED_PAYLOAD__ = null;
    deliverSharedPayload(stashed);
  }
}

// Install WebSocket/mic hooks immediately so early voice connections are observed.
installVoiceWebSocketHook();
installMicTrackObserver();

// Expose top-level native callback hooks immediately (before main.js / onUiReady).
global.__agDeliverSharedPayload = deliverSharedPayload;
global.__agExtraKey = dispatchExtraKey;
global.__agExtraKeysVisibilityChanged = onExtraKeysVisibilityChanged;
global.__agDeliverVoiceText = deliverVoiceText;
global.__agVoiceDictationStateChanged = onVoiceDictationStateChanged;
global.__agVoiceServiceStateChanged = onVoiceServiceStateChanged;
global.__agDeliverPastedImage = deliverPastedImage;

global.__agMobileBridge = {
  __installed: true,
  deliverSharedPayload: deliverSharedPayload,
  dispatchExtraKey: dispatchExtraKey,
  deliverVoiceText: deliverVoiceText,
  deliverPastedImage: deliverPastedImage,
  pasteImageFromClipboard: pasteImageFromNativeClipboard,
  onVoiceDictationStateChanged: onVoiceDictationStateChanged,
  onVoiceServiceStateChanged: onVoiceServiceStateChanged,
  applyBufferedShare: applyBufferedShare,
  openDrawer: function () { setDrawerOpen(true); },
  closeDrawer: function () { setDrawerOpen(false); },
  toggleDrawer: function () { setDrawerOpen(!state.drawerOpen); },
  injectSettingsControls: tryInjectSettingsSection,
  isDesktopMode: getDesktopModeState,
  setDesktopMode: setDesktopModeState,
  isExtraKeysVisible: getExtraKeysState,
  setExtraKeysVisible: setExtraKeysState,
  isTerminalActive: function () { return !!state.terminalActive; },
  openLocalPreview: triggerLocalPreview,
  openRemotePortal: triggerRemotePortal,
  startVoiceDictation: startNativeVoiceDictation,
  stopVoiceDictation: stopNativeVoiceDictation,
  startVoiceService: startNativeVoiceService,
  stopVoiceService: stopNativeVoiceService,
  setVoiceMuted: setNativeVoiceMuted,
  isVoiceServiceActive: isVoiceServiceActiveNative,
  probe: function () {
    return {
      installed: state.installed,
      uiMounted: state.uiMounted,
      drawerOpen: state.drawerOpen,
      hasPendingShare: !!(state.pendingShare && state.pendingShare.formatted),
      shareDeliveries: state.shareDeliveries,
      extraKeyDispatches: state.extraKeyDispatches,
      voiceDeliveries: state.voiceDeliveries,
      imagePastes: state.imagePastes,
      dictating: state.dictating,
      voiceServiceActive: state.voiceServiceActive || isVoiceServiceActiveNative(),
      voiceServiceMuted: state.voiceServiceMuted,
      activeVoiceSockets: state.activeVoiceSockets.length,
      desktopMode: getDesktopModeState(),
      extraKeysVisible: getExtraKeysState(),
      terminalActive: !!state.terminalActive,
      hasComposer: !!findComposer(),
      hasAndroid: !!getAndroid()
    };
  }
};

if (doc && doc.readyState === 'loading') {
  doc.addEventListener('DOMContentLoaded', installMobileBridge);
} else {
  installMobileBridge();
}


})();
