import { refreshLucideIcons } from './asyncUi.js';
import { initializeAuditViewToggle } from './audit/auditViewToggle.js';
import { initializePrivateSearchBars } from './search-bar.js';

const setModalText = (id, text) => {
  const el = document.getElementById(id);
  if (el) {
    el.textContent = text;
  }
};

const valOr = (val, fallback) => val || fallback;

const parseRoleChange = (raw) => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
};

const clearElementChildren = (el) => {
  if (!el) return;
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
    return;
  }
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
};

const resolvePermissionDisplayLabels = (labels, fallback) => {
  if (Array.isArray(labels)) return labels;
  return Array.isArray(fallback) ? fallback : [];
};

const renderPermissionList = (listId, emptyId, labels) => {
  const listEl = document.getElementById(listId);
  const emptyEl = document.getElementById(emptyId);
  if (!listEl) return;

  clearElementChildren(listEl);
  const items = labels.filter(Boolean);
  const hasItems = items.length > 0;
  listEl.classList.toggle('hidden', !hasItems);
  emptyEl?.classList.toggle('hidden', hasItems);

  items.forEach((label) => {
    const li = document.createElement('li');
    li.textContent = String(label);
    listEl.appendChild(li);
  });
};

const buildRoleMetadataBadges = (roleChange) => {
  const badges = [];
  if (roleChange.subroleAutoRevoked) {
    badges.push({
      label: 'Sub-rol retirado automáticamente',
      cls: 'border-amber-200 bg-amber-50 text-amber-800',
    });
  }
  if (roleChange.customPermissionsCleared) {
    badges.push({
      label: 'Permisos personalizados limpiados',
      cls: 'border-amber-200 bg-amber-50 text-amber-800',
    });
  }
  if (roleChange.upgradedWithoutCode) {
    badges.push({
      label: 'Ascenso directo sin código',
      cls: 'border-indigo-200 bg-indigo-50 text-indigo-800',
    });
  }
  if (roleChange.codeMasked) {
    badges.push({
      label: `Código: ${roleChange.codeMasked}`,
      cls: "border-emerald-200 bg-emerald-50 text-emerald-800 font-['Geist_Mono']",
    });
  }
  return badges;
};

const renderRoleMetadataBadges = (roleChange) => {
  const container = document.getElementById('audit-detail-role-badges');
  if (!container) return;
  clearElementChildren(container);

  buildRoleMetadataBadges(roleChange).forEach(({ label, cls }) => {
    const badge = document.createElement('span');
    badge.className = `inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${cls}`;
    badge.textContent = label;
    container.appendChild(badge);
  });
};

const populateRoleChangeSummary = (data) => {
  const summarySection = document.getElementById('audit-detail-role-summary');
  if (!summarySection) return;

  const roleChange = parseRoleChange(data.roleChange);
  if (!roleChange) {
    summarySection.classList.add('hidden');
    return;
  }

  summarySection.classList.remove('hidden');

  const fields = [
    [
      'audit-detail-role-actor',
      `${valOr(data.user, 'Sistema')} (${valOr(data.role, 'SISTEMA')})`,
    ],
    ['audit-detail-role-target', valOr(roleChange.targetName, 'Usuario')],
    ['audit-detail-role-target-email', valOr(roleChange.targetEmail, '')],
    [
      'audit-detail-role-transition',
      `${valOr(roleChange.oldRoleLabel, 'Sin registro')} → ${valOr(roleChange.newRoleLabel, 'Sin registro')}`,
    ],
    [
      'audit-detail-subrole-transition',
      `${valOr(roleChange.oldSubRole, 'Ninguno')} → ${valOr(roleChange.newSubRole, 'Ninguno')}`,
    ],
  ];
  fields.forEach(([id, text]) => setModalText(id, text));

  renderPermissionList(
    'audit-detail-perms-added',
    'audit-detail-perms-added-empty',
    resolvePermissionDisplayLabels(
      roleChange.permissionsAddedLabels,
      roleChange.permissionsAdded,
    ),
  );
  renderPermissionList(
    'audit-detail-perms-removed',
    'audit-detail-perms-removed-empty',
    resolvePermissionDisplayLabels(
      roleChange.permissionsRemovedLabels,
      roleChange.permissionsRemoved,
    ),
  );
  renderRoleMetadataBadges(roleChange);
};

const populateAuditModalFields = (data) => {
  const fields = [
    [
      'audit-detail-subtitle',
      `Evento #${valOr(data.logId, 'N/A')} · Registro #${valOr(data.recordId, 'N/A')}`,
    ],
    [
      'audit-detail-user',
      `${valOr(data.user, 'Sistema')} (${valOr(data.role, 'SISTEMA')})`,
    ],
    ['audit-detail-email', valOr(data.email, 'N/A')],
    ['audit-detail-module', valOr(data.module, 'Sistema')],
    ['audit-detail-table', `Tabla: ${valOr(data.table, 'N/A')}`],
    ['audit-detail-action', valOr(data.action, '---')],
    ['audit-detail-date', valOr(data.date, '---')],
    [
      'audit-detail-old-json',
      valOr(data.oldJson, '// Sin estado previo registrado (null)'),
    ],
    [
      'audit-detail-new-json',
      valOr(data.newJson, '// Sin estado nuevo registrado (null)'),
    ],
  ];
  fields.forEach(([id, text]) => setModalText(id, text));
  populateRoleChangeSummary(data);
};

export const initializeAuditExport = () => {
  const btnExport = document.getElementById('btn-export-audit');
  if (!btnExport) return;

  btnExport.addEventListener('click', () => {
    const url = new URL(window.location.href);
    url.searchParams.set('format', 'csv');
    window.location.assign(url.toString());
  });
};

export const initializeAuditInspector = () => {
  const modal = document.getElementById('modal-audit-detail');
  if (!modal) return;

  const closeModal = () => {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    window.modalScrollLock?.unlock();
  };

  const openModal = (trigger) => {
    populateAuditModalFields(trigger.dataset);
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.modalScrollLock?.lock();
  };

  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-audit-inspect]');
    if (trigger) {
      openModal(trigger);
    }
  });

  document
    .getElementById('btn-close-audit-detail')
    ?.addEventListener('click', closeModal);
  document
    .getElementById('btn-done-audit-detail')
    ?.addEventListener('click', closeModal);

  modal.addEventListener('click', (event) => {
    if (event.target === modal) {
      closeModal();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });
};

document.addEventListener('DOMContentLoaded', () => {
  initializePrivateSearchBars();
  initializeAuditViewToggle();
  initializeAuditExport();
  initializeAuditInspector();
  refreshLucideIcons();
});
