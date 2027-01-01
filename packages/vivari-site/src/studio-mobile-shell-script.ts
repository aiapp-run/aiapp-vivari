export const STUDIO_MOBILE_SHELL_SCRIPT_PATH = '/studio-mobile-shell.js';

export const STUDIO_MOBILE_PANELS = Object.freeze(['files', 'editor', 'preview', 'console'] as const);
export type StudioMobilePanel = (typeof STUDIO_MOBILE_PANELS)[number];

const STUDIO_MOBILE_SHELL_SCRIPT = `(() => {
  const VALID_PANELS = ['files', 'editor', 'preview', 'console'];
  const STORAGE_KEY = 'vivari_mobile_panel';
  const TOGGLE_LABELS = {
    files: { panelId: 'explorer', buttonLabel: 'Toggle Sidebar' },
    console: { panelId: 'terminal', buttonLabel: 'Toggle Panel' },
    preview: { panelId: 'preview', buttonLabel: 'Toggle Preview' },
  };
  const EMPTY_RUN_BANNER_ATTR = 'data-vivari-empty-run-banner';
  const SHELL_RUN_BTN_ATTR = 'data-vivari-shell-run-btn';
  const PANE_TOGGLE_BOUND_ATTR = 'data-vivari-pane-toggle-bound';
  let isInternalToggleClick = false;

  const isMobileViewport = () => {
    if (typeof window.innerWidth === 'number' && window.innerWidth > 0) {
      return window.innerWidth <= 768;
    }
    try {
      if (typeof window.matchMedia === 'function') {
        return Boolean(window.matchMedia('(max-width: 768px)').matches);
      }
    } catch {
      // ignore matchMedia failures in minimal environments
    }
    return false;
  };

  const isValidPanel = (value) => typeof value === 'string' && VALID_PANELS.includes(value);

  const readStoredPanel = () => {
    try {
      const saved = window.sessionStorage?.getItem(STORAGE_KEY);
      if (isValidPanel(saved)) return saved;
    } catch {
      // sessionStorage may be unavailable in restricted contexts
    }
    return 'editor';
  };

  const writeStoredPanel = (panel) => {
    try {
      window.sessionStorage?.setItem(STORAGE_KEY, panel);
    } catch {
      // ignore storage quota or privacy-mode errors
    }
  };

  const isWorkspaceOpen = () => {
    const hasWorkspace =
      document.getElementById('center') !== null || document.getElementById('editor') !== null;
    if (!hasWorkspace) return false;
    const homeOverlay = document.querySelector('#root > div > div.absolute.inset-0.z-40');
    return homeOverlay === null;
  };

  const ensureStudioPanelMounted = (panel) => {
    const spec = TOGGLE_LABELS[panel];
    if (!spec) return;
    if (document.getElementById(spec.panelId) !== null) return;
    const toggleButton = document.querySelector('button[aria-label="' + spec.buttonLabel + '"]');
    if (toggleButton && toggleButton.getAttribute('aria-pressed') === 'false') {
      isInternalToggleClick = true;
      try {
        toggleButton.click();
      } finally {
        isInternalToggleClick = false;
      }
    }
  };

  const notifyLayoutResize = () => {
    const fire = () => {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch {
        // ignore synthetic resize dispatch failures
      }
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(fire);
    } else {
      fire();
    }
    if (typeof window.setTimeout === 'function') {
      window.setTimeout(fire, 60);
    }
  };

  const start = () => {
    const nav = document.getElementById('vivari-mobile-panel-switcher');
    if (!nav) return;
    const tabs = Array.from(nav.querySelectorAll('[data-vivari-panel-tab]'));
    if (tabs.length === 0) return;

    let activePanel = readStoredPanel();

    const syncTabAttributes = () => {
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i];
        const panel = tab.getAttribute('data-vivari-panel-tab');
        const selected = panel === activePanel;
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.setAttribute('tabindex', selected ? '0' : '-1');
      }
    };

    const isZhLang = () =>
      String((document.documentElement && document.documentElement.lang) || '').toLowerCase().startsWith('zh');

    const setTitleExpanded = (titleEl, expanded) => {
      if (!titleEl) return;
      const val = expanded ? 'true' : 'false';
      titleEl.setAttribute('data-vivari-title-expanded', val);
      titleEl.setAttribute('aria-expanded', val);
      if (titleEl.parentElement && typeof titleEl.parentElement.setAttribute === 'function') {
        titleEl.parentElement.setAttribute('data-vivari-title-expanded', val);
      }
    };

    const syncProjectTitle = (workspaceOpen) => {
      if (typeof document.querySelector !== 'function') return;
      const titleEl =
        document.querySelector('#root > div > div.h-10.border-b > div.truncate') ||
        document.querySelector('#root > div > div.h-10.border-b > div.flex-1');
      if (!titleEl) return;
      const fullTitle = String(titleEl.textContent || '').trim();
      if (fullTitle.length > 0) {
        if (titleEl.getAttribute('title') !== fullTitle) {
          titleEl.setAttribute('title', fullTitle);
        }
        const label = isZhLang()
          ? '项目名称：' + fullTitle + '（点击展开或收起完整名称）'
          : 'Project name: ' + fullTitle + ' (activate to expand or collapse full title)';
        if (titleEl.getAttribute('aria-label') !== label) {
          titleEl.setAttribute('aria-label', label);
        }
      }
      if (titleEl.getAttribute('data-vivari-project-title') !== 'true') {
        titleEl.setAttribute('data-vivari-project-title', 'true');
      }
      if (titleEl.getAttribute('role') !== 'button') {
        titleEl.setAttribute('role', 'button');
      }
      if (titleEl.getAttribute('tabindex') !== '0') {
        titleEl.setAttribute('tabindex', '0');
      }
      if (!workspaceOpen) {
        setTitleExpanded(titleEl, false);
      } else if (titleEl.getAttribute('aria-expanded') === null) {
        setTitleExpanded(titleEl, false);
      }
      if (titleEl.getAttribute('data-vivari-title-bound') !== 'true' && typeof titleEl.addEventListener === 'function') {
        titleEl.setAttribute('data-vivari-title-bound', 'true');
        const toggleTitle = () => {
          const next = titleEl.getAttribute('data-vivari-title-expanded') !== 'true';
          setTitleExpanded(titleEl, next);
          notifyLayoutResize();
        };
        titleEl.addEventListener('click', toggleTitle);
        titleEl.addEventListener('keydown', (event) => {
          const key = event && typeof event.key === 'string' ? event.key : '';
          if (key === 'Enter' || key === ' ') {
            event.preventDefault?.();
            toggleTitle();
          } else if (key === 'Escape' && titleEl.getAttribute('data-vivari-title-expanded') === 'true') {
            event.preventDefault?.();
            setTitleExpanded(titleEl, false);
            notifyLayoutResize();
          }
        });
      }
    };

    const TEMPLATE_BODY_ATTR = 'data-vivari-template-dialog-body';
    const TEMPLATE_DIALOG_ATTR = 'data-vivari-template-dialog';
    const TEMPLATE_PATCHED_ATTR = 'data-vivari-dialog-patched';
    const TEMPLATE_EVENTS_ATTR = 'data-vivari-dialog-events-bound';
    const dialogStateMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    const portalObserverMap = typeof WeakMap === 'function' ? new WeakMap() : null;

    const getDialogState = (dialog) => {
      if (dialogStateMap) {
        let state = dialogStateMap.get(dialog);
        if (!state) {
          state = { hadForm: false, lastTemplateSig: '', lastErrorSig: '' };
          dialogStateMap.set(dialog, state);
        }
        return state;
      }
      if (!dialog._vivariTemplateState) {
        dialog._vivariTemplateState = { hadForm: false, lastTemplateSig: '', lastErrorSig: '' };
      }
      return dialog._vivariTemplateState;
    };

    const isDialogChromeChild = (node) => {
      if (!node || typeof node.getAttribute !== 'function') return false;
      const slot = node.getAttribute('data-slot');
      return (
        slot === 'dialog-header' ||
        slot === 'dialog-footer' ||
        slot === 'dialog-close' ||
        node.getAttribute(TEMPLATE_BODY_ATTR) === 'true'
      );
    };

    const getScrollBehavior = () => {
      try {
        if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          return 'auto';
        }
      } catch {
        // ignore matchMedia failures in minimal environments
      }
      return 'smooth';
    };

    const scrollTargetIntoView = (el) => {
      if (!el || typeof el.scrollIntoView !== 'function') return;
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: getScrollBehavior() });
      } catch {
        el.scrollIntoView({ block: 'nearest' });
      }
    };

    const scheduleFrame = (fn) => {
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(fn);
      } else {
        fn();
      }
    };

    const findFieldContainer = (el) => {
      if (!el) return null;
      if (typeof el.closest === 'function') {
        const label = el.closest('label');
        if (label) return label;
      }
      let cur = el.parentElement || el.parentNode || null;
      while (cur) {
        if (String(cur.tagName || '').toLowerCase() === 'label') return cur;
        cur = cur.parentElement || cur.parentNode || null;
      }
      return el;
    };

    const findTemplateFormSection = (container) => {
      if (!container) return null;
      const children = Array.from(container.children || []);
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child && typeof child.querySelector === 'function' && child.querySelector('input')) {
          return child;
        }
      }
      if (typeof container.querySelector === 'function') {
        const input = container.querySelector('input');
        if (input) {
          return findFieldContainer(input);
        }
      }
      return null;
    };

    const findValidationErrorTarget = (container) => {
      if (!container || typeof container.querySelector !== 'function') return null;
      const errCandidates =
        typeof container.querySelectorAll === 'function'
          ? Array.from(container.querySelectorAll('.text-destructive, [role="alert"], [data-vivari-error="true"]'))
          : [container.querySelector('.text-destructive, [role="alert"], [data-vivari-error="true"]')].filter(Boolean);
      for (let i = 0; i < errCandidates.length; i += 1) {
        const el = errCandidates[i];
        const text = String((el && el.textContent) || '').trim();
        if (text.length > 0) {
          return { errorEl: el, fieldEl: findFieldContainer(el), text };
        }
      }
      const invalidInput = container.querySelector('[aria-invalid="true"]');
      if (invalidInput) {
        const fieldEl = findFieldContainer(invalidInput);
        const siblingErr =
          fieldEl && typeof fieldEl.querySelector === 'function'
            ? fieldEl.querySelector('.text-destructive, [role="alert"]')
            : null;
        const text = String((siblingErr && siblingErr.textContent) || 'invalid').trim();
        return { errorEl: siblingErr || invalidInput, fieldEl: fieldEl || invalidInput, text };
      }
      return null;
    };

    const revealTemplateErrorOrField = (container, forceScroll) => {
      const target = findValidationErrorTarget(container);
      if (target) {
        scheduleFrame(() => {
          const fieldEl = target.fieldEl;
          const errorEl = target.errorEl;
          const bodyHeight = typeof container.clientHeight === 'number' ? container.clientHeight : 0;
          const fieldHeight = fieldEl && typeof fieldEl.offsetHeight === 'number' ? fieldEl.offsetHeight : 0;
          const fieldContainsError =
            fieldEl && errorEl && (fieldEl === errorEl || (typeof fieldEl.contains === 'function' && fieldEl.contains(errorEl)));
          if (fieldEl && (!bodyHeight || !fieldHeight || fieldHeight <= bodyHeight)) {
            scrollTargetIntoView(fieldEl);
            if (errorEl && !fieldContainsError) {
              scrollTargetIntoView(errorEl);
            }
          } else if (errorEl) {
            scrollTargetIntoView(errorEl);
          }
        });
        return true;
      }
      if (!forceScroll) return false;
      const formSection = findTemplateFormSection(container);
      if (!formSection) return false;
      scheduleFrame(() => {
        const firstLabel =
          typeof formSection.querySelector === 'function' ? formSection.querySelector('label') : null;
        const bodyHeight = typeof container.clientHeight === 'number' ? container.clientHeight : 0;
        const formHeight = typeof formSection.offsetHeight === 'number' ? formSection.offsetHeight : 0;
        if (bodyHeight > 0 && formHeight > bodyHeight && firstLabel) {
          scrollTargetIntoView(firstLabel);
        } else {
          scrollTargetIntoView(formSection);
        }
      });
      return true;
    };

    const ensureTemplateDialogBody = (dialog) => {
      const directChildren = Array.from(dialog.children || []);
      let bodyEl = null;
      let footerEl = null;
      for (let i = 0; i < directChildren.length; i += 1) {
        const child = directChildren[i];
        if (!child || typeof child.getAttribute !== 'function') continue;
        if (child.getAttribute(TEMPLATE_BODY_ATTR) === 'true') {
          bodyEl = child;
        } else if (child.getAttribute('data-slot') === 'dialog-footer') {
          footerEl = child;
        }
      }
      if (!bodyEl && typeof document.createElement === 'function' && typeof dialog.insertBefore === 'function') {
        bodyEl = document.createElement('div');
        bodyEl.setAttribute(TEMPLATE_BODY_ATTR, 'true');
        const origRemoveChild = typeof dialog.removeChild === 'function' ? dialog.removeChild.bind(dialog) : null;
        const origInsertBefore = typeof dialog.insertBefore === 'function' ? dialog.insertBefore.bind(dialog) : null;
        const origAppendChild = typeof dialog.appendChild === 'function' ? dialog.appendChild.bind(dialog) : null;

        if (footerEl && origInsertBefore) {
          origInsertBefore(bodyEl, footerEl);
        } else if (origAppendChild) {
          origAppendChild(bodyEl);
        }

        if (origRemoveChild && origInsertBefore && dialog.getAttribute(TEMPLATE_PATCHED_ATTR) !== 'true') {
          dialog.setAttribute(TEMPLATE_PATCHED_ATTR, 'true');
          dialog.removeChild = (child) => {
            if (child && child.parentNode === bodyEl && typeof bodyEl.removeChild === 'function') {
              return bodyEl.removeChild(child);
            }
            return origRemoveChild(child);
          };
          dialog.insertBefore = (newNode, refNode) => {
            if (refNode && refNode.parentNode === bodyEl && typeof bodyEl.insertBefore === 'function') {
              return bodyEl.insertBefore(newNode, refNode);
            }
            if (
              refNode &&
              typeof refNode.getAttribute === 'function' &&
              refNode.getAttribute('data-slot') === 'dialog-footer' &&
              !isDialogChromeChild(newNode) &&
              typeof bodyEl.appendChild === 'function'
            ) {
              return bodyEl.appendChild(newNode);
            }
            return origInsertBefore(newNode, refNode);
          };
          if (origAppendChild) {
            dialog.appendChild = (newNode) => {
              if (
                !isDialogChromeChild(newNode) &&
                footerEl &&
                footerEl.parentNode === dialog &&
                typeof bodyEl.appendChild === 'function'
              ) {
                return bodyEl.appendChild(newNode);
              }
              return origAppendChild(newNode);
            };
          }
        }
      }

      if (bodyEl && typeof bodyEl.appendChild === 'function') {
        const currentChildren = Array.from(dialog.children || []);
        for (let i = 0; i < currentChildren.length; i += 1) {
          const child = currentChildren[i];
          if (!isDialogChromeChild(child)) {
            bodyEl.appendChild(child);
          }
        }
      }

      return bodyEl || dialog;
    };

    const syncTemplateDialog = (dialog) => {
      if (!dialog || typeof dialog.querySelector !== 'function') return;
      if (!dialog.querySelector('[data-slot="tabs-list"].flex-wrap')) return;
      if (typeof dialog.setAttribute === 'function' && dialog.getAttribute(TEMPLATE_DIALOG_ATTR) !== 'true') {
        dialog.setAttribute(TEMPLATE_DIALOG_ATTR, 'true');
      }
      const bodyEl = ensureTemplateDialogBody(dialog);
      const state = getDialogState(dialog);

      if (
        typeof dialog.getAttribute === 'function' &&
        typeof dialog.addEventListener === 'function' &&
        dialog.getAttribute(TEMPLATE_EVENTS_ATTR) !== 'true'
      ) {
        dialog.setAttribute(TEMPLATE_EVENTS_ATTR, 'true');
        dialog.addEventListener('click', (event) => {
          const rawTarget = event && event.target ? event.target : null;
          if (!rawTarget || typeof rawTarget.closest !== 'function') return;
          const templateBtn = rawTarget.closest('div.grid.grid-cols-2 > button');
          if (templateBtn) {
            state.lastErrorSig = '';
            scheduleFrame(() => {
              const latestBody = ensureTemplateDialogBody(dialog);
              revealTemplateErrorOrField(latestBody, true);
            });
          }
        });
      }

      const formSection = findTemplateFormSection(bodyEl);
      const hasForm = formSection !== null;
      const formHeader =
        formSection && typeof formSection.querySelector === 'function'
          ? formSection.querySelector('.font-medium')
          : null;
      const templateSig = formHeader ? String(formHeader.textContent || '').trim() : '';

      const errTarget = findValidationErrorTarget(bodyEl);
      const invalidInput =
        typeof bodyEl.querySelector === 'function' ? bodyEl.querySelector('[aria-invalid="true"]') : null;
      const errorSig = errTarget
        ? errTarget.text + '|' + String((invalidInput && invalidInput.value) || '')
        : '';

      if (errorSig && errorSig !== state.lastErrorSig) {
        state.lastErrorSig = errorSig;
        state.hadForm = hasForm;
        state.lastTemplateSig = templateSig;
        revealTemplateErrorOrField(bodyEl, false);
        return;
      }
      if (!errorSig) {
        state.lastErrorSig = '';
      }

      if (hasForm && (!state.hadForm || (templateSig && templateSig !== state.lastTemplateSig))) {
        state.hadForm = true;
        state.lastTemplateSig = templateSig;
        revealTemplateErrorOrField(bodyEl, true);
      } else {
        state.hadForm = hasForm;
        state.lastTemplateSig = templateSig;
      }
    };

    const syncTemplateDialogs = () => {
      if (typeof document.querySelectorAll !== 'function') return;
      const dialogs = Array.from(document.querySelectorAll('[data-slot="dialog-content"]'));
      for (let i = 0; i < dialogs.length; i += 1) {
        syncTemplateDialog(dialogs[i]);
      }
    };

    const isShellOwnedBodyChild = (node) => {
      if (!node || typeof node.getAttribute !== 'function') return true;
      const id = node.getAttribute('id') || '';
      if (id === 'root' || id === 'vivari-mobile-panel-switcher') return true;
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'footer' || tag === 'nav' || tag === 'script' || tag === 'style' || tag === 'h1') return true;
      return false;
    };

    const watchPortalNode = (node) => {
      if (typeof MutationObserver !== 'function' || !node || isShellOwnedBodyChild(node)) return;
      if (portalObserverMap && portalObserverMap.has(node)) return;
      const portalObs = new MutationObserver(() => {
        syncTemplateDialogs();
      });
      portalObs.observe(node, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-invalid'],
      });
      if (portalObserverMap) {
        portalObserverMap.set(node, portalObs);
      }
    };

    const unwatchPortalNode = (node) => {
      if (!portalObserverMap || !node) return;
      const portalObs = portalObserverMap.get(node);
      if (portalObs && typeof portalObs.disconnect === 'function') {
        portalObs.disconnect();
        portalObserverMap.delete(node);
      }
    };

    const readHostTextExcludingShellBanners = (node) => {
      if (!node) return '';
      const rawChildren = node.childNodes || node.children || [];
      const children = Array.from(rawChildren);
      if (children.length === 0) {
        return String(node.textContent || '');
      }
      let out = '';
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (!child) continue;
        if (typeof child.getAttribute === 'function' && child.getAttribute(EMPTY_RUN_BANNER_ATTR)) {
          continue;
        }
        if (child.nodeType === 3) {
          out += String(child.textContent || '');
        } else {
          out += ' ' + readHostTextExcludingShellBanners(child);
        }
      }
      return out.trim();
    };

    const isDisabledButton = (btn) => {
      if (!btn) return true;
      if (btn.disabled === true) return true;
      if (typeof btn.getAttribute === 'function') {
        if (btn.getAttribute('disabled') !== null) return true;
        if (btn.getAttribute('aria-disabled') === 'true') return true;
      }
      return false;
    };

    const findNativeRunButton = () => {
      if (typeof document.querySelectorAll !== 'function') return null;
      const topbar =
        (typeof document.querySelector === 'function' && document.querySelector('#root > div > div.h-10.border-b')) ||
        null;
      const scope = topbar || document;
      const candidates =
        typeof scope.querySelectorAll === 'function' ? Array.from(scope.querySelectorAll('button')) : [];
      for (let i = 0; i < candidates.length; i += 1) {
        const btn = candidates[i];
        if (!btn || typeof btn.getAttribute !== 'function') continue;
        if (btn.getAttribute(SHELL_RUN_BTN_ATTR) === 'true') continue;
        const aria = String(btn.getAttribute('aria-label') || '').trim().toLowerCase();
        const title = String(btn.getAttribute('title') || '').trim().toLowerCase();
        const text = String(btn.textContent || '').trim().toLowerCase();
        if (
          aria === 'run' ||
          aria === 'run project' ||
          title === 'run' ||
          title === 'run project' ||
          text === 'run' ||
          text === 'run project'
        ) {
          return btn;
        }
      }
      return null;
    };

    const hasActiveProject = () => {
      if (typeof document.querySelector === 'function') {
        const titleEl =
          document.querySelector('#root > div > div.h-10.border-b > div.truncate') ||
          document.querySelector('#root > div > div.h-10.border-b > div.flex-1');
        if (titleEl) {
          const txt = String(titleEl.textContent || '').trim().toLowerCase();
          if (!txt || txt === 'a real dev server, in your browser') return false;
        }
      }
      const explorer = document.getElementById('explorer');
      if (explorer) {
        const expText = readHostTextExcludingShellBanners(explorer);
        if (/no folder open\\./i.test(expText)) return false;
      }
      return true;
    };

    const resolveRunCapability = (workspaceOpen) => {
      if (!workspaceOpen) return { available: false, button: null };
      const nativeBtn = findNativeRunButton();
      if (nativeBtn) {
        return { available: !isDisabledButton(nativeBtn), button: nativeBtn };
      }
      return { available: hasActiveProject(), button: null };
    };

    const isRunInProgress = (previewHost) => {
      if (previewHost) {
        if (typeof previewHost.querySelector === 'function' && previewHost.querySelector('.animate-spin')) {
          return true;
        }
        const txt = readHostTextExcludingShellBanners(previewHost);
        if (/dev server binds a port|installing dependencies|restoring dependencies|starting dev server/i.test(txt)) {
          return true;
        }
      }
      if (typeof document.querySelector === 'function') {
        const statusBar = document.querySelector('#root > div > div.h-6');
        if (statusBar) {
          const sbTxt = String(statusBar.textContent || '');
          if (/installing dependencies|restoring dependencies|starting dev server/i.test(sbTxt)) {
            return true;
          }
        }
      }
      return false;
    };

    const readCurrentProjectName = () => {
      if (typeof document.querySelector !== 'function') return '';
      const titleEl =
        document.querySelector('#root > div > div.h-10.border-b > div.truncate') ||
        document.querySelector('#root > div > div.h-10.border-b > div.flex-1');
      const name = String((titleEl && titleEl.textContent) || '').trim();
      return name.toLowerCase() === 'a real dev server, in your browser' ? '' : name;
    };

    const readActiveServiceState = () => {
      const ports = new Set();
      const terminalPanel = document.getElementById('terminal');
      const portsTable =
        terminalPanel && typeof terminalPanel.querySelector === 'function'
          ? terminalPanel.querySelector('table')
          : null;
      if (portsTable) {
        const portText = readHostTextExcludingShellBanners(portsTable);
        const matches = portText.matchAll(/\\blocalhost:(\\d{1,5})\\b/g);
        for (const match of matches) {
          const port = Number(match[1]);
          if (port > 0 && port <= 65535) ports.add(port);
        }
      }

      let hasLivePreview = false;
      const previewPanel = document.getElementById('preview');
      const frames =
        previewPanel && typeof previewPanel.querySelectorAll === 'function'
          ? Array.from(previewPanel.querySelectorAll('iframe'))
          : [];
      for (let i = 0; i < frames.length; i += 1) {
        const frame = frames[i];
        const src = String(
          (typeof frame.getAttribute === 'function' && frame.getAttribute('src')) || frame.src || '',
        ).trim();
        if (!src || src === 'about:blank') continue;
        const previewPort = /\\/preview\\/(\\d{1,5})(?:\\/|$)/.exec(src);
        if (previewPort) {
          const port = Number(previewPort[1]);
          if (port > 0 && port <= 65535) ports.add(port);
        }
        hasLivePreview = true;
      }

      return {
        ports: Array.from(ports).sort((a, b) => a - b),
        active: ports.size > 0 || hasLivePreview,
      };
    };

    const formatActiveService = (serviceState, zh) => {
      if (serviceState.ports.length > 0) {
        return serviceState.ports.map((port) => 'localhost:' + port).join(zh ? '、' : ', ');
      }
      return zh ? '预览' : 'the preview';
    };

    const findRunProjectCommandItem = () => {
      if (typeof document.querySelectorAll !== 'function') return null;
      const items = Array.from(document.querySelectorAll('[data-slot="command-item"], [cmdk-item]'));
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item) continue;
        const val = String((typeof item.getAttribute === 'function' && item.getAttribute('data-value')) || '')
          .trim()
          .toLowerCase();
        const text = String(item.textContent || '').trim().toLowerCase();
        if (val === 'run project' || text === 'run project') {
          return item;
        }
      }
      return null;
    };

    const triggerRunProject = () => {
      const cap = resolveRunCapability(isWorkspaceOpen());
      if (!cap.available) return false;
      if (cap.button && typeof cap.button.click === 'function') {
        cap.button.click();
        return true;
      }
      const existingItem = findRunProjectCommandItem();
      if (existingItem && typeof existingItem.click === 'function') {
        existingItem.click();
        return true;
      }
      let dispatched = false;
      const KeyboardEventCtor =
        typeof window.KeyboardEvent === 'function'
          ? window.KeyboardEvent
          : typeof KeyboardEvent === 'function'
            ? KeyboardEvent
            : null;
      try {
        if (KeyboardEventCtor && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(
            new KeyboardEventCtor('keydown', {
              key: 'p',
              code: 'KeyP',
              ctrlKey: true,
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          dispatched = true;
        }
      } catch {
        // fallback below if KeyboardEvent construction fails
      }
      if (!dispatched && typeof Event === 'function' && typeof window.dispatchEvent === 'function') {
        try {
          const ev = new Event('keydown');
          ev.key = 'p';
          ev.code = 'KeyP';
          ev.ctrlKey = true;
          ev.shiftKey = true;
          window.dispatchEvent(ev);
          dispatched = true;
        } catch {
          // ignore synthetic event failures
        }
      }
      if (!dispatched) return false;
      let attempts = 0;
      const maxAttempts = 12;
      const tryClickItem = () => {
        const item = findRunProjectCommandItem();
        if (item && typeof item.click === 'function') {
          item.click();
          return;
        }
        attempts += 1;
        if (attempts >= maxAttempts) return;
        if (typeof window.setTimeout === 'function') {
          window.setTimeout(tryClickItem, 30);
        }
      };
      scheduleFrame(tryClickItem);
      return true;
    };

    const removeEmptyRunBanner = (kind) => {
      if (typeof document.querySelectorAll !== 'function') return;
      const banners = Array.from(document.querySelectorAll('[' + EMPTY_RUN_BANNER_ATTR + '="' + kind + '"]'));
      for (let i = 0; i < banners.length; i += 1) {
        const el = banners[i];
        if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
          el.parentNode.removeChild(el);
        }
      }
    };

    const upsertEmptyRunBanner = (host, kind, mode, messageText, buttonLabel, regionLabel, onActivate) => {
      if (!host || typeof document.createElement !== 'function' || typeof host.appendChild !== 'function') return;
      let existing = null;
      if (typeof document.querySelectorAll === 'function') {
        const all = Array.from(document.querySelectorAll('[' + EMPTY_RUN_BANNER_ATTR + '="' + kind + '"]'));
        for (let i = 0; i < all.length; i += 1) {
          const el = all[i];
          if (el && el.parentNode === host && !existing) {
            existing = el;
          } else if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
            el.parentNode.removeChild(el);
          }
        }
      }
      let banner = existing;
      let msgEl = null;
      let btnEl = null;
      if (!banner) {
        banner = document.createElement('div');
        banner.setAttribute(EMPTY_RUN_BANNER_ATTR, kind);
        banner.setAttribute('data-testid', 'vivari-' + kind + '-empty-run-banner');
        banner.setAttribute('class', 'vivari-empty-run-banner vivari-empty-run-banner--' + kind);
        banner.setAttribute('role', 'region');

        msgEl = document.createElement('span');
        msgEl.setAttribute('class', 'vivari-empty-run-msg');
        banner.appendChild(msgEl);
        host.appendChild(banner);
      } else {
        const children = Array.from(banner.children || []);
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i];
          if (!child || typeof child.getAttribute !== 'function') continue;
          if (child.getAttribute(SHELL_RUN_BTN_ATTR) === 'true') {
            btnEl = child;
          } else {
            msgEl = child;
          }
        }
      }
      if (!msgEl) {
        msgEl = document.createElement('span');
        msgEl.setAttribute('class', 'vivari-empty-run-msg');
        banner.appendChild(msgEl);
      }
      if (buttonLabel && !btnEl) {
        btnEl = document.createElement('button');
        btnEl.setAttribute('type', 'button');
        btnEl.setAttribute('class', 'vivari-empty-run-btn');
        btnEl.setAttribute(SHELL_RUN_BTN_ATTR, 'true');
        btnEl.setAttribute('data-testid', 'vivari-' + kind + '-empty-run-btn');
        if (typeof btnEl.addEventListener === 'function') {
          btnEl.addEventListener('click', (event) => {
            event?.stopPropagation?.();
            const currentMode = banner.getAttribute('data-vivari-run-mode') || mode;
            onActivate(currentMode);
          });
        }
        banner.appendChild(btnEl);
      } else if (!buttonLabel && btnEl && typeof banner.removeChild === 'function') {
        banner.removeChild(btnEl);
        btnEl = null;
      }
      if (banner.getAttribute('aria-label') !== regionLabel) {
        banner.setAttribute('aria-label', regionLabel);
      }
      if (banner.getAttribute('data-vivari-run-mode') !== mode) {
        banner.setAttribute('data-vivari-run-mode', mode);
      }
      if (msgEl && msgEl.textContent !== messageText) {
        msgEl.textContent = messageText;
      }
      if (btnEl && btnEl.textContent !== buttonLabel) {
        btnEl.textContent = buttonLabel;
      }
    };

    const isPreviewIdleEmpty = (previewHost, previewPanel) => {
      if (!previewHost) return false;
      if (isRunInProgress(previewHost)) return false;
      const hostText = readHostTextExcludingShellBanners(previewHost);
      if (/no preview open\\.?/i.test(hostText) || /\\bempty tab\\b/i.test(hostText)) {
        return true;
      }
      const hasNewTabBtn =
        typeof previewHost.querySelectorAll === 'function' &&
        Array.from(previewHost.querySelectorAll('button')).some(
          (btn) =>
            btn &&
            typeof btn.getAttribute === 'function' &&
            btn.getAttribute(SHELL_RUN_BTN_ATTR) !== 'true' &&
            /new browser tab/i.test(String(btn.textContent || '')),
        );
      if (hasNewTabBtn) return true;
      const iframes =
        typeof previewHost.querySelectorAll === 'function' ? Array.from(previewHost.querySelectorAll('iframe')) : [];
      if (iframes.length === 0) return true;
      const hasLiveFrame = iframes.some((frame) => {
        const src = String((typeof frame.getAttribute === 'function' && frame.getAttribute('src')) || frame.src || '').trim();
        return src.length > 0 && src !== 'about:blank';
      });
      if (hasLiveFrame) return false;
      const openExternalBtn =
        previewPanel && typeof previewPanel.querySelector === 'function'
          ? previewPanel.querySelector('button[aria-label="Open in new tab"]')
          : null;
      if (openExternalBtn && !isDisabledButton(openExternalBtn)) {
        return false;
      }
      return true;
    };

    const syncPreviewEmptyRunCta = (open) => {
      const previewPanel = document.getElementById('preview');
      if (!open || !previewPanel) {
        removeEmptyRunBanner('preview');
        return;
      }
      const previewHost = document.getElementById('preview-body') || previewPanel;
      const cap = resolveRunCapability(open);
      if (!cap.available || !isPreviewIdleEmpty(previewHost, previewPanel) || readActiveServiceState().active) {
        removeEmptyRunBanner('preview');
        return;
      }
      const zh = isZhLang();
      upsertEmptyRunBanner(
        previewHost,
        'preview',
        'run',
        zh ? '项目尚未运行，启动后可在此预览' : 'Project is not running yet. Start it to preview here.',
        zh ? '运行项目' : 'Run project',
        zh ? '预览空态运行入口' : 'Run project from empty preview',
        () => {
          if (!readActiveServiceState().active) triggerRunProject();
        },
      );
    };

    const syncDebugEmptyRunCta = (open) => {
      const explorer = document.getElementById('explorer');
      if (!open || !explorer || typeof explorer.querySelector !== 'function') {
        removeEmptyRunBanner('debug');
        return;
      }
      const debugSwitch = explorer.querySelector('button[role="switch"][aria-label="Debug mode"]');
      if (!debugSwitch) {
        removeEmptyRunBanner('debug');
        return;
      }
      const previewHost = document.getElementById('preview-body') || document.getElementById('preview');
      const cap = resolveRunCapability(open);
      if (!cap.available || isRunInProgress(previewHost)) {
        removeEmptyRunBanner('debug');
        return;
      }
      const debugRoot =
        (debugSwitch.parentElement && debugSwitch.parentElement.parentElement) ||
        (debugSwitch.parentNode && debugSwitch.parentNode.parentNode) ||
        explorer;
      const debugEnabled = debugSwitch.getAttribute('aria-checked') === 'true';
      const debugText = readHostTextExcludingShellBanners(debugRoot);
      const isNoTarget = /\\bno target\\b/i.test(debugText);
      if (debugEnabled && !isNoTarget) {
        removeEmptyRunBanner('debug');
        return;
      }
      const zh = isZhLang();
      const serviceState = readActiveServiceState();
      const projectName = readCurrentProjectName();
      const projectLabel = projectName ? (zh ? '项目 ' : 'Project ') + projectName : zh ? '当前项目' : 'The current project';
      const serviceLabel = formatActiveService(serviceState, zh);
      let mode = 'run';
      let msg = '';
      let btnText = zh ? '运行项目' : 'Run project';
      if (serviceState.active && !debugEnabled) {
        mode = 'enable-debug';
        msg = zh
          ? projectLabel + '已打开；检测到运行服务 ' + serviceLabel + '，但调试模式已关闭。开启调试只影响后续启动，不能附加到当前进程。若要命中断点，请先在终端停止服务再运行；停止会中断服务和预览。'
          : projectLabel + ' is open; active service ' + serviceLabel + ' detected, but debug mode is off. Enabling debug only affects future launches and cannot attach to this process. To hit breakpoints, stop the service in Terminal before running again; stopping it interrupts the service and preview.';
        btnText = zh ? '开启调试' : 'Enable debug';
      } else if (serviceState.active) {
        mode = 'active-no-target';
        msg = zh
          ? projectLabel + '已打开；检测到运行服务 ' + serviceLabel + '，但当前实例没有调试目标。请先在终端停止该服务，再运行项目；停止会中断服务和预览。'
          : projectLabel + ' is open with active service ' + serviceLabel + ', but the current process has no debug target. Stop the service in Terminal before running again; stopping it interrupts the service and preview.';
        btnText = '';
      } else if (debugEnabled) {
        mode = 'run';
        msg = zh
          ? '未检测到运行中的项目服务，也没有活动调试目标。运行项目后，Node/Bun 进程可在此暂停。'
          : 'No running project service or active debug target detected. Run the project to attach Node/Bun processes here.';
      } else {
        mode = 'enable-and-run';
        msg = zh
          ? '未检测到运行中的项目服务；开启调试并运行项目后，Node/Bun 进程可在此命中断点。'
          : 'No running project service detected. Turn on debug and run the project to hit breakpoints.';
        btnText = zh ? '开启调试并运行' : 'Enable debug & Run';
      }
      const regionLabel = zh ? '调试状态与运行提示' : 'Debug status and run guidance';
      upsertEmptyRunBanner(debugRoot, 'debug', mode, msg, btnText, regionLabel, (currentMode) => {
        const latestExplorer = document.getElementById('explorer');
        const latestSwitch =
          latestExplorer && typeof latestExplorer.querySelector === 'function'
            ? latestExplorer.querySelector('button[role="switch"][aria-label="Debug mode"]')
            : null;
        const debugIsEnabled = latestSwitch && latestSwitch.getAttribute('aria-checked') === 'true';
        if (currentMode === 'active-no-target') return;
        const toggleOnly = currentMode === 'enable-debug' || readActiveServiceState().active;
        if (!debugIsEnabled && latestSwitch && typeof latestSwitch.click === 'function') latestSwitch.click();
        if (!toggleOnly) triggerRunProject();
      });
    };

    const syncEmptyRunCtas = (open) => {
      syncPreviewEmptyRunCta(open);
      syncDebugEmptyRunCta(open);
    };

    let wasWorkspaceOpen = false;
    let wasMobileViewport = isMobileViewport();
    const lastMounted = {
      explorer: false,
      terminal: false,
      preview: false,
    };

    const bindTopbarPaneToggleSync = () => {
      if (typeof document.querySelector !== 'function') return;
      const entries = Object.entries(TOGGLE_LABELS);
      for (let i = 0; i < entries.length; i += 1) {
        const panel = entries[i][0];
        const spec = entries[i][1];
        const btn = document.querySelector('button[aria-label="' + spec.buttonLabel + '"]');
        if (
          !btn ||
          typeof btn.getAttribute !== 'function' ||
          typeof btn.setAttribute !== 'function' ||
          typeof btn.addEventListener !== 'function'
        ) {
          continue;
        }
        if (btn.getAttribute(PANE_TOGGLE_BOUND_ATTR) === 'true') continue;
        btn.setAttribute(PANE_TOGGLE_BOUND_ATTR, 'true');
        btn.addEventListener('click', () => {
          if (isInternalToggleClick) return;
          if (!isMobileViewport() || !isWorkspaceOpen()) return;
          const wasMounted = lastMounted[spec.panelId];
          scheduleFrame(() => {
            if (!isMobileViewport() || !isWorkspaceOpen()) return;
            const isMountedNow = document.getElementById(spec.panelId) !== null;
            if (!wasMounted && isMountedNow) {
              selectPanel(panel, false);
            } else if (wasMounted && !isMountedNow && activePanel === panel) {
              selectPanel('editor', false);
            }
          });
        });
      }
    };

    const syncWorkspaceState = () => {
      const open = isWorkspaceOpen();
      const mobile = isMobileViewport();
      document.documentElement.dataset.vivariWorkspaceOpen = open ? 'true' : 'false';
      document.documentElement.dataset.vivariSinglePanelMode = open && mobile ? 'true' : 'false';
      if (open && !isValidPanel(document.documentElement.dataset.vivariMobilePanel)) {
        document.documentElement.dataset.vivariMobilePanel = activePanel;
      }
      bindTopbarPaneToggleSync();
      if (open && mobile && (!wasWorkspaceOpen || !wasMobileViewport)) {
        ensureStudioPanelMounted(activePanel);
      }
      const nowMounted = {
        explorer: document.getElementById('explorer') !== null,
        terminal: document.getElementById('terminal') !== null,
        preview: document.getElementById('preview') !== null,
      };
      if (open && mobile && wasWorkspaceOpen && wasMobileViewport && !isInternalToggleClick) {
        if (
          (activePanel === 'files' && lastMounted.explorer && !nowMounted.explorer) ||
          (activePanel === 'console' && lastMounted.terminal && !nowMounted.terminal) ||
          (activePanel === 'preview' && lastMounted.preview && !nowMounted.preview)
        ) {
          activePanel = 'editor';
          document.documentElement.dataset.vivariMobilePanel = 'editor';
          writeStoredPanel('editor');
        }
      }
      lastMounted.explorer = nowMounted.explorer;
      lastMounted.terminal = nowMounted.terminal;
      lastMounted.preview = nowMounted.preview;
      wasWorkspaceOpen = open;
      wasMobileViewport = mobile;
      syncTabAttributes();
      syncProjectTitle(open);
      syncTemplateDialogs();
      syncEmptyRunCtas(open);
    };

    const selectPanel = (panel, focusTab) => {
      if (!isValidPanel(panel)) return;
      activePanel = panel;
      document.documentElement.dataset.vivariMobilePanel = panel;
      writeStoredPanel(panel);
      syncTabAttributes();
      ensureStudioPanelMounted(panel);
      lastMounted.explorer = document.getElementById('explorer') !== null;
      lastMounted.terminal = document.getElementById('terminal') !== null;
      lastMounted.preview = document.getElementById('preview') !== null;
      syncEmptyRunCtas(isWorkspaceOpen());
      if (focusTab) {
        for (let i = 0; i < tabs.length; i += 1) {
          if (tabs[i].getAttribute('data-vivari-panel-tab') === panel) {
            tabs[i].focus();
            break;
          }
        }
      }
      notifyLayoutResize();
    };

    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      tab.addEventListener('click', () => {
        const panel = tab.getAttribute('data-vivari-panel-tab');
        if (isValidPanel(panel)) selectPanel(panel, false);
      });
    }

    nav.addEventListener('keydown', (event) => {
      const key = event && typeof event.key === 'string' ? event.key : '';
      const currentIdx = VALID_PANELS.indexOf(activePanel);
      if (key === 'ArrowRight') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[(currentIdx + 1) % VALID_PANELS.length], true);
      } else if (key === 'ArrowLeft') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[(currentIdx + VALID_PANELS.length - 1) % VALID_PANELS.length], true);
      } else if (key === 'Home') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[0], true);
      } else if (key === 'End') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[VALID_PANELS.length - 1], true);
      }
    });

    document.documentElement.dataset.vivariMobilePanel = activePanel;
    syncWorkspaceState();

    const footerLinks = typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll('footer.vivari-site-footer-pill a[data-vivari-aux-link="true"]'))
      : [];
    for (let i = 0; i < footerLinks.length; i += 1) {
      const link = footerLinks[i];
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }

    const languageToggle = typeof document.querySelector === 'function'
      ? document.querySelector('footer.vivari-site-footer-pill a[data-vivari-language-toggle="true"]')
      : null;
    if (languageToggle && typeof languageToggle.addEventListener === 'function') {
      const footer = document.querySelector('footer.vivari-site-footer-pill');
      const mobileHint = document.querySelector('.vivari-site-mobile-hint');
      const ideLocaleNote = document.querySelector('[data-testid="vivari-ide-locale-note"]');
      const runtimeBoundary = document.querySelector('[data-testid="vivari-runtime-boundary"]');
      const boundaryToggle = document.querySelector('[data-testid="vivari-boundary-toggle"]');
      const copy = {
        en: {
          lang: 'en',
          title: 'Vivari Studio — Browser Full-Stack IDE',
          panelNavLabel: 'Studio panel switcher',
          panels: { files: 'Files', editor: 'Editor', preview: 'Preview', console: 'Console' },
          footerLabel: 'Legal and docs links',
          mobileHint: 'Mobile single-panel view',
          ideNote: 'IDE interface is in English',
          boundary: 'Browser-local: New Project templates, editor, terminal & preview run locally; external npm/Git imports require network',
          compactLabel: 'Local',
          compactTooltip: 'Browser-local: New Project templates, editor, terminal & preview run locally; external npm/Git imports require network',
          auxHint: 'Opens in a new tab without interrupting the active workspace',
          docs: 'Docs',
          terms: 'Terms',
          privacy: 'Privacy',
          switchLabel: '中文',
          switchAriaLabel: 'Switch to Chinese',
        },
        zh: {
          lang: 'zh-CN',
          title: 'Vivari 工作台 — 浏览器全栈 IDE',
          panelNavLabel: '工作台面板切换',
          panels: { files: '文件', editor: '编辑器', preview: '预览', console: '终端' },
          footerLabel: '法律与文档链接',
          mobileHint: '单面板移动视图',
          ideNote: 'IDE 界面为英文',
          boundary: '本地边界：新建项目模板/编辑/终端与预览均在浏览器本地运行；外部 npm/Git 仓库导入需联网',
          compactLabel: '本地 · EN',
          compactTooltip: 'IDE 界面为英文 · 本地边界：新建项目模板/编辑/终端与预览均在浏览器本地运行；外部 npm/Git 仓库导入需联网',
          auxHint: '在新标签页打开，不中断当前工作区',
          docs: '文档',
          terms: '条款',
          privacy: '隐私',
          switchLabel: 'EN',
          switchAriaLabel: '切换到英文',
        },
      };

      const setLocalizedUrl = (href, lang) => {
        const url = new URL(href, window.location.href);
        url.searchParams.set('lang', lang);
        return url.pathname + url.search + url.hash;
      };

      const applyLocale = (locale) => {
        const isZh = locale === 'zh';
        const active = isZh ? copy.zh : copy.en;
        const langTag = active.lang;
        if (document.documentElement) document.documentElement.lang = langTag;
        document.title = active.title;
        nav.setAttribute('aria-label', active.panelNavLabel);
        for (let i = 0; i < tabs.length; i += 1) {
          const panel = tabs[i].getAttribute('data-vivari-panel-tab');
          if (panel && active.panels[panel]) tabs[i].textContent = active.panels[panel];
        }
        if (footer) footer.setAttribute('aria-label', active.footerLabel);
        if (mobileHint) mobileHint.textContent = active.mobileHint;
        if (ideLocaleNote) {
          ideLocaleNote.textContent = active.ideNote;
          ideLocaleNote.hidden = !isZh;
        }
        if (runtimeBoundary) runtimeBoundary.textContent = active.boundary;
        if (boundaryToggle) {
          boundaryToggle.textContent = active.compactLabel;
          boundaryToggle.setAttribute('title', active.compactTooltip);
          boundaryToggle.setAttribute('aria-label', active.compactTooltip);
        }

        for (let i = 0; i < footerLinks.length; i += 1) {
          const link = footerLinks[i];
          const href = link.getAttribute('href');
          if (!href) continue;
          const path = new URL(href, window.location.href).pathname;
          if (path === '/docs') link.textContent = active.docs;
          else if (path === '/terms') link.textContent = active.terms;
          else if (path === '/privacy') link.textContent = active.privacy;
          link.setAttribute('href', setLocalizedUrl(href, langTag));
          link.setAttribute('title', active.auxHint);
        }

        const currentUrl = new URL(window.location.href);
        currentUrl.searchParams.set('lang', langTag);
        const currentPath = currentUrl.pathname + currentUrl.search + currentUrl.hash;
        if (window.history && typeof window.history.replaceState === 'function') {
          window.history.replaceState(window.history.state, '', currentPath);
        }
        const nextLocaleTag = isZh ? 'en' : 'zh-CN';
        languageToggle.setAttribute('href', setLocalizedUrl(currentPath, nextLocaleTag));
        languageToggle.textContent = active.switchLabel;
        languageToggle.setAttribute('aria-label', active.switchAriaLabel);

        try {
          const hostname = window.location.hostname || currentUrl.hostname;
          const domainAttr = hostname.endsWith('.aiapp.run') && hostname !== 'aiapp.run' ? '; Domain=.aiapp.run' : '';
          const secureAttr = window.location.protocol === 'https:' ? '; Secure' : '';
          document.cookie = 'aiapp_locale=' + langTag + '; Path=/; SameSite=Lax; Max-Age=31536000' + domainAttr + secureAttr;
        } catch {
          // Locale still changes in the current workspace if cookies are unavailable.
        }
      };

      languageToggle.addEventListener('click', (event) => {
        if (event && (event.defaultPrevented || (event.button !== undefined && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        const href = languageToggle.getAttribute('href');
        if (!href) return;
        const nextTag = new URL(href, window.location.href).searchParams.get('lang');
        if (nextTag !== 'en' && nextTag !== 'zh' && nextTag !== 'zh-CN') return;
        event?.preventDefault?.();
        applyLocale(nextTag === 'zh' || nextTag === 'zh-CN' ? 'zh' : 'en');
      });
    }

    const boundaryToggle =
      typeof document.querySelector === 'function'
        ? document.querySelector('footer.vivari-site-footer-pill [data-testid="vivari-boundary-toggle"]')
        : null;
    if (boundaryToggle && typeof boundaryToggle.addEventListener === 'function') {
      const setBoundaryExpanded = (expanded) => {
        const val = expanded ? 'true' : 'false';
        document.documentElement.dataset.vivariBoundaryExpanded = val;
        boundaryToggle.setAttribute('aria-expanded', val);
        notifyLayoutResize();
      };
      boundaryToggle.addEventListener('click', () => {
        setBoundaryExpanded(document.documentElement.dataset.vivariBoundaryExpanded !== 'true');
      });
      boundaryToggle.addEventListener('keydown', (event) => {
        const key = event && typeof event.key === 'string' ? event.key : '';
        if (key === 'Escape' && document.documentElement.dataset.vivariBoundaryExpanded === 'true') {
          event.preventDefault?.();
          setBoundaryExpanded(false);
        }
      });
    }

    window.addEventListener('resize', syncWorkspaceState, { passive: true });
    const root = document.getElementById('root');
    if (typeof MutationObserver === 'function' && root) {
      const observer = new MutationObserver(syncWorkspaceState);
      observer.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-pressed', 'aria-checked', 'disabled', 'aria-disabled', 'src'],
      });
    }
    if (typeof MutationObserver === 'function' && document.body) {
      const existingBodyChildren = Array.from(document.body.children || []);
      for (let i = 0; i < existingBodyChildren.length; i += 1) {
        watchPortalNode(existingBodyChildren[i]);
      }
      const bodyObserver = new MutationObserver((mutations) => {
        if (Array.isArray(mutations)) {
          for (let i = 0; i < mutations.length; i += 1) {
            const m = mutations[i];
            const added = Array.from((m && m.addedNodes) || []);
            for (let j = 0; j < added.length; j += 1) {
              watchPortalNode(added[j]);
            }
            const removed = Array.from((m && m.removedNodes) || []);
            for (let j = 0; j < removed.length; j += 1) {
              unwatchPortalNode(removed[j]);
            }
          }
        }
        syncTemplateDialogs();
      });
      bodyObserver.observe(document.body, { childList: true, subtree: false });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
`;

export function buildStudioMobileShellScript(): string {
  return STUDIO_MOBILE_SHELL_SCRIPT;
}
