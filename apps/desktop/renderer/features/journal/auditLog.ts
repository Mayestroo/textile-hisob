import { useAuthStore } from '../../store/authStore';
import { ROLE_LABELS_UZ } from '../../types/sync';

export const AUDIT_LOG_STORAGE_KEY = 'hisob:audit-log';
export const MAX_AUDIT_LOG_ENTRIES = 2000;

export type AuditActionType = 'print' | 'create' | 'edit' | 'delete';

export interface StoredAuditEntry {
  id?: string;
  vaqt: string;
  foydalanuvchi?: string;
  amal: string;
  actionType: AuditActionType;
  obyekt: string;
}

export function resolveCurrentAuditUser(): string {
  try {
    const auth = useAuthStore.getState();
    return auth.user?.displayName || (auth.role ? ROLE_LABELS_UZ[auth.role] : null) || 'Administrator';
  } catch {
    return 'Administrator';
  }
}

export function readAuditLog(): StoredAuditEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(AUDIT_LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendAuditLog(entry: Omit<StoredAuditEntry, 'vaqt'> & { vaqt?: string }): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const vaqt = entry.vaqt || new Date().toISOString();
    const record: StoredAuditEntry = {
      id: entry.id || `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      vaqt,
      foydalanuvchi: entry.foydalanuvchi || resolveCurrentAuditUser(),
      amal: entry.amal,
      actionType: entry.actionType,
      obyekt: entry.obyekt
    };
    const existing = readAuditLog();
    const deduped = record.id ? existing.filter((item) => item.id !== record.id) : existing;
    const next = [record, ...deduped].slice(0, MAX_AUDIT_LOG_ENTRIES);
    localStorage.setItem(AUDIT_LOG_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Audit logging must never block or fail a business mutation.
  }
}
