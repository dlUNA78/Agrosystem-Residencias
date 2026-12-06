import { confirmAsyncAction, refreshLucideIcons } from './asyncUi.js';
import { initializePrivateSearchBars } from './search-bar.js';

const VIEW_STORAGE_KEY = 'agrosystem:users:view';
const ACTIVE_BTN_CLASSES = ['bg-[#1b4332]', 'text-white', 'shadow-2xs'];
const INACTIVE_BTN_CLASSES = ['text-slate-600', 'hover:text-slate-900'];
const DISABLED_SUBROLE_CLASSES = [
  'bg-slate-100',
  'text-slate-400',
  'cursor-not-allowed',
  'opacity-70',
];
const USER_ROLE_LABELS = Object.freeze({
  inifap: 'Personal Técnico INIFAP',
  agricultor: 'Productor Agrícola',
  admin: 'Administrador General',
});

const setFieldValue = (id, value) => {
  const el = document.getElementById(id);
  if (el) el.value = value;
};

const setText = (id, value) => {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
};

const safeJsonParse = (str) => {
  try {
    const parsed = JSON.parse(str || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const safeJsonParseObject = (str) => {
  try {
    const parsed = JSON.parse(str || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
};

const readPermissionLabelMap = () => {
  const pageRoot = document.getElementById('users-page-root');
  const fromRoot = safeJsonParseObject(pageRoot?.dataset?.permissionLabels);
  if (Object.keys(fromRoot).length > 0) return fromRoot;

  const fallback = {};
  document.querySelectorAll('.perm-allow-checkbox').forEach((cb) => {
    const labelSpan = cb.parentNode?.querySelector?.('span');
    if (cb.value && labelSpan?.textContent) {
      fallback[cb.value] = labelSpan.textContent.trim();
    }
  });
  return fallback;
};

const formatUserRoleLabel = (role) =>
  USER_ROLE_LABELS[role] || role || 'Sin definir';

const findSubRoleOption = (selectEl, subroleId) => {
  if (!selectEl || !subroleId) return null;
  const target = String(subroleId);
  return (
    Array.from(selectEl.options || []).find(
      (opt) => String(opt.value) === target,
    ) || null
  );
};

const resolveSubRoleName = (selectEl, subroleId, explicitName) => {
  const cleaned = String(explicitName || '').trim();
  if (cleaned) return cleaned;
  const option = findSubRoleOption(selectEl, subroleId);
  if (option?.textContent) return option.textContent.trim();
  return subroleId ? `Sub-rol #${subroleId}` : '';
};

const resolveSubRolePermissions = (selectEl, subroleId) => {
  const option = findSubRoleOption(selectEl, subroleId);
  return option ? safeJsonParse(option.dataset?.permissions) : [];
};

const mapPermissionIdsToLabels = (ids, labelMap) => {
  const uniqueIds = [...new Set((ids || []).filter(Boolean))];
  return uniqueIds.map((id) => labelMap[id]).filter(Boolean);
};

export const buildDowngradeDetails = ({
  initialRole,
  nextRole,
  initialSubroleName = '',
  initialSubrolePermissions = [],
  initialAllow = [],
  labelMap = {},
}) => {
  const details = [
    `Nivel base: ${formatUserRoleLabel(initialRole)} → ${formatUserRoleLabel(nextRole)}`,
  ];

  if (initialSubroleName) {
    details.push(
      `Sub-rol RBAC que se retirará automáticamente: ${initialSubroleName}`,
    );
  }

  const allowLabels = mapPermissionIdsToLabels(initialAllow, labelMap);
  if (allowLabels.length > 0) {
    details.push(
      `Permisos personalizados (Allow) que se limpiarán: ${allowLabels.join(', ')}`,
    );
  }

  const delegatedLabels = mapPermissionIdsToLabels(
    [...initialSubrolePermissions, ...initialAllow],
    labelMap,
  );
  if (delegatedLabels.length > 0) {
    details.push(
      `Permisos delegados que perderá: ${delegatedLabels.join(', ')}`,
    );
  } else if (!initialSubroleName) {
    details.push('Se retirará el acceso operativo al panel técnico INIFAP.');
  }

  return details;
};

export const syncSubRoleAvailability = ({
  roleSelect,
  subRoleSelect,
  noticeEl,
}) => {
  if (!roleSelect || !subRoleSelect) return;
  const isInifap = roleSelect.value === 'inifap';
  if (!isInifap) {
    subRoleSelect.value = '';
  }
  subRoleSelect.disabled = !isInifap;
  DISABLED_SUBROLE_CLASSES.forEach((cls) =>
    subRoleSelect.classList.toggle(cls, !isInifap),
  );
  noticeEl?.classList.toggle('hidden', isInifap);
};

const syncCustomPermissionsAvailability = (modal, isInifap) => {
  const section = document.getElementById('perm-custom-overrides-section');
  if (section) {
    section.classList.toggle('opacity-60', !isInifap);
    if (isInifap) {
      section.removeAttribute('aria-disabled');
    } else {
      section.setAttribute('aria-disabled', 'true');
    }
  }
  modal
    .querySelectorAll('.perm-allow-checkbox, .perm-deny-checkbox')
    .forEach((cb) => {
      cb.disabled = !isInifap;
    });
};

const resetFormConfirmationFlags = (form) => {
  delete form.dataset.confirmed;
  delete form.dataset.confirming;
};

const captureInitialUserState = ({ mode, data = {}, subRoleSelect }) => ({
  mode,
  userName: data.name || 'este usuario',
  initialRole: data.role || '',
  initialSubroleId: data.subrole || '',
  initialSubroleName: resolveSubRoleName(
    subRoleSelect,
    data.subrole,
    data.subroleName,
  ),
  initialSubrolePermissions: resolveSubRolePermissions(
    subRoleSelect,
    data.subrole,
  ),
  initialAllow: safeJsonParse(data.allow),
});

const isInifapDowngrade = (state, nextRole) =>
  state.mode !== 'create' &&
  state.initialRole === 'inifap' &&
  nextRole !== 'inifap';

const handleDowngradeConfirmationSubmit = async ({
  event,
  form,
  state,
  nextRole,
}) => {
  if (form.dataset.confirmed === 'true') return;
  if (!isInifapDowngrade(state, nextRole)) return;

  event.preventDefault();
  if (form.dataset.confirming === 'true') return;
  form.dataset.confirming = 'true';

  const details = buildDowngradeDetails({
    ...state,
    nextRole,
    labelMap: readPermissionLabelMap(),
  });

  const accepted = await confirmAsyncAction({
    title: '¿Confirmar degradación de rol institucional?',
    description: `Se degradará la cuenta de ${state.userName} y se revocarán automáticamente sus atribuciones delegadas INIFAP.`,
    details,
    confirmLabel: 'Sí, confirmar degradación',
    cancelLabel: 'Cancelar',
    variant: 'warning',
  });

  delete form.dataset.confirming;
  if (accepted) {
    form.dataset.confirmed = 'true';
    form.submit();
  }
};

const readSavedView = () => {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) || 'grid';
  } catch {
    return 'grid';
  }
};

const writeSavedView = (mode) => {
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
};

const initializeUsersViewToggle = () => {
  const tableView = document.getElementById('users-table-view');
  const gridView = document.getElementById('users-grid-view');
  const btnTable = document.getElementById('view-table');
  const btnGrid = document.getElementById('view-grid');

  if (!tableView || !gridView || !btnTable || !btnGrid) return;

  const applyView = () => {
    const isTable = readSavedView() === 'table';
    tableView.classList.toggle('hidden', !isTable);
    gridView.classList.toggle('hidden', isTable);

    btnTable.classList.toggle('bg-[#1b4332]', isTable);
    btnTable.classList.toggle('text-white', isTable);
    btnTable.classList.toggle('shadow-2xs', isTable);
    ACTIVE_BTN_CLASSES.forEach((cls) =>
      btnGrid.classList.toggle(cls, !isTable),
    );
    INACTIVE_BTN_CLASSES.forEach((cls) => {
      btnTable.classList.toggle(cls, !isTable);
      btnGrid.classList.toggle(cls, isTable);
    });
  };

  btnGrid.addEventListener('click', () => {
    writeSavedView('grid');
    applyView();
  });

  btnTable.addEventListener('click', () => {
    writeSavedView('table');
    applyView();
  });

  applyView();
};

const PERSONAL_FIELD_IDS = ['user-nombre', 'user-email', 'user-telefono'];

const setPersonalFieldsReadOnly = (isReadOnly) => {
  const notice = document.getElementById('user-identity-readonly-notice');
  const modeInput = document.getElementById('user-form-mode');
  if (modeInput) modeInput.value = isReadOnly ? 'institutional' : '';
  if (notice) notice.classList.toggle('hidden', !isReadOnly);

  PERSONAL_FIELD_IDS.forEach((fieldId) => {
    const input = document.getElementById(fieldId);
    if (!input) return;
    input.readOnly = isReadOnly;
    input.classList.toggle('bg-slate-100', isReadOnly);
    input.classList.toggle('text-slate-500', isReadOnly);
    input.classList.toggle('cursor-not-allowed', isReadOnly);
  });
};

const populateUserEditFields = (data) => {
  setFieldValue('user-nombre', data.name || '');
  setFieldValue('user-email', data.email || '');
  setFieldValue('user-puesto', data.job || '');
  setFieldValue('user-rol', data.role || 'inifap');
  setFieldValue('user-subrole', data.subrole || '');
  setFieldValue('user-estatus', data.status || 'activo');
  setFieldValue('user-telefono', data.phone || '');
  setFieldValue('user-direccion', data.address || '');
};

export const initializeUserFormModal = () => {
  const modalUser = document.getElementById('modal-user');
  const formUser = document.getElementById('form-user');
  const passwordGroup = document.getElementById('password-group');
  const userPassword = document.getElementById('user-password');
  const roleSelect = document.getElementById('user-rol');
  const subRoleSelect = document.getElementById('user-subrole');
  const subRoleNotice = document.getElementById('user-subrole-notice');

  if (!modalUser || !formUser) return;

  let modalState = captureInitialUserState({
    mode: 'create',
    data: {},
    subRoleSelect,
  });

  const syncRoleFields = () => {
    syncSubRoleAvailability({
      roleSelect,
      subRoleSelect,
      noticeEl: subRoleNotice,
    });
  };

  const closeModal = () => {
    resetFormConfirmationFlags(formUser);
    modalUser.classList.add('hidden');
    modalUser.classList.remove('flex');
    window.modalScrollLock?.unlock();
  };

  const openCreateModal = () => {
    formUser.reset();
    resetFormConfirmationFlags(formUser);
    modalState = captureInitialUserState({
      mode: 'create',
      data: {},
      subRoleSelect,
    });
    formUser.action = '/private/users/create';
    setText('modal-user-title', 'Nuevo Usuario Institucional');
    setPersonalFieldsReadOnly(false);
    passwordGroup?.classList.remove('hidden');
    if (userPassword) userPassword.required = true;
    syncRoleFields();
    modalUser.classList.remove('hidden');
    modalUser.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  const openEditModal = (btn) => {
    const data = btn.dataset;
    resetFormConfirmationFlags(formUser);
    modalState = captureInitialUserState({
      mode: 'edit',
      data,
      subRoleSelect,
    });
    formUser.action = `/private/users/edit/${data.id}`;
    setText('modal-user-title', 'Editar Atribuciones Institucionales');
    populateUserEditFields(data);
    setPersonalFieldsReadOnly(true);
    passwordGroup?.classList.add('hidden');
    if (userPassword) userPassword.required = false;
    syncRoleFields();

    modalUser.classList.remove('hidden');
    modalUser.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  roleSelect?.addEventListener('change', syncRoleFields);

  formUser.addEventListener('submit', (event) => {
    handleDowngradeConfirmationSubmit({
      event,
      form: formUser,
      state: modalState,
      nextRole: roleSelect?.value || '',
    });
  });

  document.addEventListener('click', (event) => {
    if (event.target.closest('#btn-add-user, #btn-add-user-card')) {
      openCreateModal();
      return;
    }
    const editBtn = event.target.closest('.btn-edit-user');
    if (editBtn) {
      openEditModal(editBtn);
    }
  });

  document
    .getElementById('btn-close-modal-user')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-cancel-user')
    ?.addEventListener('click', closeModal);

  modalUser.addEventListener('click', (event) => {
    if (event.target === modalUser) closeModal();
  });
};

const populateUserDetailCard = (data = {}) => {
  const name = data.name || 'Sin nombre';
  setText('view-user-name', name);
  setText('view-user-email', data.email || 'Sin correo');
  setText('view-user-role', (data.role || 'inifap').toUpperCase());
  setText('view-user-subrole', data.subroleName || 'Sin sub-rol');
  setText('view-user-status', data.status || 'activo');
  setText('view-user-job', data.job || 'No especificado');
  setText('view-user-phone', data.phone || 'No registrado');
  setText('view-user-address', data.address || 'No registrada');
  setText('view-user-initial', name.charAt(0).toUpperCase());
};

const initializeUserDetailModal = () => {
  const modalViewUser = document.getElementById('modal-view-user');
  if (!modalViewUser) return;

  const closeViewModal = () => {
    modalViewUser.classList.add('hidden');
    modalViewUser.classList.remove('flex');
    window.modalScrollLock?.unlock();
  };

  document.addEventListener('click', (event) => {
    const btn = event.target.closest('.btn-view-user');
    if (!btn) return;
    populateUserDetailCard(btn.dataset);
    modalViewUser.classList.remove('hidden');
    modalViewUser.classList.add('flex');
    window.modalScrollLock?.lock();
  });

  document
    .getElementById('btn-close-modal-view-user')
    ?.addEventListener('click', closeViewModal);
  document
    .getElementById('btn-done-view-user')
    ?.addEventListener('click', closeViewModal);

  modalViewUser.addEventListener('click', (event) => {
    if (event.target === modalViewUser) closeViewModal();
  });
};

export const initializeUserPermissionsModal = () => {
  const modal = document.getElementById('modal-user-permissions');
  const form = document.getElementById('form-user-permissions');
  const roleSelect = document.getElementById('perm-user-role');
  const subRoleSelect = document.getElementById('perm-user-subrole');
  const subRoleNotice = document.getElementById('perm-user-subrole-notice');
  if (!modal || !form) return;

  let modalState = captureInitialUserState({
    mode: 'permissions',
    data: {},
    subRoleSelect,
  });

  const syncRoleFields = () => {
    syncSubRoleAvailability({
      roleSelect,
      subRoleSelect,
      noticeEl: subRoleNotice,
    });
    syncCustomPermissionsAvailability(modal, roleSelect?.value === 'inifap');
  };

  const closeModal = () => {
    resetFormConfirmationFlags(form);
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    window.modalScrollLock?.unlock();
  };

  const syncCheckboxes = (containerSelector, activeList) => {
    const checkboxes = modal.querySelectorAll(containerSelector);
    checkboxes.forEach((cb) => {
      cb.checked = activeList.includes(cb.value);
    });
  };

  const openPermissionsModal = (btn) => {
    const data = btn.dataset;
    resetFormConfirmationFlags(form);
    modalState = captureInitialUserState({
      mode: 'permissions',
      data,
      subRoleSelect,
    });

    form.action = `/private/rbac/users/${data.id}/permissions`;
    setText('permissions-user-subtitle', `${data.name} · ${data.email}`);

    if (roleSelect) {
      const isAdmin = data.role === 'admin';
      roleSelect.disabled = isAdmin;
      roleSelect.value = isAdmin ? 'admin' : data.role || 'inifap';
    }

    setFieldValue('perm-user-status', data.status || 'activo');
    setFieldValue('perm-user-subrole', data.subrole || '');

    syncCheckboxes('.perm-allow-checkbox', safeJsonParse(data.allow));
    syncCheckboxes('.perm-deny-checkbox', safeJsonParse(data.deny));
    syncRoleFields();

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  roleSelect?.addEventListener('change', syncRoleFields);

  form.addEventListener('submit', (event) => {
    handleDowngradeConfirmationSubmit({
      event,
      form,
      state: modalState,
      nextRole: roleSelect?.value || '',
    });
  });

  document.addEventListener('click', (event) => {
    const btn = event.target.closest('.btn-user-rbac');
    if (btn) openPermissionsModal(btn);
  });

  document
    .getElementById('btn-close-modal-permissions')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-cancel-permissions')
    ?.addEventListener('click', closeModal);

  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
};

const initializeRoleModals = () => {
  const modal = document.getElementById('modal-role');
  const form = document.getElementById('form-role');
  if (!modal || !form) return;

  const closeModal = () => {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    window.modalScrollLock?.unlock();
  };

  const openCreateRole = () => {
    form.reset();
    form.action = '/private/rbac/roles/create';
    setText('modal-role-title', 'Nuevo Sub-rol RBAC');
    modal.querySelectorAll('.role-perm-checkbox').forEach((cb) => {
      cb.checked = false;
    });
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  const openEditRole = (btn) => {
    const data = btn.dataset;
    form.action = `/private/rbac/roles/edit/${data.id}`;
    setText('modal-role-title', `Editar Sub-rol: ${data.name}`);
    setFieldValue('role-nombre', data.name || '');
    setFieldValue('role-descripcion', data.description || '');
    setFieldValue('role-base', 'inifap');
    setFieldValue('role-badge-color', data.badgeColor || 'purple');

    const perms = safeJsonParse(data.permissions);
    modal.querySelectorAll('.role-perm-checkbox').forEach((cb) => {
      cb.checked = perms.includes(cb.value);
    });

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  document
    .getElementById('btn-add-role')
    ?.addEventListener('click', openCreateRole);

  document.addEventListener('click', (event) => {
    const editBtn = event.target.closest('.btn-edit-role');
    if (editBtn) openEditRole(editBtn);
  });

  document
    .getElementById('btn-close-modal-role')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-cancel-role')
    ?.addEventListener('click', closeModal);

  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });

  document.addEventListener('submit', async (event) => {
    const deleteForm = event.target.closest('.delete-role-form');
    if (!deleteForm || deleteForm.dataset.confirmed === 'true') return;
    event.preventDefault();
    const roleName = deleteForm.dataset.roleName || 'este sub-rol';
    const accepted = await confirmAsyncAction({
      title: '¿Eliminar sub-rol RBAC?',
      description: `Se eliminará la plantilla ${roleName}. Los usuarios asignados volverán a su perfil base.`,
      confirmLabel: 'Sí, eliminar sub-rol',
      variant: 'danger',
    });
    if (accepted) {
      deleteForm.dataset.confirmed = 'true';
      deleteForm.submit();
    }
  });
};

const initializeCodesTab = () => {
  document.addEventListener('click', async (event) => {
    const copyBtn = event.target.closest('.btn-copy-code');
    if (!copyBtn) return;
    const code = copyBtn.dataset.code;
    if (!code) return;

    try {
      await navigator.clipboard.writeText(code);
      const icon = copyBtn.querySelector('i');
      if (icon) {
        icon.setAttribute('data-lucide', 'check');
        refreshLucideIcons();
        setTimeout(() => {
          icon.setAttribute('data-lucide', 'copy');
          refreshLucideIcons();
        }, 1500);
      }
    } catch {
      // fallback silent
    }
  });

  document.addEventListener('submit', async (event) => {
    const revokeForm = event.target.closest('.revoke-code-form');
    if (!revokeForm || revokeForm.dataset.confirmed === 'true') return;
    event.preventDefault();
    const accepted = await confirmAsyncAction({
      title: '¿Revocar código de acceso?',
      description:
        'El token quedará invalidado y ningún usuario podrá canjearlo.',
      confirmLabel: 'Sí, revocar código',
      variant: 'danger',
    });
    if (accepted) {
      revokeForm.dataset.confirmed = 'true';
      revokeForm.submit();
    }
  });
};

const initializeRevealedCodesModal = () => {
  const modal = document.getElementById('modal-revealed-codes');
  const closeBtn = document.getElementById('btn-close-revealed-modal');
  if (!modal) return;

  const closeModal = () => {
    modal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
  };

  document.body.classList.add('overflow-hidden');

  closeBtn?.addEventListener('click', closeModal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });

  modal.querySelectorAll('.btn-copy-code').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.copyCode;
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        const span = btn.querySelector('span');
        if (span) {
          const original = span.textContent;
          span.textContent = '¡Copiado!';
          setTimeout(() => {
            span.textContent = original;
          }, 1500);
        }
      } catch {
        // fallback silent
      }
    });
  });
};

const initializeSudoModeModal = () => {
  const modal = document.getElementById('modal-sudo-challenge');
  const passInput = document.getElementById('sudo-challenge-password');
  if (!modal) return;

  const getForm = () =>
    document.getElementById('form-generate-codes') ||
    document.querySelector('form[action="/private/codes/generate"]');

  const closeModal = () => {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    if (passInput) {
      passInput.value = '';
      passInput.setCustomValidity('');
    }
    window.modalScrollLock?.unlock();
  };

  const openModal = () => {
    const form = getForm();
    if (form && !form.checkValidity()) {
      form.reportValidity();
      return;
    }
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.modalScrollLock?.lock();
    setTimeout(() => passInput?.focus(), 50);
  };

  const submitFormWithSudo = () => {
    const password = passInput?.value?.trim() || '';
    if (!password) {
      if (passInput) {
        passInput.setCustomValidity(
          'Por favor ingresa tu contraseña de administrador.',
        );
        passInput.reportValidity();
        passInput.focus();
      }
      return;
    }
    const form = getForm();
    const hiddenPass =
      document.getElementById('form-codes-sudo-password') ||
      form?.querySelector('input[name="sudo_password"]');
    if (hiddenPass) hiddenPass.value = password;
    if (form) form.submit();
  };

  document.addEventListener('click', (event) => {
    if (event.target.closest('#btn-open-sudo-codes-modal')) {
      event.preventDefault();
      openModal();
    }
  });

  document
    .getElementById('btn-close-modal-sudo')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-cancel-sudo-modal')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-confirm-sudo-submit')
    ?.addEventListener('click', submitFormWithSudo);

  passInput?.addEventListener('input', () => {
    passInput.setCustomValidity('');
  });

  passInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitFormWithSudo();
    }
  });

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });

  const togglePassBtn = document.getElementById('btn-toggle-sudo-password');
  if (togglePassBtn && passInput) {
    togglePassBtn.addEventListener('click', () => {
      const isPassword = passInput.getAttribute('type') === 'password';
      passInput.setAttribute('type', isPassword ? 'text' : 'password');
      const icon = togglePassBtn.querySelector('i');
      if (icon) {
        icon.setAttribute('data-lucide', isPassword ? 'eye-off' : 'eye');
        refreshLucideIcons();
      }
    });
  }
};

const initializeUserDeleteConfirmation = () => {
  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('.delete-user-form');
    if (!form || form.dataset.confirmed === 'true') return;

    event.preventDefault();
    const userName = form.dataset.userName || 'este usuario';
    const accepted = await confirmAsyncAction({
      title: '¿Suspender / Desactivar cuenta de usuario?',
      description: `Se desactivará el acceso operativo de ${userName} pasando su cuenta a estado Suspendido, preservando la integridad de sus registros y bitácora de auditoría.`,
      confirmLabel: 'Sí, suspender cuenta',
      cancelLabel: 'Cancelar',
      variant: 'danger',
    });

    if (accepted) {
      form.dataset.confirmed = 'true';
      form.submit();
    }
  });
};

document.addEventListener('DOMContentLoaded', () => {
  initializePrivateSearchBars();
  initializeUsersViewToggle();
  initializeUserFormModal();
  initializeUserDetailModal();
  initializeUserPermissionsModal();
  initializeRoleModals();
  initializeCodesTab();
  initializeRevealedCodesModal();
  initializeSudoModeModal();
  initializeUserDeleteConfirmation();
  refreshLucideIcons();
});
