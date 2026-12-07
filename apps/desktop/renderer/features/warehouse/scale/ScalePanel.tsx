import React, { useState } from 'react';
import { BAUD_RATES, type useScale } from './useScale';

type Scale = ReturnType<typeof useScale>;

const STATUS_TEXT: Record<Scale['status'], string> = {
  unsupported: 'Bu kompyuterda tarozini ulab bo‘lmaydi — og‘irlikni qo‘lda yozing.',
  idle: 'Tarozi ulanmagan — og‘irlikni qo‘lda yozing yoki tarozini ulang.',
  choosing: 'Tarozi qaysi portga ulanganini tanlang.',
  connecting: 'Tarozi ulanmoqda…',
  connected: 'Tarozi ulangan.',
  error: 'Tarozi bilan aloqa uzildi.'
};

/** Live scale weight next to the weight field, with port and line settings. */
export const ScalePanel: React.FC<{ scale: Scale }> = ({ scale }) => {
  const [showSettings, setShowSettings] = useState(false);
  const { status, reading, settled, error, ports, settings } = scale;
  const connected = status === 'connected';

  return (
    <div className="wh-scale">
      <div className="wh-row" style={{ alignItems: 'center' }}>
        <div className={`wh-scale-display ${connected ? (settled ? 'settled' : 'moving') : 'off'}`} aria-live="polite">
          {connected && reading ? `${(reading.grams / 1000).toFixed(2)} kg` : '—'}
          <span className="wh-scale-flag">{connected ? (settled ? 'barqaror' : 'kutilmoqda') : 'tarozi'}</span>
        </div>
        <div style={{ flex: 1, minWidth: 220 }}>
          <div style={{ fontSize: 13 }}>{STATUS_TEXT[status]}</div>
          {connected && !scale.armed() && (
            <div className="wh-muted" style={{ fontSize: 12 }}>Rulon saqlandi. Keyingi rulonni qo‘yishdan oldin tarozini bo‘shating.</div>
          )}
          {error && <div style={{ color: 'var(--status-error-text)', fontSize: 12 }}>{error}</div>}
        </div>
        {status !== 'unsupported' && (connected
          ? <button type="button" className="wh-btn" onClick={() => void scale.disconnect()}>Uzish</button>
          : <button type="button" className="wh-btn" disabled={status === 'choosing' || status === 'connecting'} onClick={() => void scale.connect()}>Tarozini ulash</button>)}
        {status !== 'unsupported' && (
          <button type="button" className="wh-btn-link" onClick={() => setShowSettings((v) => !v)}>{showSettings ? 'Yopish' : 'Sozlamalar'}</button>
        )}
      </div>

      {ports.length > 0 && (
        <div className="wh-scale-ports" role="dialog" aria-label="Tarozi porti">
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Tarozi qaysi portda?</div>
          {ports.map((port) => (
            <button key={port.portId} type="button" className="wh-receipt-item" onClick={() => scale.choosePort(port.portId)}>
              <b>{port.portName}</b> {port.displayName && port.displayName !== port.portName ? <span className="wh-muted">· {port.displayName}</span> : null}
            </button>
          ))}
          <button type="button" className="wh-btn" onClick={() => scale.choosePort('')}>Bekor qilish</button>
        </div>
      )}
      {status === 'choosing' && ports.length === 0 && (
        <div className="wh-muted" style={{ fontSize: 12, marginTop: 6 }}>Portlar qidirilmoqda… Agar ro‘yxat chiqmasa, tarozi kabeli ulanganini tekshiring.</div>
      )}

      {showSettings && (
        <div className="wh-row" style={{ marginTop: 10 }}>
          <label className="wh-field" style={{ minWidth: 110 }}><span>Tezlik (baud)</span>
            <select className="wh-select" value={settings.baudRate} onChange={(e) => scale.updateSettings({ baudRate: Number(e.target.value) })}>
              {BAUD_RATES.map((rate) => <option key={rate} value={rate}>{rate}</option>)}
            </select></label>
          <label className="wh-field" style={{ minWidth: 110 }}><span>Format</span>
            <select className="wh-select" value={`${settings.dataBits}${settings.parity[0].toUpperCase()}1`}
              onChange={(e) => {
                const value = e.target.value;
                scale.updateSettings({ dataBits: value.startsWith('7') ? 7 : 8, parity: value[1] === 'E' ? 'even' : value[1] === 'O' ? 'odd' : 'none' });
              }}>
              <option value="8N1">8N1</option>
              <option value="7E1">7E1</option>
              <option value="7O1">7O1</option>
              <option value="8E1">8E1</option>
            </select></label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={settings.reversedEquals} onChange={(e) => scale.updateSettings({ reversedEquals: e.target.checked })} />
            Teskari «=» format (XK3190 kabi indikatorlar)
          </label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={settings.autoConnect} onChange={(e) => scale.updateSettings({ autoConnect: e.target.checked })} />
            Sahifa ochilganda avtomatik ulash
          </label>
          <div className="wh-muted" style={{ fontSize: 12, width: '100%' }}>
            Sozlamani o‘zgartirgandan keyin tarozini «Uzish» va qayta «Tarozini ulash» qiling. Tezlik va format tarozi qo‘llanmasida yoziladi (ko‘pincha 9600, 8N1).
          </div>
        </div>
      )}
    </div>
  );
};
