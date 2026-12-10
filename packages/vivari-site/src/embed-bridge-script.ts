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

  function onPortMessage(event) {
    if (connected) return;
    var data = event && event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    if (data.type !== 'ready' || data.protocol !== PROTOCOL || data.nonce !== nonce) return;
    connected = true;
    var resolve = connectedResolve;
    connectedResolve = null;
    connectedReject = null;
    exposeBridge({ nonce: nonce, connected: Promise.resolve() });
    resolve();
  }

  function onWindowMessage(event) {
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

  if (nonce === null) {
    connectedReject(new Error('vivari_embed_bridge: missing or invalid handshake nonce'));
    exposeBridge({ connected: connectedPromise });
    return;
  }
  exposeBridge({ nonce: nonce });

  var allowedOrigins = [];
  fetch(CONFIG_URL, { credentials: 'omit', cache: 'no-store' })
    .then(function (res) { return res.json(); })
    .then(function (config) {
      if (!config || typeof config !== 'object' || config.protocol !== PROTOCOL || !Array.isArray(config.allowedParentOrigins)) return [];
      return config.allowedParentOrigins.filter(function (origin) { return typeof origin === 'string'; });
    })
    .catch(function () { return []; })
    .then(function (origins) {
      if (connected) return;
      allowedOrigins = origins;
      self.addEventListener('message', onWindowMessage);
    });

  self.addEventListener('message', function (event) {
    if (!connected) return;
    var data = event && event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    var type = data.type;
    if (REQUEST_TYPES.indexOf(type) === -1) return;
    var requestId = typeof data.requestId === 'string' && REQUEST_ID_RE.test(data.requestId) ? data.requestId : null;
    if (requestId === null || port === null) return;
    var runtime = self.__vivariEmbedRuntime;
    if (!runtime || typeof runtime.handleRequest !== 'function') {
      port.postMessage({ type: 'result', requestId: requestId, ok: false, error: 'operation_failed' });
      return;
    }
    Promise.resolve(runtime.handleRequest(data)).then(function (payload) {
      port.postMessage({ type: 'result', requestId: requestId, ok: true, payload: payload === undefined ? null : payload });
    }, function () {
      port.postMessage({ type: 'result', requestId: requestId, ok: false, error: 'operation_failed' });
    });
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
