import React, { useMemo, useState } from 'react';
import { Printer, X, FileSpreadsheet } from 'lucide-react';
import {
  escapeHtml,
  formatDateTimeUz,
  formatDateUz,
  formatInt,
  formatMoney,
  newOpId,
  waybillCall,
  WaybillError,
  type WaybillRecord
} from './waybillApi';
import { exportWaybillToExcel } from './waybillExcel';
import { useWorkbookStore } from '../../store/workbookStore';

interface WaybillPrintModalProps {
  waybill: WaybillRecord;
  isReprint?: boolean;
  onUpdated?: (updated: WaybillRecord) => void;
  onClose: () => void;
}

function buildCopyHtml(waybill: WaybillRecord, copyLabel: string, reprintBadge: string): string {
  const showPrices = waybill.showPrices;
  const items = waybill.items || [];
  const rowsHtml = items.map((it) => `
    <tr>
      <td class="ctr">${it.lineNo}</td>
      <td class="bold">${escapeHtml(it.modelName)}</td>
      <td class="ctr">${escapeHtml(it.partyNumber || '—')}</td>
      <td class="ctr">${escapeHtml(it.color || '—')}</td>
      <td class="ctr">${escapeHtml(it.size || '—')}</td>
      <td class="num">${it.packCount !== null && it.packCount !== undefined ? escapeHtml(it.packCount) : '—'}</td>
      <td class="num bold">${formatInt(it.qty)}</td>
      ${showPrices ? `
        <td class="num">${it.unitPrice !== null && it.unitPrice !== undefined ? formatMoney(it.unitPrice, waybill.currency) : '—'}</td>
        <td class="num bold">${it.lineTotal !== null && it.lineTotal !== undefined ? formatMoney(it.lineTotal, waybill.currency) : '—'}</td>
      ` : ''}
      <td>${escapeHtml(it.note || '')}</td>
    </tr>
  `).join('');

  return `
    <section class="wb-print-copy">
      ${waybill.status === 'VOIDED' ? `<div class="void-banner">BEKOR QILINGAN — ${escapeHtml(waybill.voidReason || '')}</div>` : ''}
      <div class="copy-top">
        <span class="copy-label">${escapeHtml(copyLabel)}</span>
        ${reprintBadge ? `<span class="reprint-badge">${escapeHtml(reprintBadge)}</span>` : ''}
      </div>
      <div class="doc-header">
        <div class="doc-title">YUK XATI № ${escapeHtml(waybill.waybillNo)}</div>
        <div class="doc-date">Sana: <strong>${escapeHtml(formatDateUz(waybill.dispatchDate))}</strong> · Vaqt: ${escapeHtml(formatDateTimeUz(waybill.createdAt))}</div>
      </div>

      <table class="meta-table">
        <tr>
          <td class="lbl">Kimdan:</td>
          <td class="val"><strong>${escapeHtml(waybill.senderCompany)}</strong></td>
          <td class="lbl">Kimga:</td>
          <td class="val"><strong>${escapeHtml(waybill.recipientName)}</strong>${waybill.recipientPhone ? ` (${escapeHtml(waybill.recipientPhone)})` : ''}</td>
        </tr>
        <tr>
          <td class="lbl">Yuboruvchi:</td>
          <td class="val">${escapeHtml(waybill.senderPerson)}</td>
          <td class="lbl">Qabul qiluvchi:</td>
          <td class="val">${escapeHtml(waybill.receiverPerson)}</td>
        </tr>
        <tr>
          <td class="lbl">Mashina nomeri:</td>
          <td class="val"><strong>${escapeHtml(waybill.vehicleNumber)}</strong></td>
          <td class="lbl">Haydovchi / Izoh:</td>
          <td class="val">${escapeHtml([waybill.driverName, waybill.note].filter(Boolean).join(' · ') || '—')}</td>
        </tr>
      </table>

      <table class="items-table">
        <thead>
          <tr>
            <th style="width:28px">№</th>
            <th>Model nomi</th>
            <th style="width:56px">Partiya</th>
            <th style="width:68px">Rang</th>
            <th style="width:52px">Razmer</th>
            <th style="width:62px">Qop/Pach.</th>
            <th style="width:62px">Dona</th>
            ${showPrices ? `<th style="width:86px">Narx</th><th style="width:96px">Summa</th>` : ''}
            <th style="width:110px">Izoh</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
        <tfoot>
          <tr>
            <td></td>
            <td colspan="4">Jami (${waybill.itemCount} qator)</td>
            <td class="num">${waybill.totalPacks !== null && waybill.totalPacks !== undefined ? escapeHtml(waybill.totalPacks) : '—'}</td>
            <td class="num">${formatInt(waybill.totalQty)}</td>
            ${showPrices ? `<td></td><td class="num">${waybill.totalAmount !== null ? formatMoney(waybill.totalAmount, waybill.currency) : '—'}</td>` : ''}
            <td></td>
          </tr>
        </tfoot>
      </table>

      <div class="signs-row">
        <div class="sign-box">
          <div class="sign-title">Topshirdi (Yuboruvchi)</div>
          <div class="sign-line"></div>
          <div class="sign-name">${escapeHtml(waybill.senderPerson)}</div>
        </div>
        <div class="sign-box">
          <div class="sign-title">Tekshirdi / Haydovchi</div>
          <div class="sign-line"></div>
          <div class="sign-name">${escapeHtml(waybill.driverName || waybill.vehicleNumber)}</div>
        </div>
        <div class="sign-box">
          <div class="sign-title">Qabul qildi</div>
          <div class="sign-line"></div>
          <div class="sign-name">${escapeHtml(waybill.receiverPerson)}</div>
        </div>
      </div>

      <div class="doc-foot">
        <span>Nazorat kodi: ${escapeHtml(waybill.payloadSha256.slice(0, 16).toUpperCase())}</span>
        <span>Novda Hisob-Kitob · ${escapeHtml(waybill.waybillNo)}</span>
      </div>
    </section>
  `;
}

export const WaybillPrintModal: React.FC<WaybillPrintModalProps> = ({
  waybill,
  isReprint = false,
  onUpdated,
  onClose
}) => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const addNotification = useWorkbookStore((s) => s.addNotification);
  const confirmAction = useWorkbookStore((s) => s.confirmAction);
  const [printing, setPrinting] = useState(false);

  const nextPrintNo = (waybill.printCount || 0) + 1;
  const reprintBadge = isReprint || (waybill.printCount || 0) > 0
    ? `QAYTA PECHAT #${nextPrintNo}`
    : '';

  const printHtmlDoc = useMemo(() => {
    const copy1 = buildCopyHtml(waybill, '1-NUSXA — YUBORUVCHI (TOPSHIRDI) UCHUN', reprintBadge);
    const copy2 = buildCopyHtml(waybill, '2-NUSXA — QABUL QILUVCHI UCHUN', reprintBadge);
    return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Yuk xati - ${escapeHtml(waybill.waybillNo)}</title>
    <style>
      @page { size: A4 portrait; margin: 10mm 12mm; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 0;
        font-family: 'Times New Roman', Times, serif;
        color: #000;
        font-size: 10.5pt;
        background: #fff;
      }
      .wb-print-copy {
        page-break-after: always;
        break-after: page;
        padding-bottom: 6mm;
      }
      .wb-print-copy:last-child {
        page-break-after: avoid;
        break-after: avoid;
      }
      .void-banner {
        border: 2px solid #b91c1c;
        color: #b91c1c;
        text-align: center;
        font-weight: bold;
        padding: 4px 8px;
        margin-bottom: 8px;
        font-size: 12pt;
      }
      .copy-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: 8.5pt;
        font-weight: bold;
        letter-spacing: 0.04em;
        border-bottom: 1.5px solid #000;
        padding-bottom: 3px;
        margin-bottom: 10px;
      }
      .reprint-badge {
        border: 1px solid #000;
        padding: 1px 6px;
        font-size: 8pt;
      }
      .doc-header {
        text-align: center;
        margin-bottom: 10px;
      }
      .doc-title {
        font-size: 18pt;
        font-weight: bold;
        letter-spacing: 0.03em;
      }
      .doc-date {
        font-size: 10.5pt;
        margin-top: 3px;
      }
      .meta-table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: 10px;
        font-size: 10pt;
      }
      .meta-table td {
        border: 1px solid #000;
        padding: 5px 7px;
        vertical-align: top;
      }
      .meta-table .lbl {
        width: 14%;
        font-weight: bold;
        background: #f1f5f9;
        white-space: nowrap;
      }
      .meta-table .val {
        width: 36%;
      }
      .items-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 9.8pt;
      }
      .items-table th, .items-table td {
        border: 1px solid #000;
        padding: 5px 6px;
        vertical-align: middle;
      }
      .items-table th {
        background: #e2e8f0;
        font-weight: bold;
        text-align: center;
      }
      .items-table tfoot td {
        background: #f1f5f9;
        font-weight: bold;
      }
      .ctr { text-align: center; }
      .num { text-align: right; white-space: nowrap; }
      .bold { font-weight: bold; }
      .signs-row {
        display: flex;
        justify-content: space-between;
        gap: 24px;
        margin-top: 28px;
      }
      .sign-box {
        flex: 1;
        text-align: center;
      }
      .sign-title {
        font-size: 9.5pt;
        font-weight: bold;
        margin-bottom: 24px;
      }
      .sign-line {
        border-bottom: 1px solid #000;
        margin-bottom: 4px;
      }
      .sign-name {
        font-size: 9pt;
      }
      .doc-foot {
        display: flex;
        justify-content: space-between;
        font-size: 8pt;
        color: #444;
        margin-top: 16px;
        border-top: 1px dashed #999;
        padding-top: 4px;
      }
    </style>
  </head>
  <body>
    ${copy1}
    ${copy2}
  </body>
</html>`;
  }, [waybill, reprintBadge]);

  const recordEvent = async (eventType: 'PRINT_COMPLETED' | 'PRINT_CANCELLED' | 'REPRINTED', note: string) => {
    try {
      const res = await waybillCall<{ waybill: WaybillRecord }>(
        companyId,
        'POST',
        `/api/waybills/${encodeURIComponent(waybill.waybillId)}/print-events`,
        { opId: newOpId(), eventType, copies: 2, note }
      );
      if (res?.waybill && onUpdated) onUpdated(res.waybill);
    } catch (err) {
      addNotification('warning', 'Tarix ogohlantirishi', err instanceof WaybillError ? err.message : 'Pechat holati yozilmadi.');
    }
  };

  const handlePrint = async () => {
    if (printing) return;
    setPrinting(true);
    const eAPI = (window as any).electronAPI;
    try {
      if (eAPI?.printHtml) {
        const res = await eAPI.printHtml({
          html: printHtmlDoc,
          title: `Yuk xati - ${waybill.waybillNo}`
        });
        if (res?.success) {
          const ev = isReprint || (waybill.printCount || 0) > 0 ? 'REPRINTED' : 'PRINT_COMPLETED';
          await recordEvent(ev, `2 nusxa pechat qilindi (${ev === 'REPRINTED' ? 'qayta pechat' : 'birinchi pechat'})`);
          addNotification('success', 'Pechat qilindi', `${waybill.waybillNo} — 2 nusxa muvaffaqiyatli yuborildi.`);
          onClose();
        } else {
          await recordEvent('PRINT_CANCELLED', 'Pechat dialogi bekor qilindi');
          addNotification('info', 'Bekor qilindi', `${waybill.waybillNo} saqlanib qoldi — keyin qayta pechat qilishingiz mumkin.`);
        }
      } else {
        const frame = document.createElement('iframe');
        frame.style.position = 'fixed';
        frame.style.width = '0';
        frame.style.height = '0';
        frame.style.border = '0';
        document.body.appendChild(frame);
        const doc = frame.contentDocument || frame.contentWindow?.document;
        if (!doc) {
          window.print();
          return;
        }
        doc.open();
        doc.write(printHtmlDoc);
        doc.close();
        setTimeout(async () => {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
          const confirmed = await confirmAction({
            title: 'Pechat holati',
            message: `${waybill.waybillNo} (2 nusxa) printerdan muvaffaqiyatli chiqdimi?`,
            confirmText: 'Ha, chiqdi',
            cancelText: 'Bekor qilindi'
          });
          document.body.removeChild(frame);
          if (confirmed) {
            const ev = isReprint || (waybill.printCount || 0) > 0 ? 'REPRINTED' : 'PRINT_COMPLETED';
            await recordEvent(ev, '2 nusxa pechat qilindi (brauzer)');
            onClose();
          } else {
            await recordEvent('PRINT_CANCELLED', 'Brauzer pechat bekor qilindi');
          }
        }, 250);
      }
    } finally {
      setPrinting(false);
    }
  };

  return (
    <div className="wb-modal-backdrop" onClick={() => !printing && onClose()}>
      <div className="wb-modal wide" style={{ maxWidth: 960, height: '90vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="wb-modal-header">
          <div>
            <h3>Pechat ko‘rinishi — {waybill.waybillNo} (2 nusxa)</h3>
            <div className="wb-subtitle">
              1-nusxa: Yuboruvchi · 2-nusxa: Qabul qiluvchi · {formatDateUz(waybill.dispatchDate)} · {formatInt(waybill.totalQty)} dona
            </div>
          </div>
          <div className="wb-inline-actions">
            <button
              type="button"
              className="wb-btn"
              onClick={() => exportWaybillToExcel(waybill)}
            >
              <FileSpreadsheet size={15} />
              <span>Excel</span>
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-primary"
              onClick={() => void handlePrint()}
              disabled={printing}
            >
              <Printer size={15} />
              <span>{printing ? 'Yuborilmoqda...' : 'Pechat qilish (2 nusxa)'}</span>
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              onClick={onClose}
              disabled={printing}
            >
              <X size={15} />
            </button>
          </div>
        </div>
        <div className="wb-modal-body" style={{ background: '#475569', padding: 16 }}>
          <iframe
            title={`Yuk xati ${waybill.waybillNo}`}
            sandbox=""
            srcDoc={printHtmlDoc}
            style={{
              width: '100%',
              height: '100%',
              minHeight: 620,
              border: 'none',
              borderRadius: 6,
              background: '#fff',
              boxShadow: '0 8px 30px rgba(0,0,0,0.35)'
            }}
          />
        </div>
      </div>
    </div>
  );
};
