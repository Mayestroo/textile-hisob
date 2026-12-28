import React, { useCallback, useEffect, useState } from 'react';
import { Warehouse } from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { warehouseCall, WarehouseError, type FabricType, type WarehouseModel } from './warehouseApi';
import { ReceivingTab } from './tabs/ReceivingTab';
import { StockTab } from './tabs/StockTab';
import { RollsTab } from './tabs/RollsTab';
import { ConsumptionTab } from './tabs/ConsumptionTab';
import { CuttersTab } from './tabs/CuttersTab';
import { ScannersTab } from './tabs/ScannersTab';
import './warehouse.css';

export interface Catalog { models: WarehouseModel[]; fabricTypes: FabricType[] }

export interface WarehouseContext {
  companyId: string;
  catalog: Catalog;
  reloadCatalog: () => Promise<void>;
}

type TabKey = 'kirim' | 'qoldiq' | 'rulonlar' | 'sarf' | 'bichuvchilar' | 'skanerlar';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'kirim', label: 'Kirim (tortish)' },
  { key: 'qoldiq', label: 'Qoldiq' },
  { key: 'rulonlar', label: 'Rulonlar' },
  { key: 'sarf', label: 'Mato sarfi' },
  { key: 'bichuvchilar', label: 'Bichuvchilar' },
  { key: 'skanerlar', label: 'Skanerlar' }
];

/** Fabric warehouse ("Ombor"): weigh and label rolls, see stock, manage cutters and their scanners. */
export const WarehouseView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const [tab, setTab] = useState<TabKey>('kirim');
  const [catalog, setCatalog] = useState<Catalog>({ models: [], fabricTypes: [] });
  const [catalogError, setCatalogError] = useState('');
  const [loaded, setLoaded] = useState(false);

  const reloadCatalog = useCallback(async () => {
    if (!companyId) return;
    try {
      const data = await warehouseCall<Catalog>(companyId, 'GET', '/api/warehouse/catalog');
      setCatalog({ models: data.models || [], fabricTypes: data.fabricTypes || [] });
      setCatalogError('');
    } catch (error) {
      setCatalogError(error instanceof WarehouseError ? error.message : 'Ombor ma’lumotlari yuklanmadi');
    } finally {
      setLoaded(true);
    }
  }, [companyId]);

  useEffect(() => { void reloadCatalog(); }, [reloadCatalog]);

  const context: WarehouseContext = { companyId, catalog, reloadCatalog };

  return (
    <div className="wh-view">
      <header className="wh-header">
        <div className="wh-header-icon">
          <Warehouse size={24} aria-hidden="true" />
        </div>
        <div>
          <h1>Ombor</h1>
          <div className="wh-subtitle">Mato rulonlari: tortish, QR stiker, qoldiq va bichuvga berilishi</div>
        </div>
      </header>
      <nav className="wh-tabs" role="tablist">
        {TABS.map((item) => (
          <button key={item.key} type="button" role="tab" aria-selected={tab === item.key}
            className={`wh-tab ${tab === item.key ? 'active' : ''}`} onClick={() => setTab(item.key)}>
            {item.label}
          </button>
        ))}
      </nav>
      <div className="wh-body">
        {!companyId && <div className="wh-alert wh-alert-error">Korxona aniqlanmadi. Litsenziyani tekshiring.</div>}
        {catalogError && (
          <div className="wh-alert wh-alert-error">
            {catalogError} <button type="button" className="wh-btn-link" onClick={() => void reloadCatalog()}>Qayta urinish</button>
          </div>
        )}
        {companyId && loaded && (
          <>
            {tab === 'kirim' && <ReceivingTab ctx={context} />}
            {tab === 'qoldiq' && <StockTab ctx={context} />}
            {tab === 'rulonlar' && <RollsTab ctx={context} />}
            {tab === 'sarf' && <ConsumptionTab ctx={context} />}
            {tab === 'bichuvchilar' && <CuttersTab ctx={context} />}
            {tab === 'skanerlar' && <ScannersTab ctx={context} />}
          </>
        )}
      </div>
    </div>
  );
};

/** Small shared helper: run an async action, track busy state and a readable error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const run = useCallback(async <T,>(work: () => Promise<T>, success?: string | ((value: T) => string)): Promise<T | undefined> => {
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await work();
      if (success) setNotice(typeof success === 'function' ? success(value) : success);
      return value;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Amal bajarilmadi');
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, notice, setError, setNotice, run };
}

export const Alerts: React.FC<{ error?: string; notice?: string }> = ({ error, notice }) => (
  <>
    {error && <div className="wh-alert wh-alert-error" role="alert">{error}</div>}
    {notice && <div className="wh-alert wh-alert-ok" role="status">{notice}</div>}
  </>
);
