import React, { useCallback, useEffect, useState } from 'react';
import { getElectronApi } from '../../../store/runtimeMode';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import { warehouseCall, type Scanner } from '../warehouseApi';
import { qrSvgForScreen } from '../rollLabel';

interface Pairing { code: string; qrText: string; expiresAt: string }

/** Pair cutting scanners (Android TSD) by letting them scan a short-lived QR code. */
export const ScannersTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const [scanners, setScanners] = useState<Scanner[]>([]);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [scannerUrl, setScannerUrl] = useState('');
  const [now, setNow] = useState(Date.now());
  const action = useAction();

  const load = useCallback(async () => {
    const data = await warehouseCall<{ scanners: Scanner[] }>(ctx.companyId, 'GET', '/api/warehouse/scanners');
    setScanners(data.scanners);
  }, [ctx.companyId]);

  useEffect(() => { void action.run(load); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const api = getElectronApi() as any;
    void api?.WarehouseScannerUrl?.().then((result: any) => { if (result?.success) setScannerUrl(result.url); });
  }, []);

  // While a pairing code is shown, count down and pick up the new scanner as soon as it pairs.
  useEffect(() => {
    if (!pairing) return undefined;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => { void load().catch(() => {}); }, 4000);
    return () => { window.clearInterval(tick); window.clearInterval(poll); };
  }, [pairing, load]);

  const secondsLeft = pairing ? Math.max(0, Math.round((Date.parse(pairing.expiresAt) - now) / 1000)) : 0;
  useEffect(() => { if (pairing && secondsLeft === 0) setPairing(null); }, [pairing, secondsLeft]);

  const startPairing = () => action.run(async () => {
    const data = await warehouseCall<{ pairing: Pairing }>(ctx.companyId, 'POST', '/api/warehouse/scanner-pairings');
    setPairing(data.pairing);
    setNow(Date.now());
  });

  const revoke = (scanner: Scanner) => {
    if (!window.confirm(`«${scanner.label}» skaneri o‘chirilsinmi? Unda ishlayotganlar darhol chiqariladi.`)) return;
    void action.run(async () => {
      await warehouseCall(ctx.companyId, 'POST', `/api/warehouse/scanners/${encodeURIComponent(scanner.scannerId)}/revoke`);
      await load();
    }, 'Skaner o‘chirildi.');
  };

  return (
    <>
      <div className="wh-card">
        <h2>Yangi skaner ulash</h2>
        <ol style={{ margin: '0 0 12px', paddingLeft: 20, lineHeight: 1.6, fontSize: 14 }}>
          <li>TSD brauzerida bichuv sahifasini oching{scannerUrl ? <>: <b className="wh-code">{scannerUrl}</b></> : ' (serverning /cutting/ manzili)'}.</li>
          <li>Pastdagi «Skaner ulash» tugmasini bosing.</li>
          <li>TSD skaneri bilan ekrandagi QR kodni skanerlang. Kod 10 daqiqa amal qiladi va bir marta ishlaydi.</li>
        </ol>
        <Alerts error={action.error} notice={action.notice} />
        <div className="wh-qr-box">
          {scannerUrl && (
            <div style={{ textAlign: 'center' }}>
              <div dangerouslySetInnerHTML={{ __html: qrSvgForScreen(scannerUrl, 150) }} />
              <div className="wh-muted" style={{ fontSize: 12 }}>Sahifa manzili</div>
            </div>
          )}
          {pairing ? (
            <div style={{ textAlign: 'center' }}>
              <div dangerouslySetInnerHTML={{ __html: qrSvgForScreen(pairing.qrText, 220) }} />
              <div className="wh-pair-code">{pairing.code}</div>
              <div className="wh-muted" style={{ fontSize: 12 }}>
                Ulash kodi · {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')} qoldi
              </div>
            </div>
          ) : (
            <button type="button" className="wh-btn wh-btn-primary wh-btn-big" disabled={action.busy} onClick={() => void startPairing()}>Skaner ulash</button>
          )}
        </div>
      </div>

      <div className="wh-card">
        <h2>Ulangan skanerlar</h2>
        {scanners.length === 0 ? <div className="wh-empty">Hali skaner ulanmagan.</div> : (
          <table className="wh-table">
            <thead><tr><th>Nomi</th><th>Holat</th><th>Ulangan</th><th>Oxirgi faollik</th><th /></tr></thead>
            <tbody>
              {scanners.map((scanner) => (
                <tr key={scanner.scannerId}>
                  <td><b>{scanner.label}</b></td>
                  <td>{scanner.isRevoked ? <span className="wh-badge wh-badge-VOIDED">O‘chirilgan</span> : <span className="wh-badge wh-badge-IN_STOCK">Faol</span>}</td>
                  <td className="wh-muted">{new Date(scanner.createdAt).toLocaleString('ru-RU')}</td>
                  <td className="wh-muted">{scanner.lastSeenAt ? new Date(scanner.lastSeenAt).toLocaleString('ru-RU') : '—'}</td>
                  <td style={{ textAlign: 'right' }}>
                    {!scanner.isRevoked && <button type="button" className="wh-btn wh-btn-danger" onClick={() => revoke(scanner)}>O‘chirish</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
};
