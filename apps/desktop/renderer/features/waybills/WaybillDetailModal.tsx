import React, { useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Download,
  Printer,
  ShieldCheck,
  X
} from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { useAuthStore } from '../../store/authStore';
import {
  EVENT_LABELS,
  formatDateTimeUz,
  formatDateUz,
  formatInt,
  formatMoney,
  formatPackLabelDisplay,
  groupItemsByPack,
  newOpId,
  PRINT_STATUS_LABELS,
  splitUzPlate,
  waybillCall,
  WaybillError,
  type WaybillRecord
} from './waybillApi';
import { exportWaybillToExcel } from './waybillExcel';

interface WaybillDetailModalProps {
  waybill: WaybillRecord;
  onUpdated: (updated: WaybillRecord) => void;
  onPrint: (waybill: WaybillRecord, isReprint: boolean) => void;
  onClose: () => void;
}

export const WaybillDetailModal: React.FC<WaybillDetailModalProps> = ({
  waybill,
  onUpdated,
  onPrint,
  onClose
}) => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const addNotification = useWorkbookStore((s) => s.addNotification);
  const canVoid = useAuthStore((s) => s.permissions.includes('void:yuk-xati') || s.role === 'admin' || s.permissions.length === 0);

  const [showVoidForm, setShowVoidForm] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState('');

  const handleVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (voidBusy) return;
    if (!voidReason.trim()) {
      setVoidError('Bekor qilish sababini yozish majburiy.');
      return;
    }
    setVoidBusy(true);
    setVoidError('');
    try {
      const res = await waybillCall<{ waybill: WaybillRecord }>(
        companyId,
        'POST',
        `/api/waybills/${encodeURIComponent(waybill.waybillId)}/void`,
        { opId: newOpId(), reason: voidReason.trim() }
      );
      if (res?.waybill) {
        onUpdated(res.waybill);
        addNotification(
          'success',
          'Bekor qilindi',
          `${waybill.waybillNo} bekor qilindi va ${formatInt(waybill.totalQty)} dona qoldiqqa qaytarildi.`
        );
      }
      setShowVoidForm(false);
      setVoidReason('');
    } catch (err) {
      setVoidError(err instanceof WaybillError ? err.message : 'Bekor qilishda xatolik.');
    } finally {
      setVoidBusy(false);
    }
  };

  return (
    <div className="wb-modal-backdrop" onClick={onClose}>
      <div className="wb-modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="wb-modal-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h3 className="wb-mono">{waybill.waybillNo}</h3>
              <span className={`wb-badge wb-badge-${waybill.status}`}>
                {waybill.status === 'VOIDED' ? 'Bekor qilingan' : 'Chiqib ketgan'}
              </span>
              {(waybill.status !== 'VOIDED' || waybill.printCount > 0) && (
                <span className={`wb-badge wb-badge-${waybill.printStatus}`}>
                  {PRINT_STATUS_LABELS[waybill.printStatus]}
                  {waybill.printCount > 0 ? ` (${waybill.printCount}x)` : ''}
                </span>
              )}
            </div>
            <div className="wb-subtitle">
              Sana: {formatDateUz(waybill.dispatchDate)} · Yaratilgan: {formatDateTimeUz(waybill.createdAt)}
            </div>
          </div>
          <button type="button" className="wb-btn wb-btn-sm" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="wb-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {waybill.status === 'VOIDED' && (
            <div className="wb-alert wb-alert-error" style={{ marginBottom: 0 }}>
              <AlertTriangle size={16} />
              <span>
                <strong>Bekor qilingan:</strong> {waybill.voidReason} ({formatDateTimeUz(waybill.voidedAt)})
              </span>
            </div>
          )}

          {/* Header Snapshot Grid */}
          <div className="wb-snapshot-grid">
            <div>
              <div className="wb-muted" style={{ fontSize: 11.5 }}>Kimdan</div>
              <strong>{waybill.senderCompany}</strong>
            </div>
            <div>
              <div className="wb-muted" style={{ fontSize: 11.5 }}>Kimga</div>
              <strong>{waybill.recipientName}</strong>
              {waybill.recipientPhone && <div className="wb-muted">{waybill.recipientPhone}</div>}
            </div>
            <div>
              <div className="wb-muted" style={{ fontSize: 11.5 }}>Yuboruvchi</div>
              <strong>{waybill.senderPerson}</strong>
            </div>
            <div>
              <div className="wb-muted" style={{ fontSize: 11.5 }}>Qabul qiluvchi</div>
              <strong>{waybill.receiverPerson}</strong>
            </div>
            <div>
              <div className="wb-muted" style={{ fontSize: 12, marginBottom: 4 }}>Mashina nomeri</div>
              {(() => {
                const p = splitUzPlate(waybill.vehicleNumber);
                return p.isUz ? (
                  <span className="wb-plate-badge">
                    <span className="wb-plate-badge-region">{p.region}</span>
                    <span className="wb-plate-badge-num">{p.number}</span>
                    <span className="wb-plate-badge-uz">UZ</span>
                  </span>
                ) : (
                  <span className="wb-plate-badge">
                    <span className="wb-plate-badge-num">{p.number}</span>
                  </span>
                );
              })()}
              {waybill.driverName && <div className="wb-muted" style={{ marginTop: 4 }}>{waybill.driverName}</div>}
            </div>
            <div>
              <div className="wb-muted" style={{ fontSize: 11.5 }}>Nazorat xeshi (SHA-256)</div>
              <div className="wb-mono" style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
                <ShieldCheck size={14} color="#047857" />
                {waybill.payloadSha256.slice(0, 16).toUpperCase()}
              </div>
            </div>
          </div>

          {waybill.note && (
            <div className="wb-note-callout">
              <strong>Izoh:</strong> {waybill.note}
            </div>
          )}

          {/* Items Table */}
          <div className="wb-table-wrap">
            <table className="wb-table">
              <thead>
                <tr>
                  <th className="wb-center" style={{ width: 40 }}>№</th>
                  <th>Model</th>
                  <th className="wb-center">Partiya</th>
                  <th className="wb-center">Rang</th>
                  <th className="wb-center">Razmer</th>
                  <th className="wb-num">Qop (№ / soni)</th>
                  <th className="wb-num">Dona</th>
                  {waybill.showPrices && (
                    <>
                      <th className="wb-num">Narx</th>
                      <th className="wb-num">Summa</th>
                    </>
                  )}
                  <th>Izoh</th>
                </tr>
              </thead>
              <tbody>
                {(waybill.items || []).map((it) => (
                  <tr key={it.itemId}>
                    <td className="wb-center wb-muted">{it.lineNo}</td>
                    <td><strong>{it.modelName}</strong></td>
                    <td className="wb-center">{it.partyNumber || '—'}</td>
                    <td className="wb-center">{it.color || '—'}</td>
                    <td className="wb-center">{it.size || '—'}</td>
                    <td className="wb-num">
                      {it.packLabel ? (
                        <span className="wb-pack-badge">{formatPackLabelDisplay(it.packLabel)}</span>
                      ) : (
                        it.packCount ?? '—'
                      )}
                    </td>
                    <td className="wb-num" style={{ fontWeight: 700 }}>{formatInt(it.qty)}</td>
                    {waybill.showPrices && (
                      <>
                        <td className="wb-num">{it.unitPrice !== null ? formatMoney(it.unitPrice, waybill.currency) : '—'}</td>
                        <td className="wb-num" style={{ fontWeight: 700 }}>{it.lineTotal !== null ? formatMoney(it.lineTotal, waybill.currency) : '—'}</td>
                      </>
                    )}
                    <td className="wb-muted" style={{ fontSize: 12.5 }}>{it.note || '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td />
                  <td colSpan={4}>Jami ({waybill.itemCount} qator)</td>
                  <td className="wb-num">{waybill.totalPacks ?? '—'}</td>
                  <td className="wb-num">{formatInt(waybill.totalQty)}</td>
                  {waybill.showPrices && (
                    <>
                      <td />
                      <td className="wb-num">{waybill.totalAmount !== null ? formatMoney(waybill.totalAmount, waybill.currency) : '—'}</td>
                    </>
                  )}
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>

          {/* Mixed bag/sack grouping summary */}
          {(() => {
            const packGroups = groupItemsByPack(waybill.items || []);
            if (packGroups.length === 0) return null;
            return (
              <div className="wb-pack-groups">
                <strong style={{ fontSize: 12.5 }}>
                  Qoplar tarkibi ({packGroups.length} ta umumiy qop)
                </strong>
                {packGroups.map((g) => (
                  <div key={g.key} className="wb-pack-group-row">
                    <span className="wb-pack-badge">{g.displayLabel}</span>
                    <span className="wb-pack-group-items">
                      {g.items.map((it) => {
                        const meta = [it.color, it.size].filter(Boolean).join(', ');
                        return `${it.modelName}${meta ? ` (${meta})` : ''} — ${formatInt(it.qty)} dona`;
                      }).join(' · ')}
                      {' '}
                      <strong>(jami {formatInt(g.totalQty)} dona)</strong>
                    </span>
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Void Form */}
          {showVoidForm && waybill.status === 'ISSUED' && (
            <form onSubmit={(e) => void handleVoid(e)} className="wb-void-box">
              <div style={{ fontWeight: 700, color: 'var(--status-error-text)', marginBottom: 8 }}>
                Yuk xatini bekor qilish — {formatInt(waybill.totalQty)} dona qoldiqqa qaytariladi
              </div>
              {voidError && <div style={{ color: '#b91c1c', fontSize: 12.5, marginBottom: 6 }}>{voidError}</div>}
              <textarea
                className="wb-textarea"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="Bekor qilish sababini yozing (majburiy)..."
                required
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => setShowVoidForm(false)} disabled={voidBusy}>
                  Ortga
                </button>
                <button type="submit" className="wb-btn wb-btn-sm wb-btn-danger" disabled={voidBusy}>
                  {voidBusy ? 'Bekor qilinmoqda...' : 'Tasdiqlash (Bekor qilish)'}
                </button>
              </div>
            </form>
          )}

          {/* Event Timeline */}
          <div>
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, fontWeight: 700 }}>
              Hodisalar xronologiyasi (o‘zgarmas audit)
            </h4>
            <div className="wb-timeline">
              {(waybill.events || []).map((ev) => (
                <div key={ev.eventId} className="wb-timeline-item">
                  <div className={`wb-timeline-dot ${ev.eventType === 'VOIDED' ? 'void' : ev.eventType === 'PRINT_CANCELLED' ? 'warn' : ''}`} />
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <strong>
                        {EVENT_LABELS[ev.eventType] || ev.eventType}
                        {ev.copyNumber ? ` (#${ev.copyNumber})` : ''}
                      </strong>
                      <span className="wb-muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                        {formatDateTimeUz(ev.createdAt)}
                      </span>
                    </div>
                    {ev.note && <div className="wb-muted" style={{ fontSize: 12.5, marginTop: 2 }}>{ev.note}</div>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="wb-modal-footer" style={{ justifyContent: 'space-between' }}>
          <div>
            {canVoid && waybill.status === 'ISSUED' && !showVoidForm && (
              <button type="button" className="wb-btn wb-btn-danger" onClick={() => setShowVoidForm(true)}>
                <Ban size={14} />
                <span>Bekor qilish (Void)</span>
              </button>
            )}
          </div>
          <div className="wb-inline-actions">
            <button type="button" className="wb-btn" onClick={() => exportWaybillToExcel(waybill)}>
              <Download size={14} />
              <span>Excel</span>
            </button>
            {waybill.status === 'ISSUED' && (
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => onPrint(waybill, waybill.printCount > 0)}
              >
                <Printer size={14} />
                <span>{waybill.printCount > 0 ? 'Qayta pechat (2 nusxa)' : 'Pechat qilish (2 nusxa)'}</span>
              </button>
            )}
            <button type="button" className="wb-btn" onClick={onClose}>
              Yopish
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
