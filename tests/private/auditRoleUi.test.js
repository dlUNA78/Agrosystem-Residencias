import fs from 'node:fs';
import path from 'node:path';
import hbs from 'express-hbs';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { serializeAuditLog } from '../../src/services/auditQueryService.js';

const createClassList = (initial = '') => {
  const classes = new Set(
    String(initial || '')
      .split(/\s+/)
      .filter(Boolean),
  );
  return {
    add: (...items) => items.forEach((item) => classes.add(item)),
    remove: (...items) => items.forEach((item) => classes.delete(item)),
    contains: (item) => classes.has(item),
    toggle: (item, force) => {
      const shouldAdd =
        force === undefined ? !classes.has(item) : Boolean(force);
      if (shouldAdd) classes.add(item);
      else classes.delete(item);
      return shouldAdd;
    },
    toString: () => Array.from(classes).join(' '),
  };
};

const collectDescendants = (root, out = []) => {
  for (const child of root.children || []) {
    out.push(child);
    collectDescendants(child, out);
  }
  return out;
};

const matchesSingleSelector = (el, selector) => {
  if (!el || !selector) return false;
  const trimmed = selector.trim();
  if (trimmed.startsWith('#')) return el.id === trimmed.slice(1);
  if (trimmed.startsWith('.')) return el.classList.contains(trimmed.slice(1));
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return el.hasAttribute(trimmed.slice(1, -1));
  }
  return el.tagName === trimmed.toUpperCase();
};

const createFakeElement = (tagName = 'div') => {
  const attributes = new Map();
  const listeners = new Map();

  const el = {
    tagName: tagName.toUpperCase(),
    id: '',
    isConnected: true,
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    textContent: '',
    innerHTML: '',
    classList: createClassList(),
    get className() {
      return el.classList.toString();
    },
    set className(val) {
      el.classList = createClassList(val);
    },
    get firstChild() {
      return el.children[0] || null;
    },
    getAttribute(key) {
      return attributes.has(key) ? attributes.get(key) : null;
    },
    setAttribute(key, val) {
      attributes.set(key, String(val));
      if (key === 'id') el.id = String(val);
    },
    removeAttribute(key) {
      attributes.delete(key);
    },
    hasAttribute(key) {
      return attributes.has(key);
    },
    appendChild(child) {
      child.parentNode = el;
      child.isConnected = true;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      el.children = el.children.filter((c) => c !== child);
      child.parentNode = null;
      child.isConnected = false;
      return child;
    },
    replaceChildren(...nodes) {
      el.children.forEach((child) => {
        child.parentNode = null;
        child.isConnected = false;
      });
      el.children = [];
      nodes.forEach((node) => el.appendChild(node));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const evt = { target: el, preventDefault: jest.fn(), ...event };
      const list = listeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
      }
      return evt;
    },
    closest(selector) {
      let current = el;
      while (current) {
        if (matchesSingleSelector(current, selector)) return current;
        current = current.parentNode;
      }
      return null;
    },
  };

  return el;
};

const createFakeDocument = () => {
  const listeners = new Map();
  const body = createFakeElement('body');

  const doc = {
    body,
    clear() {
      body.replaceChildren();
      listeners.clear();
    },
    getElementById(id) {
      return collectDescendants(body).find((node) => node.id === id) || null;
    },
    createElement(tag) {
      return createFakeElement(tag);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const evt = { preventDefault: jest.fn(), ...event };
      const list = listeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
      }
      return evt;
    },
  };

  return doc;
};

const buildAuditModalDom = (doc) => {
  const modal = createFakeElement('div');
  modal.id = 'modal-audit-detail';
  modal.className = 'hidden';

  const simpleIds = [
    'audit-detail-subtitle',
    'audit-detail-user',
    'audit-detail-email',
    'audit-detail-module',
    'audit-detail-table',
    'audit-detail-action',
    'audit-detail-date',
    'audit-detail-old-json',
    'audit-detail-new-json',
  ];
  simpleIds.forEach((id) => {
    const el = createFakeElement('p');
    el.id = id;
    modal.appendChild(el);
  });

  const roleSummary = createFakeElement('section');
  roleSummary.id = 'audit-detail-role-summary';
  roleSummary.className = 'hidden';

  [
    ['div', 'audit-detail-role-badges'],
    ['p', 'audit-detail-role-actor'],
    ['p', 'audit-detail-role-target'],
    ['p', 'audit-detail-role-target-email'],
    ['p', 'audit-detail-role-transition'],
    ['p', 'audit-detail-subrole-transition'],
    ['ul', 'audit-detail-perms-added'],
    ['p', 'audit-detail-perms-added-empty'],
    ['ul', 'audit-detail-perms-removed'],
    ['p', 'audit-detail-perms-removed-empty'],
  ].forEach(([tag, id]) => {
    const el = createFakeElement(tag);
    el.id = id;
    roleSummary.appendChild(el);
  });

  modal.appendChild(roleSummary);
  doc.body.appendChild(modal);

  return { modal, roleSummary };
};

describe('1. Plantilla audit.hbs: renderizado visual de transiciones roleChange, logs normales y CSP Fase 2', () => {
  const auditTemplatePath = path.resolve('src/views/private/admin/audit.hbs');
  const searchBarPartialPath = path.resolve(
    'src/views/partials/private/search-bar.hbs',
  );
  const rawTemplate = fs.readFileSync(auditTemplatePath, 'utf8');

  let compiledTemplate;

  beforeAll(() => {
    const instance = hbs.create();
    const { handlebars } = instance;
    handlebars.registerHelper('eq', (a, b) => a === b);
    handlebars.registerPartial(
      'private/search-bar',
      fs.readFileSync(searchBarPartialPath, 'utf8'),
    );
    compiledTemplate = handlebars.compile(rawTemplate);
  });

  it('renderiza transiciones roleChange en tabla y grid junto con logs normales sin error', () => {
    const downgradeLog = serializeAuditLog({
      id: 601,
      action: 'update_user_role',
      table_name: 'Users',
      record_id: 42,
      createdAt: new Date('2026-12-01T14:30:00Z'),
      user: {
        id: 1,
        full_name: 'Admin General',
        email: 'admin@inifap.mx',
        role: 'admin',
      },
      old_values: {
        target_user_id: 42,
        full_name: 'Dr. Roberto Mendoza',
        email: 'roberto@inifap.mx',
        role: 'inifap',
        rbac_role_id: 2,
        rbac_role_name: 'Curador de Insumos',
      },
      new_values: {
        target_user_id: 42,
        full_name: 'Dr. Roberto Mendoza',
        email: 'roberto@inifap.mx',
        role: 'agricultor',
        rbac_role_id: null,
        rbac_role_name: null,
        permissions_added: [],
        permissions_removed: ['crops.publish'],
        subrole_auto_revoked: true,
        custom_permissions_cleared: true,
      },
    });

    const upgradeLog = serializeAuditLog({
      id: 602,
      action: 'upgrade_role',
      table_name: 'Users',
      record_id: 55,
      createdAt: new Date('2026-12-01T15:00:00Z'),
      user: {
        id: 55,
        full_name: 'Ana Campo',
        email: 'ana@campo.mx',
        role: 'inifap',
      },
      old_values: {
        target_user_id: 55,
        full_name: 'Ana Campo',
        email: 'ana@campo.mx',
        role: 'agricultor',
        rbac_role_id: null,
      },
      new_values: {
        target_user_id: 55,
        full_name: 'Ana Campo',
        email: 'ana@campo.mx',
        role: 'inifap',
        rbac_role_id: 3,
        rbac_role_name: 'Auditor Fitosanitario',
        permissions_added: ['audit.view'],
        permissions_removed: [],
        inifap_code_masked: 'AGS-1234-****-****-WXYZ',
      },
    });

    const directUpgradeLog = serializeAuditLog({
      id: 603,
      action: 'update_user_role',
      table_name: 'Users',
      record_id: 56,
      createdAt: new Date('2026-12-01T15:10:00Z'),
      user: {
        id: 1,
        full_name: 'Admin General',
        email: 'admin@inifap.mx',
        role: 'admin',
      },
      old_values: {
        target_user_id: 56,
        full_name: 'Luis Técnico',
        role: 'agricultor',
        rbac_role_id: null,
      },
      new_values: {
        target_user_id: 56,
        full_name: 'Luis Técnico',
        role: 'inifap',
        rbac_role_id: null,
        upgraded_without_code: true,
      },
    });

    const normalLog = serializeAuditLog({
      id: 604,
      action: 'create',
      table_name: 'Farms',
      record_id: 99,
      createdAt: new Date('2026-12-01T15:20:00Z'),
      user: {
        id: 1,
        full_name: 'Admin General',
        email: 'admin@inifap.mx',
        role: 'admin',
      },
      new_values: { name: 'Parcela Norte' },
    });

    const html = compiledTemplate({
      todayActionsCount: 4,
      startRecord: 1,
      endRecord: 4,
      totalCount: 4,
      query: {},
      auditLogs: [downgradeLog, upgradeLog, directUpgradeLog, normalLog],
      searchFilters: [],
    });

    const tableSection = html.slice(
      html.indexOf('id="audit-table-view"'),
      html.indexOf('id="audit-grid-view"'),
    );
    const gridSection = html.slice(
      html.indexOf('id="audit-grid-view"'),
      html.indexOf('id="modal-audit-detail"'),
    );

    [tableSection, gridSection].forEach((section) => {
      expect(section).toContain('Dr. Roberto Mendoza');
      expect(section).toContain('Personal INIFAP → Productor Agrícola');
      expect(section).toContain('Curador de Insumos → Ninguno');
      expect(section).toContain('Retiro automático');
      expect(section).toContain('Ascenso sin código');
      expect(section).toContain('AGS-1234-****-****-WXYZ');
      expect(section).toContain('Parcela Norte');
      expect(section).toContain('data-role-change=');
    });

    // El botón del log normal NO debe llevar data-role-change
    const normalBtnMatch = /<button\b[^>]*data-log-id="604"[\s\S]*?>/i.exec(
      tableSection,
    );
    expect(normalBtnMatch).not.toBeNull();
    expect(normalBtnMatch[0]).not.toContain('data-role-change=');

    // Bloque condicional de resumen en el modal
    expect(html).toContain('id="audit-detail-role-summary"');
    expect(html).toContain('id="audit-detail-role-transition"');
    expect(html).toContain('id="audit-detail-subrole-transition"');
    expect(html).toContain('id="audit-detail-perms-added"');
    expect(html).toContain('id="audit-detail-perms-removed"');
  });

  it('mantiene higiene CSP Fase 2: cero handlers inline on*=, cero style=, cero <script> inline y cero {{{ }}}', () => {
    expect(rawTemplate).not.toMatch(/\son[a-z]+\s*=/i);
    expect(rawTemplate).not.toMatch(/\sstyle\s*=/i);
    expect(rawTemplate).not.toContain('{{{');
    const inlineScripts =
      rawTemplate.match(/<script(?![^>]*\bsrc=)[^>]*>/gi) || [];
    expect(inlineScripts).toEqual([]);
  });
});

describe('2. audit.js: poblado seguro de #audit-detail-role-summary con textContent y ocultación en logs normales', () => {
  const originals = {
    document: globalThis.document,
    window: globalThis.window,
  };

  let doc;
  let fakeWindow;
  let auditModule;

  beforeAll(async () => {
    fakeWindow = {
      location: { href: 'http://localhost:3102/private/audit' },
      localStorage: { getItem: () => 'table', setItem: () => {} },
      modalScrollLock: { lock: jest.fn(), unlock: jest.fn() },
      lucide: { createIcons: jest.fn() },
    };

    doc = createFakeDocument();
    globalThis.window = fakeWindow;
    globalThis.document = doc;

    auditModule = await import('../../public/js/private/audit.js');
  });

  afterAll(() => {
    globalThis.document = originals.document;
    globalThis.window = originals.window;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    doc.clear();
  });

  it('muestra y puebla #audit-detail-role-summary exclusivamente con textContent (inmune a XSS) y lo oculta en eventos sin roleChange', () => {
    const { modal, roleSummary } = buildAuditModalDom(doc);
    auditModule.initializeAuditInspector();

    const xssTarget = '<img src=x onerror=alert(1)>';
    const roleChangePayload = {
      targetUserId: 42,
      targetName: xssTarget,
      targetEmail: 'roberto@inifap.mx',
      oldRoleLabel: 'Personal INIFAP',
      newRoleLabel: 'Productor Agrícola',
      oldSubRole: 'Curador de Insumos',
      newSubRole: 'Ninguno',
      permissionsAddedLabels: ['Ver panel de cultivos'],
      permissionsRemovedLabels: [
        'Publicar cultivos en portal',
        '<script>alert(2)</script>',
      ],
      subroleAutoRevoked: true,
      customPermissionsCleared: true,
      upgradedWithoutCode: true,
      codeMasked: 'AGS-1234-****-****-WXYZ',
    };

    const roleTrigger = createFakeElement('button');
    roleTrigger.setAttribute('data-audit-inspect', '');
    roleTrigger.dataset = {
      logId: '601',
      recordId: '42',
      user: 'Admin General',
      role: 'ADMIN',
      email: 'admin@inifap.mx',
      module: 'Usuarios',
      table: 'Users',
      action: 'Modificó rol o sub-rol de usuario',
      date: '01 dic 2026, 14:30',
      oldJson: '{}',
      newJson: '{}',
      roleChange: JSON.stringify(roleChangePayload),
    };
    doc.body.appendChild(roleTrigger);

    doc.dispatchEvent({ type: 'click', target: roleTrigger });

    expect(modal.classList.contains('hidden')).toBe(false);
    expect(roleSummary.classList.contains('hidden')).toBe(false);

    expect(doc.getElementById('audit-detail-role-actor').textContent).toBe(
      'Admin General (ADMIN)',
    );
    expect(doc.getElementById('audit-detail-role-target').textContent).toBe(
      xssTarget,
    );
    expect(doc.getElementById('audit-detail-role-target').innerHTML).toBe('');
    expect(
      doc.getElementById('audit-detail-role-target-email').textContent,
    ).toBe('roberto@inifap.mx');
    expect(doc.getElementById('audit-detail-role-transition').textContent).toBe(
      'Personal INIFAP → Productor Agrícola',
    );
    expect(
      doc.getElementById('audit-detail-subrole-transition').textContent,
    ).toBe('Curador de Insumos → Ninguno');

    const addedList = doc.getElementById('audit-detail-perms-added');
    expect(addedList.children).toHaveLength(1);
    expect(addedList.children[0].textContent).toBe('Ver panel de cultivos');
    expect(addedList.children[0].innerHTML).toBe('');
    expect(
      doc
        .getElementById('audit-detail-perms-added-empty')
        .classList.contains('hidden'),
    ).toBe(true);

    const removedList = doc.getElementById('audit-detail-perms-removed');
    expect(removedList.children).toHaveLength(2);
    expect(removedList.children[0].textContent).toBe(
      'Publicar cultivos en portal',
    );
    expect(removedList.children[1].textContent).toBe(
      '<script>alert(2)</script>',
    );
    expect(removedList.children[1].innerHTML).toBe('');
    expect(removedList.innerHTML).toBe('');

    const badgesContainer = doc.getElementById('audit-detail-role-badges');
    const badgeTexts = badgesContainer.children.map((node) => node.textContent);
    expect(badgeTexts).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Sub-rol retirado automáticamente'),
        expect.stringContaining('Ascenso directo sin código'),
        expect.stringContaining('AGS-1234-****-****-WXYZ'),
      ]),
    );
    badgesContainer.children.forEach((badge) => {
      expect(badge.innerHTML).toBe('');
    });

    // Ahora abrir un evento normal sin roleChange -> debe ocultar #audit-detail-role-summary
    const normalTrigger = createFakeElement('button');
    normalTrigger.setAttribute('data-audit-inspect', '');
    normalTrigger.dataset = {
      logId: '604',
      recordId: '99',
      user: 'Admin General',
      role: 'ADMIN',
      email: 'admin@inifap.mx',
      module: 'Terrenos',
      table: 'Farms',
      action: 'Creó un nuevo registro',
      date: '01 dic 2026, 15:20',
      oldJson: '',
      newJson: '{"name":"Parcela Norte"}',
    };
    doc.body.appendChild(normalTrigger);

    doc.dispatchEvent({ type: 'click', target: normalTrigger });

    expect(modal.classList.contains('hidden')).toBe(false);
    expect(roleSummary.classList.contains('hidden')).toBe(true);

    // Abrir un evento con data-role-change malformado -> oculta sin lanzar error
    const brokenTrigger = createFakeElement('button');
    brokenTrigger.setAttribute('data-audit-inspect', '');
    brokenTrigger.dataset = {
      logId: '605',
      recordId: '100',
      user: 'Sistema',
      role: 'SISTEMA',
      roleChange: '{invalid-json',
    };
    doc.body.appendChild(brokenTrigger);

    doc.dispatchEvent({ type: 'click', target: brokenTrigger });
    expect(roleSummary.classList.contains('hidden')).toBe(true);

    // Abrir un segundo evento de rol sin badges ni permisos -> limpia listas previas y muestra estado vacío
    const emptyRoleTrigger = createFakeElement('button');
    emptyRoleTrigger.setAttribute('data-audit-inspect', '');
    emptyRoleTrigger.dataset = {
      logId: '606',
      recordId: '44',
      user: 'Admin General',
      role: 'ADMIN',
      roleChange: JSON.stringify({
        targetName: 'Usuario #44',
        targetEmail: null,
        oldRoleLabel: 'Sin registro',
        newRoleLabel: 'Personal INIFAP',
        oldSubRole: 'Ninguno',
        newSubRole: 'Ninguno',
        permissionsAddedLabels: [],
        permissionsRemovedLabels: [],
        subroleAutoRevoked: false,
        customPermissionsCleared: false,
        upgradedWithoutCode: false,
        codeMasked: null,
      }),
    };
    doc.body.appendChild(emptyRoleTrigger);

    doc.dispatchEvent({ type: 'click', target: emptyRoleTrigger });
    expect(roleSummary.classList.contains('hidden')).toBe(false);
    expect(
      doc.getElementById('audit-detail-role-badges').children,
    ).toHaveLength(0);
    expect(
      doc.getElementById('audit-detail-perms-added').children,
    ).toHaveLength(0);
    expect(
      doc
        .getElementById('audit-detail-perms-added-empty')
        .classList.contains('hidden'),
    ).toBe(false);
    expect(
      doc
        .getElementById('audit-detail-perms-removed-empty')
        .classList.contains('hidden'),
    ).toBe(false);
  });
});
