const EMBED_BRIDGE_GLUE = `(function () {
  'use strict';
  var PROTOCOL = 'vivari-embed/1';
  var CONFIG_URL = '/embed/runtime-config.json';
  var NONCE_RE = /^[0-9a-f]{32}$/;
  var REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
  var REQUEST_TYPES = ['sync-files', 'run-command', 'cancel-command', 'preview-status', 'read-console'];
  var nonce = nonceFromLocation();
  var port = null;
  var connected = false;
  var configLoaded = false;
  var allowedOrigins = [];
  var pendingWindowMessages = [];
  var connectedResolve = null;
  var connectedReject = null;
  var connectedPromise = new Promise(function (resolve, reject) {
    connectedResolve = resolve;
    connectedReject = reject;
  });
  connectedPromise.catch(function () {});

  function exposeBridge(extra) {
    self.__vivariEmbedBridge = Object.freeze(Object.assign({ protocol: PROTOCOL, nonce: null, connected: connectedPromise }, extra));
  }

  function nonceFromLocation() {
    try {
      var value = new URL(self.location.href).searchParams.get('handshake');
      return typeof value === 'string' && NONCE_RE.test(value) ? value : null;
    } catch (error) {
      return null;
    }
  }

  function createDefaultEmbedRuntime() {
    var files = new Map();
    var consoleEntries = [];
    var previewUrl = null;
    var previewRendered = false;
    var previewFrame = null;
    function pushConsole(level, text) {
      consoleEntries.push({ level: level, text: String(text), atMs: Date.now() });
      if (consoleEntries.length > 200) consoleEntries.shift();
      if (typeof document === 'object' && document !== null && typeof document.querySelector === 'function') {
        var consoleEl = document.querySelector('[data-vivari-console]');
        if (consoleEl) {
          consoleEl.textContent = consoleEntries.map(function (e) { return '[' + e.level + '] ' + e.text; }).join('\\n');
        }
      }
    }
    function renderPreviewDom() {
      var entryHtml = files.get('index.html');
      if (typeof entryHtml !== 'string') entryHtml = files.get('/index.html');
      if (typeof entryHtml !== 'string') {
        previewRendered = false;
        if (previewUrl && typeof URL === 'function' && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(previewUrl); } catch (e) {}
        }
        previewUrl = null;
        return;
      }
      if (typeof document !== 'object' || document === null || typeof document.querySelector !== 'function') {
        previewRendered = true;
        previewUrl = (self.location && self.location.origin ? self.location.origin : '') + '/embed/';
        return;
      }
      var statusEl = document.querySelector('[data-vivari-runtime-status]');
      if (statusEl) statusEl.textContent = 'Runtime status: preview rendered.';
      if (!previewFrame && typeof document.createElement === 'function') {
        previewFrame = document.createElement('iframe');
        previewFrame.setAttribute('data-vivari-embed-preview-frame', 'true');
        previewFrame.setAttribute('sandbox', 'allow-scripts');
        previewFrame.style.cssText = 'width:100%;min-height:240px;border:1px solid #232c36;border-radius:8px;margin-top:12px;background:#fff;';
        var mainEl = document.querySelector('main') || document.body;
        if (mainEl && typeof mainEl.appendChild === 'function') {
          mainEl.appendChild(previewFrame);
        }
      }
      if (previewUrl && typeof URL === 'function' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(previewUrl); } catch (e) {}
      }
      previewUrl = null;
      if (typeof Blob === 'function' && typeof URL === 'function' && typeof URL.createObjectURL === 'function') {
        previewUrl = URL.createObjectURL(new Blob([entryHtml], { type: 'text/html' }));
        if (previewFrame) previewFrame.src = previewUrl;
      } else if (previewFrame) {
        previewFrame.srcdoc = entryHtml;
      }
      previewRendered = true;
    }
    return {
      handleRequest: function (data) {
        var type = data && data.type;
        if (type === 'sync-files') {
          var entries = Array.isArray(data.files) ? data.files : [];
          var deletePaths = Array.isArray(data.deletePaths) ? data.deletePaths : [];
          var applied = [];
          for (var i = 0; i < deletePaths.length; i += 1) {
            if (typeof deletePaths[i] === 'string') files.delete(deletePaths[i]);
          }
          for (var j = 0; j < entries.length; j += 1) {
            var item = entries[j];
            if (item && typeof item.path === 'string' && typeof item.content === 'string') {
              files.set(item.path, item.content);
              applied.push(item.path);
            }
          }
          renderPreviewDom();
          pushConsole('info', 'synced ' + applied.length + ' file(s)');
          return applied;
        }
        if (type === 'preview-status') {
          return {
            state: previewRendered ? 'ready' : 'idle',
            url: previewUrl || ((self.location && self.location.origin ? self.location.origin : '') + '/embed/'),
            message: null,
          };
        }
        if (type === 'read-console') {
          var limit = typeof data.limit === 'number' && data.limit > 0 ? Math.min(200, Math.floor(data.limit)) : 50;
          return consoleEntries.slice(-limit);
        }
        if (type === 'run-command') {
          throw new Error('command_execution_unsupported');
        }
        if (type === 'cancel-command') {
          return { cancelled: true };
        }
        throw new Error('unsupported_request');
      },
    };
  }

  var defaultRuntime = createDefaultEmbedRuntime();

  function dispatchPortRequest(data) {
    var type = data.type;
    if (REQUEST_TYPES.indexOf(type) === -1) return;
    var requestId = typeof data.requestId === 'string' && REQUEST_ID_RE.test(data.requestId) ? data.requestId : null;
    if (requestId === null || port === null) return;
    if (self.__vivariEmbedRuntime === null) {
      port.postMessage({ type: 'result', requestId: requestId, ok: false, error: 'operation_failed' });
      return;
    }
    var runtime = self.__vivariEmbedRuntime && typeof self.__vivariEmbedRuntime.handleRequest === 'function'
      ? self.__vivariEmbedRuntime
      : defaultRuntime;
    Promise.resolve().then(function () {
      return runtime.handleRequest(data);
    }).then(function (payload) {
      port.postMessage({ type: 'result', requestId: requestId, ok: true, payload: payload === undefined ? null : payload });
    }, function () {
      port.postMessage({ type: 'result', requestId: requestId, ok: false, error: 'operation_failed' });
    });
  }

  function onPortMessage(event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    if (!connected) {
      if (data.type !== 'ready' || data.protocol !== PROTOCOL || data.nonce !== nonce) return;
      connected = true;
      var resolve = connectedResolve;
      connectedResolve = null;
      connectedReject = null;
      exposeBridge({ nonce: nonce, connected: Promise.resolve() });
      resolve();
      return;
    }
    dispatchPortRequest(data);
  }

  function tryAcceptWindowPort(event) {
    if (connected || port !== null) return;
    var origin = event && typeof event.origin === 'string' ? event.origin : '';
    if (allowedOrigins.indexOf(origin) === -1) return;
    var transferred = event.ports && event.ports.length > 0 ? event.ports[0] : null;
    if (!transferred) return;
    port = transferred;
    port.addEventListener('message', onPortMessage);
    if (typeof port.start === 'function') port.start();
    port.postMessage({ type: 'hello', protocol: PROTOCOL, nonce: nonce });
  }

  function onWindowMessage(event) {
    if (connected || port !== null) return;
    if (!configLoaded) {
      if (pendingWindowMessages.length < 8) {
        pendingWindowMessages.push({ origin: event && event.origin, ports: event && event.ports });
      }
      return;
    }
    tryAcceptWindowPort(event);
  }

  if (nonce === null) {
    connectedReject(new Error('vivari_embed_bridge: missing or invalid handshake nonce'));
    exposeBridge({ connected: connectedPromise });
    return;
  }
  exposeBridge({ nonce: nonce });
  self.addEventListener('message', onWindowMessage);

  fetch(CONFIG_URL, { credentials: 'omit', cache: 'no-store' })
    .then(function (res) { return res.json(); })
    .then(function (config) {
      if (!config || typeof config !== 'object' || config.protocol !== PROTOCOL || !Array.isArray(config.allowedParentOrigins)) return [];
      return config.allowedParentOrigins.filter(function (origin) { return typeof origin === 'string'; });
    })
    .catch(function () { return []; })
    .then(function (origins) {
      allowedOrigins = origins;
      configLoaded = true;
      var queued = pendingWindowMessages.splice(0, pendingWindowMessages.length);
      for (var i = 0; i < queued.length; i += 1) {
        tryAcceptWindowPort(queued[i]);
      }
    });
})();
`;

/** The `/embed/bridge.js` payload: the `vivari-embed/1` handshake helpers a
 * static /embed/ document loads to accept the parent's transferred port —
 * origin-gated against `/embed/runtime-config.json`, nonce-verified from the
 * embed URL — and to expose the connected session on
 * `self.__vivariEmbedBridge` for the page runtime adapter. */
export function buildEmbedBridgeScript(): string {
  return EMBED_BRIDGE_GLUE;
}

export const EMBED_BRIDGE_SCRIPT_PATH = '/embed/bridge.js';
export const EMBED_RUNTIME_CONFIG_PATH = '/embed/runtime-config.json';
