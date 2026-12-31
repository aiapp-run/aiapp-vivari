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
      toggleButton.click();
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

    const syncWorkspaceState = () => {
      const open = isWorkspaceOpen();
      document.documentElement.dataset.vivariWorkspaceOpen = open ? 'true' : 'false';
      if (open && !isValidPanel(document.documentElement.dataset.vivariMobilePanel)) {
        document.documentElement.dataset.vivariMobilePanel = activePanel;
      }
      syncTabAttributes();
      syncProjectTitle(open);
      syncTemplateDialogs();
    };

    const selectPanel = (panel, focusTab) => {
      if (!isValidPanel(panel)) return;
      activePanel = panel;
      document.documentElement.dataset.vivariMobilePanel = panel;
      writeStoredPanel(panel);
      syncTabAttributes();
      ensureStudioPanelMounted(panel);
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
      observer.observe(root, { childList: true, subtree: true, characterData: true });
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
