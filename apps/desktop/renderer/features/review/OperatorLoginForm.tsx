import React, { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { getElectronApi } from '../../store/runtimeMode';

/**
 * Signs an admin/accountant server operator in on this device. Reviewing and
 * cancelling held allocations is authorized by this operator session, not by
 * the desktop role alone. The session lasts 8 hours on this device.
 */
export const OperatorLoginForm: React.FC<{ companyId: string; onSignedIn: () => void; reason?: string }> = ({ companyId, onSignedIn, reason }) => {
  const [operatorId, setOperatorId] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const api = getElectronApi() as any;
    if (typeof api?.OperatorLogin !== 'function') { setError('Bu versiyada operator kirishi mavjud emas.'); return; }
    setBusy(true); setError('');
    try {
      const result = await api.OperatorLogin(companyId, operatorId.trim(), password);
      if (!result?.success) {
        const code = result?.code || '';
        setError(code === 'OPERATOR_LOGIN_THROTTLED'
          ? 'Juda ko‘p noto‘g‘ri urinish. Birozdan keyin qayta urinib ko‘ring.'
          : code === 'OPERATOR_AUTH_REJECTED'
            ? 'Login yoki parol noto‘g‘ri, yoki operator bu kompaniyaga tegishli emas.'
            : (typeof result?.error === 'string' ? result.error : 'Kirish amalga oshmadi.'));
        return;
      }
      setPassword('');
      onSignedIn();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Kirish amalga oshmadi.');
    } finally { setBusy(false); }
  };

  return (
    <form onSubmit={(e) => void submit(e)} aria-label="Operator sifatida kirish" className="ar-login-card">
      <div className="ar-login-title">
        <KeyRound size={20} aria-hidden="true" />
        <strong>Admin / hisobchi sifatida kiring</strong>
      </div>
      <p className="ar-login-desc">
        {reason || 'Boshqa kompyuterlardagi pattalarni ko‘rish va bekor qilish uchun server operatori login va paroli kerak. Sessiya shu kompyuterda 8 soat amal qiladi.'}
      </p>
      <div className="ar-login-row">
        <input aria-label="Operator login" placeholder="Login" value={operatorId} autoComplete="username"
          className="ar-input" onChange={(e) => setOperatorId(e.target.value)} disabled={busy} style={{ minWidth: 200 }} />
        <input aria-label="Operator paroli" placeholder="Parol" type="password" value={password} autoComplete="current-password"
          className="ar-input" onChange={(e) => setPassword(e.target.value)} disabled={busy} style={{ minWidth: 200 }} />
        <button type="submit" className="ar-btn ar-btn-primary" disabled={busy || !operatorId.trim() || !password}>{busy ? 'Tekshirilmoqda…' : 'Kirish'}</button>
      </div>
      {error && <p role="alert" className="ar-alert ar-alert-error">{error}</p>}
    </form>
  );
};
