'use strict';

function adminAccessError(code = 'ADMIN_COMPANY_SCOPE_REQUIRED') {
  const error = new Error(code);
  error.code = code;
  error.statusCode = 403;
  return error;
}

function normalizeTelegramId(value) {
  const id = String(value ?? '').trim();
  return /^\d{1,24}$/.test(id) ? id : null;
}

async function resolveAdminAccess(pool, telegramId) {
  const id = normalizeTelegramId(telegramId);
  if (!id) throw adminAccessError('ADMIN_SESSION_NOT_AUTHORIZED');

  const result = await pool.query(`SELECT company_id FROM activation_company_admins
    WHERE telegram_id = $1 AND is_active = TRUE ORDER BY company_id`, [id]);
  const companyIds = [...new Set(result.rows.map((row) => String(row.company_id)))];
  if (!companyIds.length) throw adminAccessError('ADMIN_TELEGRAM_ID_NOT_AUTHORIZED');
  return { telegramId: id, companyIds };
}

async function resolveWebAppAccess(pool, telegramId) {
  try {
    const full = await resolveAdminAccess(pool, telegramId);
    return { ...full, role: 'FULL_ADMIN' };
  } catch (error) {
    if (error?.code !== 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED') throw error;
    const id = normalizeTelegramId(telegramId);
    const result = await pool.query(`SELECT company_id FROM accessory_access_users
      WHERE telegram_id = $1 AND is_active = TRUE ORDER BY company_id`, [id]);
    const companyIds = [...new Set(result.rows.map((row) => String(row.company_id)))];
    if (!companyIds.length) throw adminAccessError('ADMIN_TELEGRAM_ID_NOT_AUTHORIZED');
    return { telegramId: id, companyIds, role: 'ACCESSORIES_ONLY' };
  }
}

function formatWebAppAccess(access) {
  if (access?.role === 'ACCESSORIES_ONLY') {
    return { companyIds: access.companyIds, role: 'ACCESSORIES_ONLY' };
  }
  return { companyIds: access.companyIds };
}

function assertCompanyAccess(access, companyId) {
  const id = String(companyId || '').trim();
  if (!id || !Array.isArray(access?.companyIds) || !access.companyIds.includes(id)) {
    throw adminAccessError('ADMIN_COMPANY_SCOPE_REQUIRED');
  }
  return id;
}

function scopeCompanyFilters(access, filters = {}) {
  const requestedCompanyId = String(filters.companyId || '').trim();
  if (requestedCompanyId) {
    return { ...filters, companyId: assertCompanyAccess(access, requestedCompanyId) };
  }
  if (!Array.isArray(access?.companyIds) || access.companyIds.length !== 1) {
    throw adminAccessError('ADMIN_COMPANY_SELECTION_REQUIRED');
  }
  return { ...filters, companyId: access.companyIds[0] };
}

module.exports = {
  normalizeTelegramId,
  resolveAdminAccess,
  resolveWebAppAccess,
  formatWebAppAccess,
  assertCompanyAccess,
  scopeCompanyFilters
};
