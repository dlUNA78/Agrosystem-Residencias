import fs from 'node:fs';
import path from 'node:path';
import hbs from 'express-hbs';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { PERMISSION_DEFINITIONS } from '../../src/services/rbacService.js';

const PERMISSION_LABELS = Object.fromEntries(
  PERMISSION_DEFINITIONS.flatMap((group) =>
    group.items.map((item) => [item.id, item.label]),
  ),
);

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

const matchesSelector = (el, selector) =>
  selector
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => matchesSingleSelector(el, part));

const createFakeElement = (tagName = 'div') => {
  const attributes = new Map();
  const listeners = new Map();

  const el = {
    tagName: tagName.toUpperCase(),
    id: '',
    type: '',
    name: '',
    value: '',
    checked: false,
    disabled: false,
    readOnly: false,
    required: false,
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
    get options() {
      return el.children.filter((child) => child.tagName === 'OPTION');
    },
    get selectedOptions() {
      return el.options.filter((opt) => opt.value === el.value);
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
    append(...nodes) {
      nodes.forEach((node) => el.appendChild(node));
    },
    replaceChildren(...nodes) {
      el.children.forEach((child) => {
        child.parentNode = null;
        child.isConnected = false;
      });
      el.children = [];
      nodes.forEach((node) => el.appendChild(node));
    },
    remove() {
      if (!el.parentNode) return;
      el.parentNode.removeChild(el);
    },
    focus: jest.fn(),
    submit: jest.fn(),
    reset: jest.fn(() => {
      collectDescendants(el).forEach((node) => {
        if (node.tagName === 'SELECT') {
          node.value = node.options[0]?.value ?? '';
        } else if (node.tagName === 'INPUT') {
          node.value = '';
          node.checked = false;
        }
      });
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(
        type,
        listeners.get(type).filter((entry) => entry !== fn),
      );
    },
    dispatchEvent(event) {
      const evt = {
        target: el,
        preventDefault: jest.fn(),
        stopImmediatePropagation: jest.fn(),
        ...event,
      };
      const list = listeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
      }
      return evt;
    },
    click() {
      return el.dispatchEvent({ type: 'click' });
    },
    querySelector(selector) {
      return (
        collectDescendants(el).find((node) =>
          matchesSelector(node, selector),
        ) || null
      );
    },
    querySelectorAll(selector) {
      return collectDescendants(el).filter((node) =>
        matchesSelector(node, selector),
      );
    },
    closest(selector) {
      let current = el;
      while (current) {
        if (matchesSelector(current, selector)) return current;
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
    activeElement: null,
    clear() {
      body.replaceChildren();
      listeners.clear();
      doc.activeElement = null;
    },
    getElementById(id) {
      return collectDescendants(body).find((node) => node.id === id) || null;
    },
    createElement(tag) {
      return createFakeElement(tag);
    },
    querySelector(selector) {
      return body.querySelector(selector);
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(
        type,
        listeners.get(type).filter((entry) => entry !== fn),
      );
    },
    dispatchEvent(event) {
      const evt = {
        preventDefault: jest.fn(),
        stopImmediatePropagation: jest.fn(),
        ...event,
      };
      const list = listeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
      }
      return evt;
    },
    getDialogs() {
      return body.children.filter(
        (node) => node.getAttribute('role') === 'dialog',
      );
    },
  };

  return doc;
};

const getDialogButtons = (dialog) => {
  const buttons = collectDescendants(dialog).filter(
    (node) => node.tagName === 'BUTTON',
  );
  return { cancelBtn: buttons[0], confirmBtn: buttons[1] };
};

const getDialogDetailItems = (dialog) =>
  collectDescendants(dialog).filter((node) => node.tagName === 'LI');

const flushMicrotasks = async (turns = 15) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const appendOption = (select, value, text, permissions = null) => {
  const option = createFakeElement('option');
  option.value = value;
  option.textContent = text;
  if (permissions !== null) {
    option.dataset.permissions = JSON.stringify(permissions);
  }
  select.appendChild(option);
  return option;
};

const buildUsersDomFixture = (doc) => {
  const pageRoot = createFakeElement('div');
  pageRoot.id = 'users-page-root';
  pageRoot.dataset.permissionLabels = JSON.stringify(PERMISSION_LABELS);
  doc.body.appendChild(pageRoot);

  // Modal crear/editar usuario (#modal-user)
  const modalUser = createFakeElement('div');
  modalUser.id = 'modal-user';
  modalUser.className = 'hidden';

  const modalUserTitle = createFakeElement('h2');
  modalUserTitle.id = 'modal-user-title';
  modalUser.appendChild(modalUserTitle);

  const formUser = createFakeElement('form');
  formUser.id = 'form-user';

  const modeInput = createFakeElement('input');
  modeInput.id = 'user-form-mode';
  formUser.appendChild(modeInput);

  const readonlyNotice = createFakeElement('div');
  readonlyNotice.id = 'user-identity-readonly-notice';
  readonlyNotice.className = 'hidden';
  formUser.appendChild(readonlyNotice);

  const passwordGroup = createFakeElement('div');
  passwordGroup.id = 'password-group';
  const userPassword = createFakeElement('input');
  userPassword.id = 'user-password';
  passwordGroup.appendChild(userPassword);
  formUser.appendChild(passwordGroup);

  [
    'user-nombre',
    'user-email',
    'user-puesto',
    'user-telefono',
    'user-direccion',
  ].forEach((id) => {
    const input = createFakeElement('input');
    input.id = id;
    formUser.appendChild(input);
  });

  const userRole = createFakeElement('select');
  userRole.id = 'user-rol';
  appendOption(userRole, 'inifap', 'Personal Técnico INIFAP');
  appendOption(userRole, 'agricultor', 'Productor Agrícola');
  userRole.value = 'inifap';
  formUser.appendChild(userRole);

  const userSubrole = createFakeElement('select');
  userSubrole.id = 'user-subrole';
  appendOption(userSubrole, '', 'Ninguno (Predeterminado)');
  appendOption(userSubrole, '2', 'Curador de Insumos', [
    'ingredients.manage',
    'products.publish',
  ]);
  appendOption(userSubrole, '3', 'Auditor Fitosanitario', ['audit.view']);
  userSubrole.value = '';
  formUser.appendChild(userSubrole);

  const userSubroleNotice = createFakeElement('p');
  userSubroleNotice.id = 'user-subrole-notice';
  userSubroleNotice.className = 'hidden';
  formUser.appendChild(userSubroleNotice);

  const userStatus = createFakeElement('select');
  userStatus.id = 'user-estatus';
  appendOption(userStatus, 'activo', 'Activo');
  appendOption(userStatus, 'suspendido', 'Suspendido');
  userStatus.value = 'activo';
  formUser.appendChild(userStatus);

  modalUser.appendChild(formUser);
  doc.body.appendChild(modalUser);

  // Modal permisos RBAC (#modal-user-permissions)
  const modalPerms = createFakeElement('div');
  modalPerms.id = 'modal-user-permissions';
  modalPerms.className = 'hidden';

  const permsSubtitle = createFakeElement('p');
  permsSubtitle.id = 'permissions-user-subtitle';
  modalPerms.appendChild(permsSubtitle);

  const formPerms = createFakeElement('form');
  formPerms.id = 'form-user-permissions';

  const permRole = createFakeElement('select');
  permRole.id = 'perm-user-role';
  appendOption(permRole, 'inifap', 'Personal Técnico INIFAP');
  appendOption(permRole, 'agricultor', 'Productor Agrícola');
  appendOption(permRole, 'admin', 'Administrador General (Inmutable)');
  permRole.value = 'inifap';
  formPerms.appendChild(permRole);

  const permStatus = createFakeElement('select');
  permStatus.id = 'perm-user-status';
  appendOption(permStatus, 'activo', 'Activo');
  appendOption(permStatus, 'suspendido', 'Suspendido');
  permStatus.value = 'activo';
  formPerms.appendChild(permStatus);

  const permSubrole = createFakeElement('select');
  permSubrole.id = 'perm-user-subrole';
  appendOption(permSubrole, '', 'Sin sub-rol (Base estándar)');
  appendOption(permSubrole, '2', 'Curador de Insumos', [
    'ingredients.manage',
    'products.publish',
  ]);
  permSubrole.value = '';
  formPerms.appendChild(permSubrole);

  const permSubroleNotice = createFakeElement('p');
  permSubroleNotice.id = 'perm-user-subrole-notice';
  permSubroleNotice.className = 'hidden';
  formPerms.appendChild(permSubroleNotice);

  const customOverridesSection = createFakeElement('div');
  customOverridesSection.id = 'perm-custom-overrides-section';

  const allowCb = createFakeElement('input');
  allowCb.type = 'checkbox';
  allowCb.value = 'crops.publish';
  allowCb.className = 'perm-allow-checkbox';
  customOverridesSection.appendChild(allowCb);

  const denyCb = createFakeElement('input');
  denyCb.type = 'checkbox';
  denyCb.value = 'plagues.delete';
  denyCb.className = 'perm-deny-checkbox';
  customOverridesSection.appendChild(denyCb);

  formPerms.appendChild(customOverridesSection);
  modalPerms.appendChild(formPerms);
  doc.body.appendChild(modalPerms);

  const addUserBtn = createFakeElement('button');
  addUserBtn.id = 'btn-add-user';
  doc.body.appendChild(addUserBtn);

  const editInifapBtn = createFakeElement('button');
  editInifapBtn.className = 'btn-edit-user';
  editInifapBtn.dataset = {
    id: '42',
    name: 'Dr. Roberto Mendoza',
    email: 'roberto@inifap.mx',
    role: 'inifap',
    subrole: '2',
    subroleName: 'Curador de Insumos',
    allow: JSON.stringify(['crops.publish']),
    deny: JSON.stringify([]),
    job: 'Investigador',
    phone: '5551234567',
    address: 'Celaya',
    status: 'activo',
  };
  doc.body.appendChild(editInifapBtn);

  const editFarmerBtn = createFakeElement('button');
  editFarmerBtn.className = 'btn-edit-user';
  editFarmerBtn.dataset = {
    id: '43',
    name: 'Juan Productor',
    email: 'juan@campo.mx',
    role: 'agricultor',
    subrole: '',
    subroleName: '',
    allow: JSON.stringify([]),
    deny: JSON.stringify([]),
    job: 'Productor',
    phone: '',
    address: '',
    status: 'activo',
  };
  doc.body.appendChild(editFarmerBtn);

  const permsInifapBtn = createFakeElement('button');
  permsInifapBtn.className = 'btn-user-rbac';
  permsInifapBtn.dataset = {
    id: '42',
    name: 'Dr. Roberto Mendoza',
    email: 'roberto@inifap.mx',
    role: 'inifap',
    status: 'activo',
    subrole: '2',
    subroleName: 'Curador de Insumos',
    allow: JSON.stringify(['crops.publish']),
    deny: JSON.stringify([]),
  };
  doc.body.appendChild(permsInifapBtn);

  const permsFarmerBtn = createFakeElement('button');
  permsFarmerBtn.className = 'btn-user-rbac';
  permsFarmerBtn.dataset = {
    id: '43',
    name: 'Juan Productor',
    email: 'juan@campo.mx',
    role: 'agricultor',
    status: 'activo',
    subrole: '',
    subroleName: '',
    allow: JSON.stringify([]),
    deny: JSON.stringify([]),
  };
  doc.body.appendChild(permsFarmerBtn);

  return {
    pageRoot,
    modalUser,
    formUser,
    userRole,
    userSubrole,
    userSubroleNotice,
    modalPerms,
    formPerms,
    permRole,
    permSubrole,
    permSubroleNotice,
    customOverridesSection,
    allowCb,
    denyCb,
    addUserBtn,
    editInifapBtn,
    editFarmerBtn,
    permsInifapBtn,
    permsFarmerBtn,
  };
};

describe('1. Plantilla users.hbs: H-2 #role-base exclusivo INIFAP, selectores de usuario intactos y CSP Fase 2', () => {
  const usersTemplatePath = path.resolve('src/views/private/admin/users.hbs');
  const searchBarPartialPath = path.resolve(
    'src/views/partials/private/search-bar.hbs',
  );
  const rawTemplate = fs.readFileSync(usersTemplatePath, 'utf8');

  let compiledTemplate;

  beforeAll(() => {
    const instance = hbs.create();
    const { handlebars } = instance;
    handlebars.registerHelper('eq', (a, b) => a === b);
    handlebars.registerHelper('json', (ctx) => JSON.stringify(ctx || []));
    handlebars.registerHelper('userInitial', (u) =>
      String(u?.full_name || 'U')
        .charAt(0)
        .toUpperCase(),
    );
    handlebars.registerPartial(
      'private/search-bar',
      fs.readFileSync(searchBarPartialPath, 'utf8'),
    );
    compiledTemplate = handlebars.compile(rawTemplate);
  });

  const renderUsersHtml = (activeTab = 'users') =>
    compiledTemplate({
      activeTab,
      permissionLabelsJson: JSON.stringify(PERMISSION_LABELS),
      permissionDefinitions: PERMISSION_DEFINITIONS,
      stats: { total: 2, activos: 2, inifap: 1, admins: 1 },
      users: [
        {
          id: 42,
          full_name: 'Dr. Roberto Mendoza',
          email: 'roberto@inifap.mx',
          role: 'inifap',
          status: 'activo',
          rbac_role_id: 2,
          rbacRole: { id: 2, name: 'Curador de Insumos' },
          custom_permissions: { allow: ['crops.publish'], deny: [] },
        },
      ],
      rbacRoles: [
        {
          id: 2,
          name: 'Curador de Insumos',
          slug: 'curador-insumos',
          base_role: 'inifap',
          badge_color: 'emerald',
          permissions: ['ingredients.manage', 'products.publish'],
        },
      ],
      codes: [],
      codeFilters: { status: 'all', search: '' },
      searchFilters: [],
    });

  it('elimina <option value="agricultor"> exclusivamente de #role-base y conserva #user-rol y #perm-user-role', () => {
    const html = renderUsersHtml('users');

    const roleBaseMatch =
      /<select\b[^>]*id="role-base"[^>]*>([\s\S]*?)<\/select>/i.exec(html);
    expect(roleBaseMatch).not.toBeNull();
    expect(roleBaseMatch[1]).toContain('value="inifap"');
    expect(roleBaseMatch[1]).not.toContain('value="agricultor"');

    const userRoleMatch =
      /<select\b[^>]*id="user-rol"[^>]*>([\s\S]*?)<\/select>/i.exec(html);
    expect(userRoleMatch).not.toBeNull();
    expect(userRoleMatch[1]).toContain('value="inifap"');
    expect(userRoleMatch[1]).toContain('value="agricultor"');

    const permRoleMatch =
      /<select\b[^>]*id="perm-user-role"[^>]*>([\s\S]*?)<\/select>/i.exec(html);
    expect(permRoleMatch).not.toBeNull();
    expect(permRoleMatch[1]).toContain('value="inifap"');
    expect(permRoleMatch[1]).toContain('value="agricultor"');
    expect(permRoleMatch[1]).toContain('value="admin"');
  });

  it('expone metadatos de etiquetas en español, data-permissions en sub-roles y avisos inline H-3', () => {
    const html = renderUsersHtml('users');

    expect(html).toContain('data-permission-labels=');
    expect(html).toContain('Publicar cultivos en portal');
    expect(html).toContain('id="user-subrole-notice"');
    expect(html).toContain('id="perm-user-subrole-notice"');
    expect(html).toContain('id="perm-custom-overrides-section"');
    expect(html).toContain(
      'Solo aplica a personal técnico INIFAP; al degradar se retirará el sub-rol y los permisos personalizados automáticamente.',
    );

    const userSubroleSelect =
      /<select\b[^>]*id="user-subrole"[^>]*>([\s\S]*?)<\/select>/i.exec(html);
    expect(userSubroleSelect?.[1]).toContain('data-permissions=');

    const permSubroleSelect =
      /<select\b[^>]*id="perm-user-subrole"[^>]*>([\s\S]*?)<\/select>/i.exec(
        html,
      );
    expect(permSubroleSelect?.[1]).toContain('data-permissions=');

    const editBtns = html.match(/<button\b[^>]*btn-edit-user[\s\S]*?>/gi) || [];
    expect(editBtns.length).toBeGreaterThanOrEqual(2);
    editBtns.forEach((btnTag) => {
      expect(btnTag).toContain('data-subrole-name="Curador de Insumos"');
      expect(btnTag).toContain('data-allow=');
    });
  });

  it('mantiene higiene CSP Fase 2: cero handlers inline on*=, cero style=, cero <script> inline y cero {{{ }}}', () => {
    expect(rawTemplate).not.toMatch(/\son[a-z]+\s*=/i);
    expect(rawTemplate).not.toMatch(/\sstyle\s*=/i);
    expect(rawTemplate).not.toContain('{{{');
    const inlineScripts =
      rawTemplate.match(/<script(?![^>]*\bsrc=)[^>]*>/gi) || [];
    expect(inlineScripts).toEqual([]);
  });

  it('renderiza las pestañas rbac y codes sin errores conservando #role-base exclusivo INIFAP', () => {
    const rbacHtml = renderUsersHtml('rbac');
    expect(rbacHtml).toContain('Curador de Insumos');
    expect(rbacHtml).toContain('id="role-base"');
    const codesHtml = renderUsersHtml('codes');
    expect(codesHtml).toContain('Historial de Códigos Emitidos');
  });
});

describe('2. asyncUi.js y users.js: confirmAsyncAction(details), H-3 UX y confirmación de degradación', () => {
  const originals = {
    document: globalThis.document,
    window: globalThis.window,
  };

  let doc;
  let fakeWindow;
  let asyncUi;
  let usersModule;

  beforeAll(async () => {
    fakeWindow = {
      location: {
        origin: 'http://localhost:3102',
        pathname: '/private/users',
        search: '',
        href: 'http://localhost:3102/private/users',
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: jest.fn(() => 1),
      clearTimeout: jest.fn(),
      setInterval: jest.fn(() => 1),
      clearInterval: jest.fn(),
      modalScrollLock: { lock: jest.fn(), unlock: jest.fn() },
      lucide: { createIcons: jest.fn() },
    };

    doc = createFakeDocument();
    globalThis.window = fakeWindow;
    globalThis.document = doc;

    asyncUi = await import('../../public/js/private/asyncUi.js');
    usersModule = await import('../../public/js/private/users.js');
  });

  afterAll(() => {
    globalThis.document = originals.document;
    globalThis.window = originals.window;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    doc.clear();
  });

  afterEach(async () => {
    await flushMicrotasks(2);
  });

  describe('2.1. confirmAsyncAction con details seguros vía textContent y zIndex=250', () => {
    it('renderiza details como <ul><li> con textContent sin interpretar HTML (<img onerror=...>) y preserva zIndex=250', async () => {
      const xssPayload = '<img src=x onerror=alert(1)>';
      const promise = asyncUi.confirmAsyncAction({
        title: '¿Confirmar degradación?',
        description: 'Se revocarán privilegios delegados.',
        details: [
          'Nivel base: Personal Técnico INIFAP → Productor Agrícola',
          xssPayload,
        ],
        confirmLabel: 'Confirmar degradación',
        variant: 'warning',
      });

      const dialogs = doc.getDialogs();
      expect(dialogs).toHaveLength(1);
      const dialog = dialogs[0];
      expect(dialog.className).toContain('z-[250]');
      expect(dialog.style.zIndex).toBe('250');

      const lists = collectDescendants(dialog).filter(
        (node) => node.tagName === 'UL',
      );
      expect(lists).toHaveLength(1);

      const items = getDialogDetailItems(dialog);
      expect(items).toHaveLength(2);
      expect(items[0].textContent).toBe(
        'Nivel base: Personal Técnico INIFAP → Productor Agrícola',
      );
      expect(items[1].textContent).toBe(xssPayload);
      expect(items[1].innerHTML).toBe('');
      expect(lists[0].innerHTML).toBe('');

      const { confirmBtn } = getDialogButtons(dialog);
      confirmBtn.click();
      await expect(promise).resolves.toBe(true);
    });

    it('omite <ul> cuando details no se pasa o está vacío y preserva zIndex=250', async () => {
      const p1 = asyncUi.confirmAsyncAction({
        title: 'Sin detalles',
        description: 'Operación estándar.',
      });
      const d1 = doc.getDialogs()[0];
      expect(d1.style.zIndex).toBe('250');
      expect(
        collectDescendants(d1).filter((node) => node.tagName === 'UL'),
      ).toHaveLength(0);
      getDialogButtons(d1).cancelBtn.click();
      await expect(p1).resolves.toBe(false);

      const p2 = asyncUi.confirmAsyncAction({
        title: 'Detalles vacíos',
        description: 'Arreglo vacío.',
        details: ['   ', ''],
      });
      const d2 = doc.getDialogs()[0];
      expect(
        collectDescendants(d2).filter((node) => node.tagName === 'UL'),
      ).toHaveLength(0);
      getDialogButtons(d2).confirmBtn.click();
      await expect(p2).resolves.toBe(true);
    });
  });

  describe('2.2. users.js: H-3 UX en #modal-user y #modal-user-permissions + confirmación de degradación', () => {
    let ui;

    beforeEach(() => {
      ui = buildUsersDomFixture(doc);
      usersModule.initializeUserFormModal();
      usersModule.initializeUserPermissionsModal();
    });

    it('deshabilita y vacía #user-subrole con nota inline cuando #user-rol !== inifap y lo rehabilita al volver a inifap', () => {
      doc.dispatchEvent({ type: 'click', target: ui.editInifapBtn });

      expect(ui.userRole.value).toBe('inifap');
      expect(ui.userSubrole.value).toBe('2');
      expect(ui.userSubrole.disabled).toBe(false);
      expect(ui.userSubroleNotice.classList.contains('hidden')).toBe(true);

      // Cambiar a agricultor -> limpia, deshabilita y muestra nota
      ui.userRole.value = 'agricultor';
      ui.userRole.dispatchEvent({ type: 'change' });

      expect(ui.userSubrole.value).toBe('');
      expect(ui.userSubrole.disabled).toBe(true);
      expect(ui.userSubrole.classList.contains('cursor-not-allowed')).toBe(
        true,
      );
      expect(ui.userSubroleNotice.classList.contains('hidden')).toBe(false);

      // Volver a inifap -> rehabilita y oculta nota
      ui.userRole.value = 'inifap';
      ui.userRole.dispatchEvent({ type: 'change' });

      expect(ui.userSubrole.disabled).toBe(false);
      expect(ui.userSubrole.classList.contains('cursor-not-allowed')).toBe(
        false,
      );
      expect(ui.userSubroleNotice.classList.contains('hidden')).toBe(true);

      // Abrir edición para un agricultor -> abre deshabilitado y con nota visible
      doc.dispatchEvent({ type: 'click', target: ui.editFarmerBtn });
      expect(ui.userRole.value).toBe('agricultor');
      expect(ui.userSubrole.value).toBe('');
      expect(ui.userSubrole.disabled).toBe(true);
      expect(ui.userSubroleNotice.classList.contains('hidden')).toBe(false);

      // Abrir creación -> resetea a inifap habilitado y oculta nota
      doc.dispatchEvent({ type: 'click', target: ui.addUserBtn });
      expect(ui.userRole.value).toBe('inifap');
      expect(ui.userSubrole.disabled).toBe(false);
      expect(ui.userSubroleNotice.classList.contains('hidden')).toBe(true);
    });

    it('intercepta submit de #form-user al degradar inifap -> agricultor, lista revocaciones en español, cancela o envía limpiamente', async () => {
      doc.dispatchEvent({ type: 'click', target: ui.editInifapBtn });

      ui.userRole.value = 'agricultor';
      ui.userRole.dispatchEvent({ type: 'change' });

      const cancelSubmitEvt = ui.formUser.dispatchEvent({ type: 'submit' });
      expect(cancelSubmitEvt.preventDefault).toHaveBeenCalledTimes(1);

      const dialogs = doc.getDialogs();
      expect(dialogs).toHaveLength(1);
      const detailTexts = getDialogDetailItems(dialogs[0]).map(
        (li) => li.textContent,
      );
      const joined = detailTexts.join(' | ');

      expect(joined).toContain(
        'Nivel base: Personal Técnico INIFAP → Productor Agrícola',
      );
      expect(joined).toContain('Curador de Insumos');
      expect(joined).toContain('Publicar cultivos en portal');
      expect(joined).toContain('Gestionar ingredientes (CRUD)');
      expect(joined).toContain('Publicar producto técnico');
      expect(joined).not.toContain('crops.publish');
      expect(joined).not.toContain('ingredients.manage');
      expect(joined).not.toContain('products.publish');

      // Cancelar -> NO envía formulario
      getDialogButtons(dialogs[0]).cancelBtn.click();
      await flushMicrotasks();
      expect(ui.formUser.submit).not.toHaveBeenCalled();

      // Reintentar con doble envío consecutivo -> abre un único diálogo y al confirmar envía una sola vez
      const confirmSubmitEvt = ui.formUser.dispatchEvent({ type: 'submit' });
      const duplicateSubmitEvt = ui.formUser.dispatchEvent({ type: 'submit' });
      expect(confirmSubmitEvt.preventDefault).toHaveBeenCalledTimes(1);
      expect(duplicateSubmitEvt.preventDefault).toHaveBeenCalledTimes(1);
      expect(doc.getDialogs()).toHaveLength(1);

      getDialogButtons(doc.getDialogs()[0]).confirmBtn.click();
      await flushMicrotasks();

      expect(ui.formUser.submit).toHaveBeenCalledTimes(1);
      expect(ui.formUser.dataset.confirmed).toBe('true');

      // Reabrir modal resetea bandera confirmed
      doc.dispatchEvent({ type: 'click', target: ui.editInifapBtn });
      expect(ui.formUser.dataset.confirmed).toBeUndefined();
    });

    it('no muestra modal de confirmación en #form-user cuando no hay degradación (inifap -> inifap o creación)', () => {
      doc.dispatchEvent({ type: 'click', target: ui.editInifapBtn });
      const evt = ui.formUser.dispatchEvent({ type: 'submit' });
      expect(evt.preventDefault).not.toHaveBeenCalled();
      expect(doc.getDialogs()).toHaveLength(0);

      // Creación como agricultor tampoco es degradación
      doc.dispatchEvent({ type: 'click', target: ui.addUserBtn });
      ui.userRole.value = 'agricultor';
      ui.userRole.dispatchEvent({ type: 'change' });
      const createEvt = ui.formUser.dispatchEvent({ type: 'submit' });
      expect(createEvt.preventDefault).not.toHaveBeenCalled();
      expect(doc.getDialogs()).toHaveLength(0);
    });

    it('en #modal-user-permissions deshabilita sub-rol y custom_permissions cuando role !== inifap y solicita confirmación al degradar', async () => {
      doc.dispatchEvent({ type: 'click', target: ui.permsInifapBtn });
      expect(ui.permSubrole.disabled).toBe(false);
      expect(ui.allowCb.disabled).toBe(false);
      expect(ui.denyCb.disabled).toBe(false);
      expect(ui.permSubroleNotice.classList.contains('hidden')).toBe(true);

      // Cambiar a agricultor
      ui.permRole.value = 'agricultor';
      ui.permRole.dispatchEvent({ type: 'change' });

      expect(ui.permSubrole.value).toBe('');
      expect(ui.permSubrole.disabled).toBe(true);
      expect(ui.allowCb.disabled).toBe(true);
      expect(ui.denyCb.disabled).toBe(true);
      expect(ui.customOverridesSection.getAttribute('aria-disabled')).toBe(
        'true',
      );
      expect(ui.permSubroleNotice.classList.contains('hidden')).toBe(false);

      // Enviar degradación -> modal de confirmación con detalles en español
      const submitEvt = ui.formPerms.dispatchEvent({ type: 'submit' });
      expect(submitEvt.preventDefault).toHaveBeenCalledTimes(1);
      expect(doc.getDialogs()).toHaveLength(1);

      const joined = getDialogDetailItems(doc.getDialogs()[0])
        .map((li) => li.textContent)
        .join(' | ');
      expect(joined).toContain('Personal Técnico INIFAP → Productor Agrícola');
      expect(joined).toContain('Curador de Insumos');
      expect(joined).toContain('Publicar cultivos en portal');
      expect(joined).not.toContain('crops.publish');

      // Cancelar bloquea envío
      getDialogButtons(doc.getDialogs()[0]).cancelBtn.click();
      await flushMicrotasks();
      expect(ui.formPerms.submit).not.toHaveBeenCalled();

      // Confirmar envía limpiamente
      ui.formPerms.dispatchEvent({ type: 'submit' });
      getDialogButtons(doc.getDialogs()[0]).confirmBtn.click();
      await flushMicrotasks();
      expect(ui.formPerms.submit).toHaveBeenCalledTimes(1);

      // Volver a abrir para INIFAP y cambiar sin degradar -> no abre modal
      doc.dispatchEvent({ type: 'click', target: ui.permsInifapBtn });
      expect(ui.formPerms.dataset.confirmed).toBeUndefined();
      const nonDowngradeEvt = ui.formPerms.dispatchEvent({ type: 'submit' });
      expect(nonDowngradeEvt.preventDefault).not.toHaveBeenCalled();
      expect(doc.getDialogs()).toHaveLength(0);

      // Abrir para agricultor -> abre deshabilitado
      doc.dispatchEvent({ type: 'click', target: ui.permsFarmerBtn });
      expect(ui.permSubrole.disabled).toBe(true);
      expect(ui.allowCb.disabled).toBe(true);
      expect(ui.denyCb.disabled).toBe(true);
      expect(ui.permSubroleNotice.classList.contains('hidden')).toBe(false);

      // Subir a inifap -> rehabilita controles
      ui.permRole.value = 'inifap';
      ui.permRole.dispatchEvent({ type: 'change' });
      expect(ui.permSubrole.disabled).toBe(false);
      expect(ui.allowCb.disabled).toBe(false);
      expect(ui.denyCb.disabled).toBe(false);
      expect(ui.permSubroleNotice.classList.contains('hidden')).toBe(true);

      // Abrir para admin -> rol inmutable, sub-rol y custom_permissions deshabilitados
      const permsAdminBtn = createFakeElement('button');
      permsAdminBtn.className = 'btn-user-rbac';
      permsAdminBtn.dataset = {
        id: '1',
        name: 'Admin General',
        email: 'admin@inifap.mx',
        role: 'admin',
        status: 'activo',
        subrole: '',
        subroleName: '',
        allow: '[]',
        deny: '[]',
      };
      doc.body.appendChild(permsAdminBtn);
      doc.dispatchEvent({ type: 'click', target: permsAdminBtn });

      expect(ui.permRole.value).toBe('admin');
      expect(ui.permRole.disabled).toBe(true);
      expect(ui.permSubrole.disabled).toBe(true);
      expect(ui.allowCb.disabled).toBe(true);
      expect(ui.denyCb.disabled).toBe(true);
      expect(ui.permSubroleNotice.classList.contains('hidden')).toBe(false);
    });
  });
});
