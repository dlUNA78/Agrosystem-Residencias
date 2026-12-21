import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, jest } from '@jest/globals';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '../..');

const DANGEROUS_TAGS = new Set(['SCRIPT', 'IMG', 'IFRAME', 'OBJECT', 'EMBED']);

const escapeForSerialization = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const parseAttributes = (attrText = '') => {
  const attrs = {};
  const attrRegex =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRegex.exec(attrText)) !== null) {
    const key = match[1].toLowerCase();
    attrs[key] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
};

const createClassList = (el) => {
  const getSet = () =>
    new Set(
      String(el.attributes.class || '')
        .split(/\s+/)
        .filter(Boolean),
    );
  const saveSet = (set) => {
    el.attributes.class = [...set].join(' ');
  };
  return {
    add: (...names) => {
      const set = getSet();
      names.filter(Boolean).forEach((n) => set.add(n));
      saveSet(set);
    },
    remove: (...names) => {
      const set = getSet();
      names.forEach((n) => set.delete(n));
      saveSet(set);
    },
    toggle: (name, force) => {
      const set = getSet();
      const enable = force !== undefined ? Boolean(force) : !set.has(name);
      if (enable) set.add(name);
      else set.delete(name);
      saveSet(set);
      return enable;
    },
    contains: (name) => getSet().has(name),
  };
};

class MockElement {
  constructor(tagName = 'div') {
    this.tagName = String(tagName).toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.listeners = {};
    this.disabled = false;
    this._text = '';
    this._rawInner = null;
    this.classList = createClassList(this);
    this.click = jest.fn();
    this.focus = jest.fn();
    this.scrollIntoView = jest.fn();
  }

  get className() {
    return this.attributes.class || '';
  }

  set className(val) {
    this.attributes.class = String(val || '');
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this.children = [];
    this._rawInner = null;
    this._text = String(val ?? '');
  }

  get innerHTML() {
    if (this._rawInner !== null) return this._rawInner;
    if (this.children.length === 0) return escapeForSerialization(this._text);
    return this.children.map((c) => c.outerHTML).join('');
  }

  set innerHTML(html) {
    const raw = String(html ?? '');
    this._rawInner = raw;
    this._text = '';
    this.children = parseHtmlFragment(raw);
  }

  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    const attrStr = Object.entries(this.attributes)
      .map(([k, v]) => ` ${k}="${escapeForSerialization(v)}"`)
      .join('');
    return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
  }

  setAttribute(name, value) {
    this.attributes[String(name).toLowerCase()] = String(value);
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(this.attributes, key)
      ? this.attributes[key]
      : null;
  }

  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }

  appendChild(child) {
    this._rawInner = null;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes) {
    this._rawInner = null;
    this._text = '';
    this.children = [...nodes];
  }

  addEventListener(type, fn) {
    this.listeners[type] = this.listeners[type] || [];
    this.listeners[type].push(fn);
  }

  dispatchEvent(event) {
    const list = this.listeners[event.type] || [];
    list.forEach((fn) => fn(event));
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }

  querySelectorAll(selector) {
    const results = [];
    const matchClass = selector.startsWith('.') ? selector.slice(1) : null;
    const visit = (node) => {
      node.children.forEach((child) => {
        if (matchClass && child.classList.contains(matchClass)) {
          results.push(child);
        } else if (!matchClass && child.tagName === selector.toUpperCase()) {
          results.push(child);
        }
        visit(child);
      });
    };
    visit(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

const SELF_CLOSING_TAGS = new Set([
  'img',
  'br',
  'hr',
  'input',
  'circle',
  'path',
]);

const appendParsedElement = (stack, roots, tag, attrText) => {
  const el = new MockElement(tag);
  el.attributes = parseAttributes(attrText);
  if (stack.length > 0) {
    stack[stack.length - 1].children.push(el);
  } else {
    roots.push(el);
  }
  if (
    !SELF_CLOSING_TAGS.has(tag.toLowerCase()) &&
    !attrText.trim().endsWith('/')
  ) {
    stack.push(el);
  }
};

const parseHtmlFragment = (rawHtml) => {
  const roots = [];
  const stack = [];
  const tokenRegex = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/g;
  let match;

  while ((match = tokenRegex.exec(rawHtml)) !== null) {
    const [full, tag, attrText = '', textChunk] = match;
    if (textChunk !== undefined) {
      if (stack.length > 0) stack[stack.length - 1]._text += textChunk;
    } else if (full.startsWith('</')) {
      stack.pop();
    } else {
      appendParsedElement(stack, roots, tag, attrText);
    }
  }
  return roots;
};

const findDangerousNodes = (root) => {
  const hits = [];
  const visit = (node) => {
    node.children.forEach((child) => {
      const eventAttrs = Object.keys(child.attributes).filter((a) =>
        a.startsWith('on'),
      );
      if (DANGEROUS_TAGS.has(child.tagName) || eventAttrs.length > 0) {
        hits.push({
          tag: child.tagName,
          eventAttrs,
        });
      }
      visit(child);
    });
  };
  visit(root);
  return hits;
};

const createHomeMapHarness = async () => {
  const source = await fs.readFile(
    path.join(rootDir, 'public/js/public/home-map.js'),
    'utf8',
  );
  const elements = {
    'hero-search-form': new MockElement('form'),
    'hero-search-input': new MockElement('input'),
    'hero-search-clear': new MockElement('button'),
    'hero-autocomplete-dropdown': new MockElement('div'),
    'hero-autocomplete-list': new MockElement('div'),
    'hero-autocomplete-scope-label': new MockElement('span'),
    'hero-autocomplete-see-all': new MockElement('span'),
    'hero-search-loading': new MockElement('div'),
  };
  elements['hero-autocomplete-dropdown'].classList.add('hidden');

  const docListeners = {};
  const fetchMock = jest.fn();
  const pendingTimers = [];
  const sandbox = {
    URL,
    Event: class FakeEvent {
      constructor(type) {
        this.type = type;
      }
    },
    AbortController: class FakeAbortController {
      constructor() {
        this.signal = {};
      }
      abort() {}
    },
    fetch: fetchMock,
    setTimeout: (fn) => {
      pendingTimers.push(fn);
      return pendingTimers.length;
    },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    window: { scrollY: 0, addEventListener: () => {}, scrollTo: () => {} },
    document: {
      createElement: (tag) => new MockElement(tag),
      getElementById: (id) => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type, fn) => {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
  };

  const wrappedSource = `${source}
;globalThis.__xssTestHooks = {
  sanitizeSuggestionUrl,
  sanitizeMaterialIcon,
  sanitizeBadgeClass,
  buildSuggestionLinkElement,
};`;
  vm.runInNewContext(wrappedSource, sandbox);
  (docListeners.DOMContentLoaded || []).forEach((fn) => fn());

  return {
    source,
    hooks: sandbox.__xssTestHooks,
    elements,
    fetchMock,
    pendingTimers,
  };
};

const createLoadingStatesHarness = async () => {
  const source = await fs.readFile(
    path.join(rootDir, 'public/js/shared/loading-states.js'),
    'utf8',
  );
  const docListeners = {};
  const trackedButtons = [];
  const trackedForms = [];

  class MockButtonElement extends MockElement {
    constructor() {
      super('button');
    }
  }
  class MockFormElement extends MockElement {
    constructor() {
      super('form');
    }
  }

  const sandbox = {
    HTMLButtonElement: MockButtonElement,
    HTMLFormElement: MockFormElement,
    window: {
      addEventListener: () => {},
      requestAnimationFrame: (fn) => fn(),
    },
    document: {
      createElement: (tag) => new MockElement(tag),
      querySelectorAll: (selector) => {
        if (selector === '[data-is-loading-active="true"]') {
          return trackedButtons.filter(
            (b) => b.dataset.isLoadingActive === 'true',
          );
        }
        if (selector === 'form[data-submitting="true"]') {
          return trackedForms.filter((f) => f.dataset.submitting === 'true');
        }
        return [];
      },
      addEventListener: (type, fn) => {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
  };

  vm.runInNewContext(source, sandbox);
  return {
    source,
    api: sandbox.window.AgrosystemLoading,
    MockButtonElement,
    MockFormElement,
    docListeners,
    trackedButtons,
    trackedForms,
  };
};

describe('🛡️ XSS-1 Endurecimiento de sinks innerHTML en cliente', () => {
  it('el arnés mini-DOM detecta etiquetas y atributos XSS inyectados por innerHTML', () => {
    const vulnerableBtn = new MockElement('button');
    vulnerableBtn.innerHTML =
      '<svg></svg><span>"><img src=x onerror=alert(1)></span>';
    expect(findDangerousNodes(vulnerableBtn).length).toBeGreaterThan(0);

    const vulnerableLink = new MockElement('div');
    vulnerableLink.innerHTML = '<a href="javascript:alert(1)">Clic</a>';
    expect(vulnerableLink.querySelector('a').getAttribute('href')).toBe(
      'javascript:alert(1)',
    );
  });

  it('home-map.js sanitiza URLs, iconos, badgeClass y textos sin usar ESM ni inyectar nodos peligrosos', async () => {
    const { source, hooks, elements, fetchMock, pendingTimers } =
      await createHomeMapHarness();

    expect(source).not.toMatch(/^\s*(import|export)\s/m);

    // Validadores puros: payloads peligrosos
    for (const badUrl of [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      'javascript:alert(1)',
      '  JaVaScRiPt:alert(1)',
      '\tjavascript:alert(1)',
      'java\u0000script:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.example/phish',
      '///evil.example/phish',
      '/\\evil.example/phish',
    ]) {
      expect(hooks.sanitizeSuggestionUrl(badUrl)).toBe('#');
    }

    // Validadores puros: casos legítimos (sin doble encoding y URL absoluta normalizada)
    expect(hooks.sanitizeSuggestionUrl('/crops/1')).toBe('/crops/1');
    expect(hooks.sanitizeSuggestionUrl('/lands?search=Michoac%C3%A1n')).toBe(
      '/lands?search=Michoac%C3%A1n',
    );
    expect(hooks.sanitizeSuggestionUrl('http://Example.COM/inifap')).toBe(
      'http://example.com/inifap',
    );
    expect(hooks.sanitizeSuggestionUrl('https://www.gob.mx/inifap')).toBe(
      'https://www.gob.mx/inifap',
    );

    expect(hooks.sanitizeMaterialIcon('pest_control')).toBe('pest_control');
    expect(hooks.sanitizeMaterialIcon('"><img src=x onerror=alert(1)>')).toBe(
      'search',
    );
    expect(hooks.sanitizeBadgeClass('bg-rose-50 " onmouseover="alert(1)')).toBe(
      'bg-secondary text-foreground border-border',
    );

    // Constructor DOM directo con url, icon, title, subtitle, badge y badgeClass maliciosos
    const xssPayload = '"><img src=x onerror=alert(1)>';
    const scriptPayload = '<script>alert(1)</script>';
    const unsafeNode = hooks.buildSuggestionLinkElement(
      {
        url: '  JaVaScRiPt:alert(1)',
        icon: xssPayload,
        title: scriptPayload,
        subtitle: xssPayload,
        badge: xssPayload,
        badgeClass: 'bg-rose-50" onclick="alert(1)',
      },
      0,
    );
    expect(findDangerousNodes(unsafeNode)).toEqual([]);
    expect(unsafeNode.getAttribute('href')).toBe('#');
    expect(unsafeNode.getAttribute('role')).toBe('option');
    expect(unsafeNode.getAttribute('data-index')).toBe('0');
    expect(unsafeNode.getAttribute('onclick')).toBeNull();
    expect(unsafeNode.getAttribute('onerror')).toBeNull();
    expect(unsafeNode.outerHTML).not.toContain('<img');
    expect(unsafeNode.outerHTML).not.toContain('<script');
    expect(unsafeNode.outerHTML).not.toContain('onclick=');
    expect(unsafeNode.outerHTML).toContain(
      '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;',
    );
    expect(unsafeNode.textContent).toContain('search');
    expect(unsafeNode.textContent).toContain(scriptPayload);

    // Flujo real de autocomplete: input -> fetch -> renderSuggestions -> DOM APIs
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        plagues: [
          {
            id: '1"><img src=x onerror=alert(1)>',
            name: scriptPayload,
            scientificName: xssPayload,
            category: 'Insectos',
            riskLabel: xssPayload,
            riskBadgeClass: 'bg-rose-50" onclick="alert(1)',
          },
          {
            id: '2',
            name: 'Gusano cogollero',
            scientificName: 'Spodoptera frugiperda',
            riskLabel: 'Crítico',
            riskBadgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
          },
        ],
      }),
    });

    const input = elements['hero-search-input'];
    const dropdown = elements['hero-autocomplete-dropdown'];
    const list = elements['hero-autocomplete-list'];

    input.value = 'gus';
    input.dispatchEvent({ type: 'input' });
    expect(pendingTimers.length).toBeGreaterThan(0);
    pendingTimers.shift()();
    await new Promise((resolve) => setImmediate(resolve));

    expect(findDangerousNodes(list)).toEqual([]);
    const links = list.querySelectorAll('.autocomplete-item');
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('role')).toBe('option');
    expect(links[0].getAttribute('data-index')).toBe('0');
    expect(links[0].getAttribute('href')).not.toContain('"');
    expect(links[0].getAttribute('href')).not.toContain('<');
    expect(links[0].getAttribute('onclick')).toBeNull();
    expect(links[0].getAttribute('onerror')).toBeNull();
    expect(links[0].outerHTML).not.toContain('<img');
    expect(links[0].outerHTML).not.toContain('<script');
    expect(links[0].outerHTML).not.toContain('onclick=');
    expect(links[0].textContent).toContain(scriptPayload);

    expect(links[1].getAttribute('href')).toBe('/plagues/2');
    expect(links[1].textContent).toContain('pest_control');

    // Navegación por teclado preservada (ArrowDown -> Enter -> Escape)
    input.dispatchEvent({
      type: 'keydown',
      key: 'ArrowDown',
      preventDefault: jest.fn(),
    });
    expect(links[0].classList.contains('bg-secondary')).toBe(true);
    input.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      preventDefault: jest.fn(),
    });
    expect(links[0].click).toHaveBeenCalledTimes(1);
    input.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault: jest.fn(),
    });
    expect(dropdown.classList.contains('hidden')).toBe(true);
  });

  it('loading-states.js escapa label vía textContent, protege originalHtml en doble llamada y restaura correctamente', async () => {
    const {
      source,
      api,
      MockButtonElement,
      MockFormElement,
      docListeners,
      trackedButtons,
      trackedForms,
    } = await createLoadingStatesHarness();

    expect(source).not.toMatch(/^\s*(import|export)\s/m);

    // 1) Payloads XSS en data-loading-text
    for (const payload of [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
    ]) {
      const btn = new MockButtonElement();
      btn.innerHTML = '<i class="icon-check"></i><span>Guardar</span>';
      btn.dataset.loadingText = payload;

      api.setButtonLoading(btn, true);
      expect(findDangerousNodes(btn)).toEqual([]);
      expect(btn.querySelector('svg')).not.toBeNull();
      expect(btn.querySelector('span').textContent).toBe(payload);
      expect(btn.disabled).toBe(true);

      api.setButtonLoading(btn, false);
      expect(btn.disabled).toBe(false);
      expect(btn.dataset.isLoadingActive).toBe('false');
      expect(btn.innerHTML).toBe(
        '<i class="icon-check"></i><span>Guardar</span>',
      );
    }

    // 2) Doble llamada consecutiva no sobrescribe originalHtml
    const doubleBtn = new MockButtonElement();
    const initialHtml = '<i class="icon-upload"></i><span>Subir</span>';
    doubleBtn.innerHTML = initialHtml;
    trackedButtons.push(doubleBtn);

    api.setButtonLoading(doubleBtn, true);
    api.setButtonLoading(doubleBtn, true);
    expect(doubleBtn.dataset.originalHtml).toBe(initialHtml);
    expect(doubleBtn.querySelector('span').textContent).toBe(
      'Subiendo archivo...',
    );

    api.resetAll();
    expect(doubleBtn.disabled).toBe(false);
    expect(doubleBtn.dataset.isLoadingActive).toBe('false');
    expect(doubleBtn.innerHTML).toBe(initialHtml);

    // 3) Flujo vía evento submit en formulario
    const form = new MockFormElement();
    form.setAttribute('method', 'POST');
    const submitBtn = new MockButtonElement();
    submitBtn.innerHTML = '<span>Subir</span>';
    submitBtn.dataset.loadingText = '"><img src=x onerror=alert(1)>';
    form.appendChild(submitBtn);
    trackedForms.push(form);

    (docListeners.submit || []).forEach((fn) =>
      fn({
        target: form,
        submitter: submitBtn,
        defaultPrevented: false,
        preventDefault: jest.fn(),
      }),
    );
    expect(findDangerousNodes(submitBtn)).toEqual([]);
    expect(submitBtn.querySelector('span').textContent).toBe(
      '"><img src=x onerror=alert(1)>',
    );
  });
});
