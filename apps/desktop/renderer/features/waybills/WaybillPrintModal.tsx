import React, { useMemo, useState } from 'react';
import { FileSpreadsheet, Printer, X } from 'lucide-react';
import {
  escapeHtml,
  formatDateTimeUz,
  formatDateUz,
  formatInt,
  formatMoney,
  formatPackLabelDisplay,
  groupItemsByPack,
  newOpId,
  splitUzPlate,
  waybillCall,
  WaybillError,
  type WaybillRecord
} from './waybillApi';
import { exportWaybillToExcel } from './waybillExcel';
import { useWorkbookStore } from '../../store/workbookStore';

interface WaybillPrintModalProps {
  waybill: WaybillRecord;
  /** True when previewing an unsaved draft before committing to the server. */
  isDraft?: boolean;
  isReprint?: boolean;
  /** Called once when the user confirms "Saqlash va pechat" on an unsaved draft. */
  onCommit?: () => Promise<WaybillRecord | null>;
  onUpdated?: (updated: WaybillRecord) => void;
  onClose: () => void;
}

function buildCopyHtml(waybill: WaybillRecord, copyLabel: string, reprintBadge: string, isDraft: boolean): string {
  const showPrices = waybill.showPrices;
  const items = waybill.items || [];
  const rowsHtml = items.map((it) => `
    <tr>
      <td class="ctr">${it.lineNo}</td>
      <td class="bold">${escapeHtml(it.modelName)}</td>
      <td class="ctr">${escapeHtml(it.partyNumber || '—')}</td>
      <td class="ctr">${escapeHtml(it.color || '—')}</td>
      <td class="ctr">${escapeHtml(it.size || '—')}</td>
      <td class="${it.packLabel ? 'ctr' : 'num'}">${
        it.packLabel
          ? `<span class="pack-chip">${escapeHtml(formatPackLabelDisplay(it.packLabel))}</span>`
          : (it.packCount !== null && it.packCount !== undefined ? escapeHtml(it.packCount) : '—')
      }</td>
      <td class="num bold">${formatInt(it.qty)}</td>
      ${showPrices ? `
        <td class="num">${it.unitPrice !== null && it.unitPrice !== undefined ? formatMoney(it.unitPrice, waybill.currency) : '—'}</td>
        <td class="num bold">${it.lineTotal !== null && it.lineTotal !== undefined ? formatMoney(it.lineTotal, waybill.currency) : '—'}</td>
      ` : ''}
      <td>${escapeHtml(it.note || '')}</td>
    </tr>
  `).join('');

  const packGroups = groupItemsByPack(items);
  const packGroupsHtml = packGroups.length > 0
    ? `
      <div class="pack-groups-box">
        <div class="pack-groups-title">Qoplar tarkibi (${packGroups.length} ta umumiy qop)</div>
        ${packGroups.map((g) => `
          <div class="pack-group-line">
            <span class="pack-chip">${escapeHtml(g.displayLabel)}</span>
            <span>${g.items.map((it) => {
              const meta = [it.color, it.size].filter(Boolean).join(', ');
              return `${escapeHtml(it.modelName)}${meta ? ` (${escapeHtml(meta)})` : ''} — ${formatInt(it.qty)}`;
            }).join(' · ')} <strong>(jami ${formatInt(g.totalQty)} dona)</strong></span>
          </div>
        `).join('')}
      </div>
    `
    : '';

  const plate = splitUzPlate(waybill.vehicleNumber);
  const plateHtml = plate.isUz
    ? `<span class="plate-box"><span class="plate-reg">${escapeHtml(plate.region)}</span><span class="plate-num">${escapeHtml(plate.number)}</span><span class="plate-uz">UZ</span></span>`
    : `<span class="plate-box"><span class="plate-num">${escapeHtml(plate.number)}</span></span>`;

  const hashPreview = isDraft
    ? 'SAQLANGANDAN KEYIN BERILADI'
    : escapeHtml(waybill.payloadSha256.slice(0, 16).toUpperCase());

  return `
    <section class="wb-print-copy">
      ${isDraft ? '<div class="draft-banner">QORALAMA (OLDINDAN KO‘RISH) — HALI SAQLANMAGAN</div>' : ''}
      ${!isDraft && waybill.status === 'VOIDED' ? `<div class="void-banner">BEKOR QILINGAN — ${escapeHtml(waybill.voidReason || '')}</div>` : ''}
      <div class="copy-top">
        <span class="copy-label">${escapeHtml(copyLabel)}</span>
        ${reprintBadge ? `<span class="reprint-badge">${escapeHtml(reprintBadge)}</span>` : ''}
      </div>
      <div class="doc-header">
        <div class="doc-title">YUK XATI № ${escapeHtml(waybill.waybillNo)}</div>
        <div class="doc-date">Sana: <strong>${escapeHtml(formatDateUz(waybill.dispatchDate))}</strong> · Vaqt: ${isDraft ? 'Saqlash paytida' : escapeHtml(formatDateTimeUz(waybill.createdAt))}</div>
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
          <td class="val">${plateHtml}</td>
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
            <th style="width:74px">Qop №/Soni</th>
            <th style="width:62px">Dona</th>
            ${showPrices ? `<th style="width:88px">Narx</th><th style="width:98px">Summa</th>` : ''}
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
            <td class="num">${waybill.totalPacks !== null && waybill.totalPacks !== undefined ? `${escapeHtml(waybill.totalPacks)} ta` : '—'}</td>
            <td class="num">${formatInt(waybill.totalQty)}</td>
            ${showPrices ? `<td></td><td class="num">${waybill.totalAmount !== null ? formatMoney(waybill.totalAmount, waybill.currency) : '—'}</td>` : ''}
            <td></td>
          </tr>
        </tfoot>
      </table>

      ${packGroupsHtml}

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
        <span>Nazorat kodi: ${hashPreview}</span>
        <span>Novda Hisob-Kitob · ${escapeHtml(waybill.waybillNo)}</span>
      </div>
    </section>
  `;
}

function buildFullHtmlDoc(waybill: WaybillRecord, reprintBadge: string, isDraft: boolean): string {
  const copy1 = buildCopyHtml(waybill, '1-NUSXA — YUBORUVCHI (TOPSHIRDI) UCHUN', reprintBadge, isDraft);
  const copy2 = buildCopyHtml(waybill, '2-NUSXA — QABUL QILUVCHI UCHUN', reprintBadge, isDraft);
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
        padding: 16px;
        font-family: 'Times New Roman', Times, serif;
        color: #000;
        font-size: 10.5pt;
        background: #fff;
      }
      @media print {
        body { padding: 0; }
      }
      .wb-print-copy {
        max-width: 960px;
        margin: 0 auto 24px;
        page-break-after: always;
        break-after: page;
        padding-bottom: 18px;
        border-bottom: 2px dashed #cbd5e1;
      }
      @media print {
        .wb-print-copy {
          max-width: none;
          margin: 0;
          padding-bottom: 6mm;
          border-bottom: none;
        }
      }
      .wb-print-copy:last-child {
        page-break-after: avoid;
        break-after: avoid;
        border-bottom: none;
        margin-bottom: 0;
      }
      .draft-banner {
        border: 2px dashed #d97706;
        background: #fffbeb;
        color: #92400e;
        text-align: center;
        font-weight: bold;
        padding: 5px 10px;
        margin-bottom: 10px;
        font-size: 10.5pt;
        letter-spacing: 0.03em;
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
        vertical-align: middle;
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
      .plate-box {
        display: inline-flex;
        align-items: stretch;
        border: 1.5px solid #000;
        border-radius: 3px;
        font-family: Consolas, 'Courier New', monospace;
        font-size: 9.5pt;
        font-weight: bold;
        letter-spacing: 0.05em;
        vertical-align: middle;
      }
      .plate-reg {
        padding: 1px 5px;
        border-right: 1.5px solid #000;
        background: #f1f5f9;
      }
      .plate-num {
        padding: 1px 7px;
      }
      .plate-uz {
        padding: 1px 4px;
        border-left: 1px solid #666;
        font-size: 7.5pt;
        background: #f1f5f9;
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
      .pack-chip {
        display: inline-block;
        border: 1px solid #334155;
        background: #f1f5f9;
        padding: 1px 5px;
        border-radius: 3px;
        font-size: 8.5pt;
        font-weight: bold;
        white-space: nowrap;
      }
      .pack-groups-box {
        margin-top: 8px;
        border: 1px solid #000;
        padding: 6px 8px;
        font-size: 9pt;
        background: #f8fafc;
      }
      .pack-groups-title {
        font-weight: bold;
        margin-bottom: 4px;
      }
      .pack-group-line {
        display: flex;
        align-items: baseline;
        gap: 6px;
        margin-top: 3px;
        line-height: 1.35;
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
}

export const WaybillPrintModal: React.FC<WaybillPrintModalProps> = ({
  waybill,
  isDraft = false,
  isReprint = false,
  onCommit,
  onUpdated,
  onClose
}) => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const addNotification = useWorkbookStore((s) => s.addNotification);
  const confirmAction = useWorkbookStore((s) => s.confirmAction);
  const [printing, setPrinting] = useState(false);

  const nextPrintNo = (waybill.printCount || 0) + 1;
  const reprintBadge = !isDraft && (isReprint || (waybill.printCount || 0) > 0)
    ? `QAYTA PECHAT #${nextPrintNo}`
    : '';

  const previewHtmlDoc = useMemo(
    () => buildFullHtmlDoc(waybill, reprintBadge, isDraft),
    [waybill, reprintBadge, isDraft]
  );

  const recordEvent = async (
    targetWaybillId: string,
    eventType: 'PRINT_COMPLETED' | 'PRINT_CANCELLED' | 'REPRINTED',
    note: string
  ) => {
    try {
      const res = await waybillCall<{ waybill: WaybillRecord }>(
        companyId,
        'POST',
        `/api/waybills/${encodeURIComponent(targetWaybillId)}/print-events`,
        { opId: newOpId(), eventType, copies: 2, note }
      );
      if (res?.waybill && onUpdated) onUpdated(res.waybill);
    } catch (err) {
      addNotification('warning', 'Tarix ogohlantirishi', err instanceof WaybillError ? err.message : 'Pechat holati yozilmadi.');
    }
  };

  const handleConfirmAndPrint = async () => {
    if (printing) return;
    if (!isDraft && waybill.status === 'VOIDED') {
      addNotification('error', 'Taqiqlangan', 'Bekor qilingan yuk xatini pechat qilish mumkin emas.');
      return;
    }

    setPrinting(true);
    try {
      let activeWaybill = waybill;

      // Preview-first: only save to server and deduct stock when user explicitly confirms here!
      if (isDraft) {
        if (!onCommit) return;
        const saved = await onCommit();
        if (!saved) {
          return;
        }
        activeWaybill = saved;
      }

      const finalHtmlDoc = isDraft
        ? buildFullHtmlDoc(activeWaybill, '', false)
        : previewHtmlDoc;

      const eAPI = (window as { electronAPI?: { printHtml?: (args: { html: string; title: string }) => Promise<{ success?: boolean }> } }).electronAPI;
      if (eAPI?.printHtml) {
        const res = await eAPI.printHtml({
          html: finalHtmlDoc,
          title: `Yuk xati - ${activeWaybill.waybillNo}`
        });
        if (res?.success) {
          const ev = !isDraft && (isReprint || (activeWaybill.printCount || 0) > 0)
            ? 'REPRINTED'
            : 'PRINT_COMPLETED';
          await recordEvent(
            activeWaybill.waybillId,
            ev,
            `2 nusxa pechat qilindi (${ev === 'REPRINTED' ? 'qayta pechat' : 'birinchi pechat'})`
          );
          addNotification('success', 'Pechat qilindi', `${activeWaybill.waybillNo} — 2 nusxa muvaffaqiyatli yuborildi.`);
          onClose();
        } else {
          await recordEvent(activeWaybill.waybillId, 'PRINT_CANCELLED', 'Pechat dialogi bekor qilindi');
          addNotification('info', 'Saqlandi, pechat bekor qilindi', `${activeWaybill.waybillNo} arxivda saqlandi — keyin qayta pechat qilishingiz mumkin.`);
          if (isDraft) onClose();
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
        doc.write(finalHtmlDoc);
        doc.close();
        setTimeout(async () => {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
          const confirmed = await confirmAction({
            title: 'Pechat holati',
            message: `${activeWaybill.waybillNo} (2 nusxa) printerdan muvaffaqiyatli chiqdimi?`,
            confirmText: 'Ha, chiqdi',
            cancelText: 'Bekor qilindi'
          });
          document.body.removeChild(frame);
          if (confirmed) {
            const ev = !isDraft && (isReprint || (activeWaybill.printCount || 0) > 0)
              ? 'REPRINTED'
              : 'PRINT_COMPLETED';
            await recordEvent(activeWaybill.waybillId, ev, '2 nusxa pechat qilindi (brauzer)');
            onClose();
          } else {
            await recordEvent(activeWaybill.waybillId, 'PRINT_CANCELLED', 'Brauzer pechat bekor qilindi');
            if (isDraft) onClose();
          }
        }, 250);
      }
    } finally {
      setPrinting(false);
    }
  };

  return (
    <div className="wb-modal-backdrop" onClick={() => !printing && onClose()}>
      <div
        className="wb-modal wide"
        style={{ width: 'min(1260px, 96vw)', maxWidth: 'min(1260px, 96vw)', height: '94vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wb-modal-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h3>
                {isDraft ? 'Oldindan ko‘rish' : 'Pechat ko‘rinishi'} — {waybill.waybillNo} (2 nusxa)
              </h3>
              {isDraft && (
                <span className="wb-badge wb-badge-PENDING">Hali saqlanmagan</span>
              )}
            </div>
            <div className="wb-subtitle">
              1-nusxa: Yuboruvchi · 2-nusxa: Qabul qiluvchi · {formatDateUz(waybill.dispatchDate)} · {formatInt(waybill.totalQty)} dona
            </div>
          </div>
          <div className="wb-inline-actions">
            {!isDraft && (
              <button
                type="button"
                className="wb-btn"
                onClick={() => exportWaybillToExcel(waybill)}
              >
                <FileSpreadsheet size={15} />
                <span>Excel</span>
              </button>
            )}
            <button
              type="button"
              className="wb-btn wb-btn-primary"
              onClick={() => void handleConfirmAndPrint()}
              disabled={printing || (!isDraft && waybill.status === 'VOIDED')}
            >
              <Printer size={15} />
              <span>
                {printing
                  ? 'Saqlanmoqda...'
                  : isDraft
                    ? 'Saqlash va pechat (2 nusxa)'
                    : 'Pechat qilish (2 nusxa)'}
              </span>
            </button>
            <button
              type="button"
              className="wb-btn"
              onClick={onClose}
              disabled={printing}
            >
              <X size={15} />
              <span>{isDraft ? 'Tahrirlashga qaytish' : 'Yopish'}</span>
            </button>
          </div>
        </div>
        <div className="wb-modal-body" style={{ background: '#475569', padding: 18 }}>
          <iframe
            title={`Yuk xati ${waybill.waybillNo}`}
            sandbox=""
            srcDoc={previewHtmlDoc}
            style={{
              width: '100%',
              height: '100%',
              minHeight: 680,
              border: 'none',
              borderRadius: 8,
              background: '#fff',
              boxShadow: '0 10px 36px rgba(0,0,0,0.38)'
            }}
          />
        </div>
      </div>
    </div>
  );
};
