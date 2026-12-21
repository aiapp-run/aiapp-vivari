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
    function normalizeAssetPath(rawPath) {
      if (typeof rawPath !== 'string') return '';
      var clean = rawPath.split('?')[0].split('#')[0].replace(/\\\\/g, '/');
      var parts = clean.split('/');
      var out = [];
      for (var i = 0; i < parts.length; i += 1) {
        var seg = parts[i];
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (out.length > 0) out.pop();
          continue;
        }
        out.push(seg);
      }
      return out.join('/');
    }
    function isExternalAssetRef(ref) {
      if (typeof ref !== 'string') return true;
      var trimmed = ref.trim();
      if (!trimmed || trimmed.charAt(0) === '#' || trimmed.slice(0, 2) === '//') return true;
      return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
    }
    function buildNormalizedFileMap() {
      var map = new Map();
      files.forEach(function (content, key) {
        var norm = normalizeAssetPath(key);
        if (norm) map.set(norm, content);
      });
      return map;
    }
    function resolveRelativeAsset(basePath, ref, fileMap) {
      if (isExternalAssetRef(ref)) return null;
      var trimmed = ref.trim();
      var candidate = trimmed.charAt(0) === '/'
        ? normalizeAssetPath(trimmed)
        : normalizeAssetPath((basePath ? basePath.replace(/[^/]*$/, '') : '') + trimmed);
      return fileMap.has(candidate) ? candidate : null;
    }
    function inlineCssImports(cssText, cssPath, fileMap, depth, seen) {
      if (depth > 4) return cssText;
      return cssText.replace(/@import\\s+(?:url\\(\\s*(['"]?)([^)'"]+)\\1\\s*\\)|(['"])([^'"]+)\\3)[^;]*;/gi, function (full, _q1, u1, _q2, u2) {
        var ref = u1 || u2;
        var resolved = resolveRelativeAsset(cssPath, ref, fileMap);
        if (!resolved || seen.has(resolved)) return full;
        var nextSeen = new Set(seen);
        nextSeen.add(resolved);
        return inlineCssImports(fileMap.get(resolved), resolved, fileMap, depth + 1, nextSeen);
      });
    }
    function bundleModuleScript(jsText, jsPath, fileMap, visiting, memo) {
      function toModuleDataUrl(resolved) {
        if (memo.has(resolved)) return memo.get(resolved);
        if (visiting.has(resolved)) {
          return 'data:text/javascript;charset=utf-8,' + encodeURIComponent('throw new Error("Circular ES module import in Vivari preview: ' + jsPath + ' -> ' + resolved + '");').replace(/'/g, '%27');
        }
        var nextVisiting = new Set(visiting);
        nextVisiting.add(resolved);
        var bundledDep = bundleModuleScript(fileMap.get(resolved), resolved, fileMap, nextVisiting, memo);
        var dataUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(bundledDep).replace(/'/g, '%27');
        memo.set(resolved, dataUrl);
        return dataUrl;
      }
      var n = jsText.length;
      var out = [];
      var lastEmit = 0;
      var stmtStart = true;
      var prevToken = '';
      var BACKTICK = String.fromCharCode(96);
      function isIdentStart(ch) {
        return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
      }
      function isIdentPart(ch) {
        return isIdentStart(ch) || (ch >= '0' && ch <= '9');
      }
      function skipWsAndComments(pos) {
        while (pos < n) {
          var c = jsText.charAt(pos);
          if (c === ' ' || c === '\\t' || c === '\\r' || c === '\\n') {
            pos++;
          } else if (c === '/' && jsText.charAt(pos + 1) === '/') {
            pos += 2;
            while (pos < n && jsText.charAt(pos) !== '\\n') pos++;
          } else if (c === '/' && jsText.charAt(pos + 1) === '*') {
            pos += 2;
            while (pos < n && !(jsText.charAt(pos) === '*' && jsText.charAt(pos + 1) === '/')) pos++;
            pos += 2;
          } else {
            break;
          }
        }
        return pos;
      }
      function readStringEnd(start) {
        var q = jsText.charAt(start);
        var p = start + 1;
        while (p < n) {
          var ch = jsText.charAt(p);
          if (ch === '\\\\') {
            p += 2;
            continue;
          }
          if (ch === q) return p + 1;
          p++;
        }
        return n;
      }
      function scanTemplate(start) {
        var p = start + 1;
        while (p < n) {
          var ch = jsText.charAt(p);
          if (ch === '\\\\') {
            p += 2;
          } else if (ch === BACKTICK) {
            return p + 1;
          } else if (ch === '$' && jsText.charAt(p + 1) === '{') {
            p += 2;
            p = scanCode(p, true);
          } else {
            p++;
          }
        }
        return n;
      }
      function scanRegexEnd(start) {
        var p = start + 1;
        var inClass = false;
        while (p < n) {
          var ch = jsText.charAt(p);
          if (ch === '\\\\') {
            p += 2;
          } else if (ch === '[' && !inClass) {
            inClass = true;
            p++;
          } else if (ch === ']' && inClass) {
            inClass = false;
            p++;
          } else if (ch === '/' && !inClass) {
            p++;
            while (p < n && isIdentPart(jsText.charAt(p))) p++;
            return p;
          } else if (ch === '\\n' || ch === '\\r') {
            return start + 1;
          } else {
            p++;
          }
        }
        return n;
      }
      function canStartRegex() {
        return prevToken === '' || prevToken === ';' || prevToken === '{' || prevToken === '(' || prevToken === '[' || prevToken === ',' || prevToken === '=' || prevToken === ':' || prevToken === '?' || prevToken === '!' || prevToken === '&' || prevToken === '|' || prevToken === 'return' || prevToken === 'typeof' || prevToken === 'throw';
      }
      function tryRewriteModuleSpecifier(kw, kwStart, afterKw) {
        var p = skipWsAndComments(afterKw);
        if (p >= n) return null;
        var ch = jsText.charAt(p);
        if (ch === '(' && kw === 'import' && prevToken !== '.') {
          var argPos = skipWsAndComments(p + 1);
          var q = jsText.charAt(argPos);
          if (q === "'" || q === '"') {
            var strEnd = readStringEnd(argPos);
            var closePos = skipWsAndComments(strEnd);
            var afterStrCh = jsText.charAt(closePos);
            if (afterStrCh === ')' || afterStrCh === ',') {
              var ref = jsText.slice(argPos + 1, strEnd - 1);
              var resolved = resolveRelativeAsset(jsPath, ref, fileMap);
              if (resolved) {
                return { replaceFrom: argPos, replaceTo: strEnd, replacement: q + toModuleDataUrl(resolved) + q, nextPos: strEnd };
              }
            }
          }
          return null;
        }
        if (prevToken === '.') return null;
        if (!stmtStart) return null;
        if (kw === 'import' && (ch === "'" || ch === '"')) {
          var directEnd = readStringEnd(p);
          var directRef = jsText.slice(p + 1, directEnd - 1);
          var directRes = resolveRelativeAsset(jsPath, directRef, fileMap);
          if (directRes) {
            return { replaceFrom: p, replaceTo: directEnd, replacement: ch + toModuleDataUrl(directRes) + ch, nextPos: directEnd };
          }
          return null;
        }
        var scan = p;
        var braceDepth = 0;
        while (scan < n) {
          scan = skipWsAndComments(scan);
          if (scan >= n) break;
          var sc = jsText.charAt(scan);
          if (sc === '{') { braceDepth++; scan++; continue; }
          if (sc === '}') { if (braceDepth > 0) braceDepth--; scan++; continue; }
          if (sc === ';' && braceDepth === 0) break;
          if ((sc === "'" || sc === '"') && braceDepth === 0) {
            var sEnd = readStringEnd(scan);
            scan = sEnd;
            continue;
          }
          if (isIdentStart(sc)) {
            var idStart = scan;
            while (scan < n && isIdentPart(jsText.charAt(scan))) scan++;
            if (braceDepth === 0 && jsText.slice(idStart, scan) === 'from') {
              var qPos = skipWsAndComments(scan);
              var fq = jsText.charAt(qPos);
              if (fq === "'" || fq === '"') {
                var fqEnd = readStringEnd(qPos);
                var modRef = jsText.slice(qPos + 1, fqEnd - 1);
                var modRes = resolveRelativeAsset(jsPath, modRef, fileMap);
                if (modRes) {
                  return { replaceFrom: qPos, replaceTo: fqEnd, replacement: fq + toModuleDataUrl(modRes) + fq, nextPos: fqEnd };
                }
              }
              break;
            }
            continue;
          }
          scan++;
        }
        return null;
      }
      function scanCode(startPos, stopOnBrace) {
        var i = startPos;
        var depth = 0;
        while (i < n) {
          var c = jsText.charAt(i);
          if (c === '\\n' || c === '\\r') {
            if (prevToken !== '.') stmtStart = true;
            i++;
          } else if (c === ' ' || c === '\\t') {
            i++;
          } else if (c === '/' && jsText.charAt(i + 1) === '/') {
            i += 2;
            while (i < n && jsText.charAt(i) !== '\\n') i++;
            if (prevToken !== '.') stmtStart = true;
          } else if (c === '/' && jsText.charAt(i + 1) === '*') {
            i += 2;
            while (i < n && !(jsText.charAt(i) === '*' && jsText.charAt(i + 1) === '/')) i++;
            i += 2;
          } else if (c === "'" || c === '"') {
            i = readStringEnd(i);
            prevToken = 'str';
            stmtStart = false;
          } else if (c === BACKTICK) {
            i = scanTemplate(i);
            prevToken = 'str';
            stmtStart = false;
          } else if (c === '/' && canStartRegex()) {
            i = scanRegexEnd(i);
            prevToken = 're';
            stmtStart = false;
          } else if (isIdentStart(c)) {
            var kwStart = i;
            while (i < n && isIdentPart(jsText.charAt(i))) i++;
            var ident = jsText.slice(kwStart, i);
            if (ident === 'import' || ident === 'export') {
              var rw = tryRewriteModuleSpecifier(ident, kwStart, i);
              if (rw) {
                out.push(jsText.slice(lastEmit, rw.replaceFrom), rw.replacement);
                lastEmit = rw.replaceTo;
                i = rw.nextPos;
                prevToken = 'str';
                stmtStart = false;
                continue;
              }
            }
            prevToken = ident;
            stmtStart = false;
          } else {
            if (c === '{') {
              if (stopOnBrace) depth++;
              stmtStart = true;
            } else if (c === '}') {
              if (stopOnBrace) {
                if (depth === 0) return i + 1;
                depth--;
              }
              stmtStart = true;
            } else if (c === ';') {
              stmtStart = true;
            } else {
              stmtStart = false;
            }
            prevToken = c;
            i++;
          }
        }
        return i;
      }
      scanCode(0, false);
      if (lastEmit === 0) return jsText;
      out.push(jsText.slice(lastEmit));
      return out.join('');
    }
    function readHtmlAttr(attrs, name) {
      var re = new RegExp('(?:^|\\\\s)' + name + '\\\\s*=\\\\s*(?:"([^"]*)"|\\'([^\\']*)\\'|([^\\\\s>]+))', 'i');
      var m = re.exec(attrs);
      return m ? (m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3])) : null;
    }
    function composeSrcdocHtml(entryHtml) {
      var fileMap = buildNormalizedFileMap();
      var moduleMemo = new Map();
      var html = entryHtml.replace(/<link\\b([^>]*)>/gi, function (full, attrs) {
        var rel = readHtmlAttr(attrs, 'rel');
        if (!rel || !/\\bstylesheet\\b/i.test(rel)) return full;
        var href = readHtmlAttr(attrs, 'href');
        var resolved = href ? resolveRelativeAsset('index.html', href, fileMap) : null;
        if (!resolved) return full;
        var seen = new Set([resolved]);
        var css = inlineCssImports(fileMap.get(resolved), resolved, fileMap, 0, seen);
        return '<style data-vivari-inline-path="' + resolved.replace(/"/g, '&quot;') + '">' + css.replace(/<\\/style/gi, '<\\\\/style') + '</style>';
      });
      html = html.replace(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi, function (full, attrs, inlineBody) {
        var src = readHtmlAttr(attrs, 'src');
        if (src) {
          var resolved = resolveRelativeAsset('index.html', src, fileMap);
          if (!resolved) return full;
          var cleanedAttrs = attrs.replace(/\\s+src\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)/gi, '');
          var isExternalModule = /\\btype\\s*=\\s*(?:"module"|'module'|module(?:\\s|$))/i.test(cleanedAttrs);
          var js = fileMap.get(resolved);
          if (isExternalModule) {
            js = bundleModuleScript(js, resolved, fileMap, new Set([resolved]), moduleMemo);
          }
          return '<script' + cleanedAttrs + '>' + js.replace(/<\\/script/gi, '<\\\\/script') + '</scr' + 'ipt>';
        }
        var isInlineModule = /\\btype\\s*=\\s*(?:"module"|'module'|module(?:\\s|$))/i.test(attrs);
        if (isInlineModule && inlineBody && /\\S/.test(inlineBody)) {
          var bundledInline = bundleModuleScript(inlineBody, 'index.html', fileMap, new Set(['index.html']), moduleMemo);
          if (bundledInline !== inlineBody) {
            return '<script' + attrs + '>' + bundledInline.replace(/<\\/script/gi, '<\\\\/script') + '</scr' + 'ipt>';
          }
        }
        return full;
      });
      return html;
    }
    function renderPreviewDom() {
      var entryHtml = files.get('index.html');
      if (typeof entryHtml !== 'string') entryHtml = files.get('/index.html');
      var hasDoc = typeof document === 'object' && document !== null && typeof document.querySelector === 'function';
      if (typeof entryHtml !== 'string') {
        previewRendered = false;
        if (previewFrame) {
          previewFrame.srcdoc = '';
          if (typeof previewFrame.remove === 'function') {
            previewFrame.remove();
          } else if (previewFrame.parentNode && typeof previewFrame.parentNode.removeChild === 'function') {
            previewFrame.parentNode.removeChild(previewFrame);
          }
          previewFrame = null;
        }
        if (hasDoc) {
          var idleStatusEl = document.querySelector('[data-vivari-runtime-status]');
          if (idleStatusEl) idleStatusEl.textContent = 'Runtime status: idle.';
        }
        return;
      }
      if (!hasDoc) {
        previewRendered = true;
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
      if (previewFrame) {
        previewFrame.srcdoc = composeSrcdocHtml(entryHtml);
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
            url: previewRendered ? ((self.location && self.location.origin ? self.location.origin : '') + '/embed/') : null,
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

  var CONFIG_MAX_BYTES = 65536;

  function isCanonicalHttpOrigin(origin) {
    if (typeof origin !== 'string' || origin.length === 0 || origin.length > 256) return false;
    try {
      var parsed = new URL(origin);
      return (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.origin === origin
      );
    } catch {
      return false;
    }
  }

  function cancelConfigBody(res) {
    if (res && res.body && typeof res.body.cancel === 'function') {
      return res.body.cancel().catch(function () {});
    }
    return Promise.resolve();
  }

  function hasUnsafeConfigValue(root) {
    var stack = [{ value: root, depth: 0 }];
    var seen = [];
    while (stack.length > 0) {
      var item = stack.pop();
      if (item.depth > 64) return true;
      var val = item.value;
      if (!val || typeof val !== 'object') continue;
      if (seen.indexOf(val) !== -1) continue;
      seen.push(val);
      if (Array.isArray(val)) {
        for (var i = 0; i < val.length; i += 1) {
          stack.push({ value: val[i], depth: item.depth + 1 });
        }
        continue;
      }
      var keys = Object.getOwnPropertyNames(val);
      for (var k = 0; k < keys.length; k += 1) {
        var key = keys[k];
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
        stack.push({ value: val[key], depth: item.depth + 1 });
      }
    }
    return false;
  }

  function parseSafeConfigJson(raw) {
    var parsed = JSON.parse(raw);
    return hasUnsafeConfigValue(parsed) ? null : parsed;
  }

  function readBoundedConfigJson(res) {
    var rawLen = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
    if (rawLen !== null) {
      var trimmedLen = rawLen.trim();
      if (!/^[0-9]+$/.test(trimmedLen)) {
        return cancelConfigBody(res).then(function () { return null; });
      }
      var declared = Number(trimmedLen);
      if (!Number.isSafeInteger(declared) || declared > CONFIG_MAX_BYTES) {
        return cancelConfigBody(res).then(function () { return null; });
      }
    }
    if (res.body && typeof res.body.getReader === 'function' && typeof TextDecoder === 'function') {
      var reader = res.body.getReader();
      var decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      var total = 0;
      var parts = [];
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) {
            parts.push(decoder.decode());
            return parseSafeConfigJson(parts.join(''));
          }
          if (step.value) {
            total += step.value.byteLength;
            if (total > CONFIG_MAX_BYTES) {
              return reader.cancel().catch(function () {}).then(function () { return null; });
            }
            parts.push(decoder.decode(step.value, { stream: true }));
          }
          return pump();
        });
      }
      return pump().catch(function () {
        return reader.cancel().catch(function () {}).then(function () { return null; });
      }).finally(function () {
        reader.releaseLock();
      });
    }
    if (typeof res.text === 'function') {
      return res.text().then(function (text) {
        if (typeof text !== 'string' || text.length > CONFIG_MAX_BYTES) return null;
        return parseSafeConfigJson(text);
      }).catch(function () { return null; });
    }
    if (typeof res.json === 'function') {
      return res.json().then(function (val) {
        return hasUnsafeConfigValue(val) ? null : val;
      }).catch(function () { return null; });
    }
    return Promise.resolve(null);
  }

  var configSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(10000)
    : undefined;
  fetch(CONFIG_URL, { credentials: 'omit', cache: 'no-store', redirect: 'manual', signal: configSignal })
    .then(function (res) {
      if (
        !res ||
        String(res.type) === 'opaqueredirect' ||
        res.ok === false ||
        (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))
      ) {
        return cancelConfigBody(res).then(function () { return null; });
      }
      return readBoundedConfigJson(res);
    })
    .then(function (config) {
      if (!config || typeof config !== 'object' || config.protocol !== PROTOCOL || !Array.isArray(config.allowedParentOrigins)) return [];
      return config.allowedParentOrigins.filter(isCanonicalHttpOrigin);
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
