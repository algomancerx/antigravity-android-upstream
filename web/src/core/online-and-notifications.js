/**
 * core/online-and-notifications.js - Fix false "No internet" banner in Android
 * WebView and polyfill Web Notifications API.
 */
try {
  if (typeof Navigator !== 'undefined' && Navigator.prototype) {
    Object.defineProperty(Navigator.prototype, 'onLine', {
      get: function () { return true; },
      configurable: true
    });
  }
  var origAddEventListener = global.addEventListener ? global.addEventListener.bind(global) : null;
  if (origAddEventListener) {
    global.addEventListener = function (type, listener, options) {
      if (type === 'offline') {
        return;
      }
      return origAddEventListener(type, listener, options);
    };
  }
} catch (e) { warn('online-shim', e); }

try {
  function getNotificationBridge() {
    var b = global.AndroidBridge || global.Android;
    var tok = global.__AG_NATIVE_BRIDGE_TOKEN__;
    if (b && tok && typeof b.postNotification === 'function') {
      return { bridge: b, token: String(tok) };
    }
    return null;
  }

  function nativeNotificationPermission() {
    var b = global.AndroidBridge || global.Android;
    if (b && typeof b.areNotificationsEnabled === 'function') {
      try {
        return b.areNotificationsEnabled() ? 'granted' : 'denied';
      } catch (e) {}
    }
    return 'granted';
  }

  var AgyNotification = function (title, options) {
    this.title = String(title || 'Antigravity');
    this.body = (options && options.body) ? String(options.body) : '';
    this.tag = (options && options.tag) ? String(options.tag) : ('agy_' + Date.now());
    this.silent = !!(options && options.silent);
    this.onclick = null;
    this.onclose = null;

    var ctx = getNotificationBridge();
    if (ctx) {
      try {
        ctx.bridge.postNotification(ctx.token, this.title, this.body, this.tag, this.silent);
      } catch (e) { warn('notification-post', e); }
    }
  };
  Object.defineProperty(AgyNotification, 'permission', {
    get: nativeNotificationPermission,
    configurable: true
  });
  AgyNotification.requestPermission = function (cb) {
    var status = nativeNotificationPermission();
    if (typeof cb === 'function') {
      try { cb(status); } catch (e) {}
    }
    return Promise.resolve(status);
  };
  AgyNotification.prototype.close = function () {
    var ctx = getNotificationBridge();
    if (ctx && typeof ctx.bridge.cancelNotification === 'function') {
      try {
        ctx.bridge.cancelNotification(ctx.token, this.tag);
      } catch (e) {}
    }
    if (typeof this.onclose === 'function') {
      try { this.onclose(); } catch (e) {}
    }
  };
  global.Notification = AgyNotification;
} catch (e) { warn('notification-polyfill', e); }
