import bcrypt from 'bcrypt';
import db from '../models/index.js';
import {
  createNotification,
  notifyAdmins,
} from '../services/notificationService.js';
import {
  ROLE_AUDIT_ACTIONS,
  ROLE_AUDIT_CHANGE_SOURCES,
  buildUserRoleAuditPayloads,
  buildUserRoleSnapshot,
  maskInifapCodeForAudit,
  recordUserRoleAudit,
  resolveSubRoleRecord,
} from '../services/userRoleAuditService.js';
import { clearCsrfCookie, rotateCsrfToken } from '../config/csrf.js';
import { sendForbiddenResponse } from '../utils/errorRenderer.js';
import {
  sanitizeText,
  isValidEmail,
  isValidPersonName,
  validatePasswordPolicy,
} from '../utils/validators.js';

const { User, InifapCode, sequelize } = db;

const REGISTER_EXTRA_SCRIPTS = '<script src="/js/public/register.js"></script>';

const extractUpgradeParams = (body = {}) => ({
  rawCode: String(body.secret_code || body.inifap_code || '').trim(),
  jobTitle: sanitizeText(body.job_title, 100),
  shift: sanitizeText(body.shift, 40),
});

const renderUpgradeError = (res, message, status = 401) =>
  res.status(status).render('auth/upgrade', {
    title: 'Ascenso a Personal INIFAP',
    error: message,
  });

const syncUserRbacRoleInMemory = (user, nextSubRole) => {
  user.rbacRole = nextSubRole;
  if (typeof user.setDataValue === 'function') {
    user.setDataValue('rbacRole', nextSubRole);
  }
  if ('RbacRole' in user) {
    user.RbacRole = nextSubRole;
  }
};

const captureUpgradeMemoryState = (user) => ({
  role: user.role,
  rbac_role_id: user.rbac_role_id,
  job_title: user.job_title,
  shift: user.shift,
  rbacRole: user.rbacRole ?? user.RbacRole ?? null,
});

const restoreUpgradeMemoryState = (user, savedState) => {
  user.role = savedState.role;
  user.rbac_role_id = savedState.rbac_role_id;
  user.job_title = savedState.job_title;
  user.shift = savedState.shift;
  syncUserRbacRoleInMemory(user, savedState.rbacRole);
};

const resolveUpgradeSubRoles = async (user, inifapCode) => {
  const previousRbacRoleId = user.rbac_role_id ?? null;
  const nextRbacRoleId = inifapCode.rbac_role_id ?? null;
  const cachedPrevRole = user.rbacRole || user.RbacRole || null;
  const [previousSubRole, nextSubRole] = await Promise.all([
    resolveSubRoleRecord(previousRbacRoleId, cachedPrevRole),
    resolveSubRoleRecord(nextRbacRoleId, inifapCode.targetRole || null),
  ]);
  return {
    previousRbacRoleId,
    nextRbacRoleId,
    previousSubRole,
    nextSubRole,
  };
};

const applyUpgradeTransaction = async (user, inifapCode, jobTitle, shift) => {
  const { previousRbacRoleId, nextRbacRoleId, previousSubRole, nextSubRole } =
    await resolveUpgradeSubRoles(user, inifapCode);
  const beforeState = buildUserRoleSnapshot(user, previousSubRole);
  const savedMemory = captureUpgradeMemoryState(user);

  try {
    await sequelize.transaction(async (t) => {
      await inifapCode.burn(user.id, { transaction: t });
      user.role = 'inifap';
      user.rbac_role_id = nextRbacRoleId;
      user.job_title = jobTitle || 'Investigador';
      if (shift) {
        user.shift = shift;
      }
      await user.save({ transaction: t });

      const afterState = buildUserRoleSnapshot(user, nextSubRole);
      const { oldValues, newValues } = buildUserRoleAuditPayloads({
        beforeState,
        afterState,
        changeSource: ROLE_AUDIT_CHANGE_SOURCES.INIFAP_CODE_UPGRADE,
        inifapCode,
        orphanSubroleCleared: Boolean(previousRbacRoleId && !nextRbacRoleId),
      });

      await recordUserRoleAudit({
        actorId: user.id,
        action: ROLE_AUDIT_ACTIONS.USER_ROLE_UPGRADE,
        tableName: 'Users',
        recordId: user.id,
        oldValues,
        newValues,
        transaction: t,
      });
    });

    syncUserRbacRoleInMemory(user, nextSubRole);
  } catch (error) {
    restoreUpgradeMemoryState(user, savedMemory);
    throw error;
  }
};

const notifyUpgradeCompleted = async (user, codeStr) => {
  await createNotification({
    userId: user.id,
    category: 'sistema',
    severity: 'success',
    title: 'Ascenso Institucional Exitoso',
    message: 'Has sido promovido exitosamente a Personal Técnico INIFAP.',
    actionUrl: '/dashboard',
  });

  await notifyAdmins({
    actorId: user.id,
    category: 'rbac',
    severity: 'info',
    title: 'Canje de Código INIFAP',
    message: `El usuario ${user.full_name || user.email} canjeó el código institucional ${codeStr}.`,
    actionUrl: '/private/users',
  });
};

const completeUpgradeSessionAndRedirect = (req, res, next) => {
  if (req.session && typeof req.session.regenerate === 'function') {
    req.session.regenerate((err) => {
      if (err) console.error('Error regenerando sesión en upgrade:', err);
      req.logIn(req.user, (loginErr) => {
        if (loginErr) return next(loginErr);
        rotateCsrfToken(req, res);
        return res.redirect('/dashboard');
      });
    });
    return;
  }
  res.redirect('/dashboard');
};

const renderRegisterError = (res, error, formData = {}) =>
  res.status(400).render('auth/register', {
    title: 'Registrarse en INIFAP',
    error,
    formData,
    extraScripts: REGISTER_EXTRA_SCRIPTS,
  });

const validateRegistrationPayload = ({ full_name, email, password }) => {
  if (!full_name || !email || !password) {
    return 'Todos los campos son obligatorios.';
  }
  if (!isValidPersonName(full_name)) {
    return 'El nombre completo solo puede contener letras y espacios (mínimo 2 caracteres).';
  }
  if (!isValidEmail(email)) {
    return 'Ingresa un formato de correo electrónico válido.';
  }
  const pwdCheck = validatePasswordPolicy(password);
  if (!pwdCheck.valid) {
    return `Contraseña insegura: ${pwdCheck.errors.join(' ')}`;
  }
  return null;
};

export const authController = {
  // ─── VISTAS ────────────────────────────────────────────────────────────────

  showRegister: (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated()) {
      return res.redirect('/');
    }
    res.render('auth/register', {
      title: 'Registrarse en INIFAP',
      extraScripts: REGISTER_EXTRA_SCRIPTS,
    });
  },

  showLogin: (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated()) {
      return res.redirect('/');
    }
    res.render('auth/login', {
      title: 'Iniciar Sesión',
      extraScripts: '<script src="/js/public/login.js"></script>',
    });
  },

  // ─── LÓGICA DE NEGOCIO ─────────────────────────────────────────────────────

  register: async (req, res) => {
    try {
      const cleanName = sanitizeText(req.body?.full_name, 120);
      const cleanEmail = sanitizeText(req.body?.email, 150).toLowerCase();
      const rawPassword = req.body?.password || '';
      const formData = { full_name: cleanName, email: cleanEmail };

      const validationError = validateRegistrationPayload({
        full_name: cleanName,
        email: cleanEmail,
        password: rawPassword,
      });
      if (validationError) {
        return renderRegisterError(res, validationError, formData);
      }

      const existingUser = await User.findOne({ where: { email: cleanEmail } });
      if (existingUser) {
        return renderRegisterError(
          res,
          'Este correo electrónico ya está registrado.',
          formData,
        );
      }

      const saltRounds = 10;
      const password_hash = await bcrypt.hash(rawPassword, saltRounds);

      await User.create({
        full_name: cleanName,
        email: cleanEmail,
        password_hash,
        role: 'agricultor',
      });

      res.redirect('/auth/login');
    } catch (error) {
      console.error('CRITICAL ERROR en authController.register:', error);
      res.status(500).render('auth/register', {
        title: 'Registrarse en INIFAP',
        error:
          'Error interno del servidor. Por favor contacte al administrador.',
        extraScripts: REGISTER_EXTRA_SCRIPTS,
      });
    }
  },

  // ─── DESTRUCCIÓN DE SESIÓN ─────────────────────────────────────────────────

  logout: (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);

      // Destruimos explícitamente la sesión para que el gafete pierda validez
      req.session.destroy(() => {
        const cookieName = req.app?.get?.('sessionCookieName');
        const clearCookieOptions = req.app?.get?.('sessionClearCookieOptions');
        if (cookieName) {
          res.clearCookie(cookieName, clearCookieOptions);
        }
        clearCsrfCookie(res);
        res.redirect('/auth/login');
      });
    });
  },

  // ─── FLUJO DE ASCENSO: AGRICULTOR → INIFAP (UPGRADE) ──────────────────────

  showUpgrade: (req, res) => {
    // Si ya es INIFAP o Admin, no tiene nada que hacer aquí
    if (req.user.role === 'inifap' || req.user.role === 'admin') {
      return res.redirect('/dashboard');
    }
    res.render('auth/upgrade', {
      title: 'Ascenso a Personal INIFAP',
      error: null,
    });
  },

  processUpgrade: async (req, res, next) => {
    if (!req.user) {
      return res.redirect('/auth/login');
    }

    if (req.user.role !== 'agricultor') {
      return sendForbiddenResponse(
        req,
        res,
        'Solo las cuentas con rol agricultor pueden canjear un código de ascenso INIFAP.',
      );
    }

    try {
      const { rawCode, jobTitle, shift } = extractUpgradeParams(req.body);
      if (!rawCode) {
        return renderUpgradeError(res, 'Debes ingresar un código de acceso.');
      }

      const inifapCode = await InifapCode.findAvailable(rawCode);
      if (!inifapCode) {
        return renderUpgradeError(
          res,
          'El código de acceso es inválido o ya ha sido utilizado.',
        );
      }

      await applyUpgradeTransaction(req.user, inifapCode, jobTitle, shift);
      await notifyUpgradeCompleted(
        req.user,
        maskInifapCodeForAudit(inifapCode),
      );
      return completeUpgradeSessionAndRedirect(req, res, next);
    } catch (error) {
      console.error('Error en processUpgrade:', error);
      return renderUpgradeError(
        res,
        'Error de servidor al procesar el ascenso. Intenta de nuevo.',
        500,
      );
    }
  },
};
