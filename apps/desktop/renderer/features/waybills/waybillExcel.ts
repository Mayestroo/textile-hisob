import XLSX from 'xlsx-js-style';
import {
  formatDateUz,
  formatDateTimeUz,
  formatPackLabelDisplay,
  formatUzPlate,
  groupItemsByPack,
  type BalanceModelRow,
  type WaybillRecord
} from './waybillApi';

const HEADER_STYLE = {
  font: { bold: true, color: { rgb: 'FFFFFF' }, sz: 11 },
  fill: { fgColor: { rgb: '065F46' } },
  alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
  border: {
    top: { style: 'thin', color: { rgb: '064E3B' } },
    bottom: { style: 'thin', color: { rgb: '064E3B' } },
    left: { style: 'thin', color: { rgb: '064E3B' } },
    right: { style: 'thin', color: { rgb: '064E3B' } }
  }
};

const CELL_BORDER = {
  top: { style: 'thin', color: { rgb: 'CBD5E1' } },
  bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
  left: { style: 'thin', color: { rgb: 'CBD5E1' } },
  right: { style: 'thin', color: { rgb: 'CBD5E1' } }
};

export function exportWaybillToExcel(waybill: WaybillRecord): void {
  const rows: any[][] = [];
  rows.push([{ v: `YUK XATI № ${waybill.waybillNo}`, s: { font: { bold: true, sz: 16, color: { rgb: '065F46' } } } }]);
  rows.push([`Sana: ${formatDateUz(waybill.dispatchDate)}`, '', `Yaratilgan: ${formatDateTimeUz(waybill.createdAt)}`]);
  rows.push([`Kimdan: ${waybill.senderCompany}`, '', `Kimga: ${waybill.recipientName}${waybill.recipientPhone ? ` (${waybill.recipientPhone})` : ''}`]);
  rows.push([`Yuboruvchi: ${waybill.senderPerson}`, '', `Qabul qiluvchi: ${waybill.receiverPerson}`]);
  rows.push([`Mashina nomeri: ${formatUzPlate(waybill.vehicleNumber)}`, '', waybill.driverName ? `Haydovchi: ${waybill.driverName}` : '']);
  if (waybill.note) rows.push([`Izoh: ${waybill.note}`]);
  if (waybill.status === 'VOIDED') rows.push([`HOLAT: BEKOR QILINGAN (${waybill.voidReason || ''})`]);
  rows.push([]);

  const showPrices = waybill.showPrices;
  const headerLabels = ['№', 'Model nomi', 'Partiya', 'Rang', 'Razmer', 'Qop №', 'Qop soni', 'Dona'];
  if (showPrices) headerLabels.push('Narx', 'Summa');
  headerLabels.push('Izoh');

  rows.push(headerLabels.map((label) => ({ v: label, s: HEADER_STYLE })));

  for (const item of waybill.items || []) {
    const line: Array<Record<string, unknown>> = [
      { v: item.lineNo, s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: item.modelName, s: { border: CELL_BORDER, font: { bold: true } } },
      { v: item.partyNumber || '', s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: item.color || '', s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: item.size || '', s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: item.packLabel ? formatPackLabelDisplay(item.packLabel) : '', s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: item.packCount ?? '', s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: item.qty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' }, font: { bold: true } } }
    ];
    if (showPrices) {
      line.push(
        { v: item.unitPrice ?? '', s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
        { v: item.lineTotal ?? '', s: { border: CELL_BORDER, alignment: { horizontal: 'right' }, font: { bold: true } } }
      );
    }
    line.push({ v: item.note || '', s: { border: CELL_BORDER } });
    rows.push(line);
  }

  const totalStyle = {
    font: { bold: true, color: { rgb: '065F46' } },
    fill: { fgColor: { rgb: 'ECFDF5' } },
    border: CELL_BORDER
  };
  const totalRow: Array<Record<string, unknown>> = [
    { v: '', s: totalStyle },
    { v: `Jami (${waybill.itemCount} qator)`, s: totalStyle },
    { v: '', s: totalStyle },
    { v: '', s: totalStyle },
    { v: '', s: totalStyle },
    { v: '', s: totalStyle },
    { v: waybill.totalPacks ?? '', s: { ...totalStyle, alignment: { horizontal: 'right' } } },
    { v: waybill.totalQty, s: { ...totalStyle, alignment: { horizontal: 'right' } } }
  ];
  if (showPrices) {
    totalRow.push(
      { v: '', s: totalStyle },
      { v: waybill.totalAmount ?? '', s: { ...totalStyle, alignment: { horizontal: 'right' } } }
    );
  }
  totalRow.push({ v: '', s: totalStyle });
  rows.push(totalRow);

  const packGroups = groupItemsByPack(waybill.items || []);
  if (packGroups.length > 0) {
    rows.push([]);
    rows.push([{ v: `Qoplar tarkibi (${packGroups.length} ta umumiy qop):`, s: { font: { bold: true } } }]);
    for (const g of packGroups) {
      const desc = g.items
        .map((it) => {
          const meta = [it.color, it.size].filter(Boolean).join(', ');
          return `${it.modelName}${meta ? ` (${meta})` : ''} — ${it.qty} dona`;
        })
        .join(' · ');
      rows.push([g.displayLabel, `${desc} (jami ${g.totalQty} dona)`]);
    }
  }

  rows.push([]);
  rows.push([`Topshirdi: ______________________ (${waybill.senderPerson})`, '', '', `Qabul qildi: ______________________ (${waybill.receiverPerson})`]);
  rows.push([`Nazorat SHA-256: ${waybill.payloadSha256.slice(0, 16).toUpperCase()}`]);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 }, { wch: 28 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 12 },
    ...(showPrices ? [{ wch: 14 }, { wch: 16 }] : []),
    { wch: 24 }
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, waybill.waybillNo.slice(0, 31));
  XLSX.writeFile(wb, `Yuk-xati-${waybill.waybillNo}.xlsx`);
}

export function exportBalanceToExcel(
  models: BalanceModelRow[],
  today: string
): void {
  const totals = models.reduce((acc, m) => {
    acc.cut += m.cutQty;
    acc.produced += m.producedQty;
    acc.opening += m.openingQty;
    acc.ret += m.returnQty;
    acc.defect += m.defectQty;
    acc.manual += m.manualAdjustQty;
    acc.dispatched += m.dispatchedQty;
    acc.remaining += m.remainingQty;
    return acc;
  }, { cut: 0, produced: 0, opening: 0, ret: 0, defect: 0, manual: 0, dispatched: 0, remaining: 0 });

  const rows: any[][] = [];
  rows.push([{ v: `JAMI ISH SONLARI VA QOLDIQ (${formatDateUz(today)})`, s: { font: { bold: true, sz: 14, color: { rgb: '065F46' } } } }]);
  rows.push([]);
  const headers = [
    '№', 'Model nomi', 'Bichilgan (info)', 'Jami tikilgan',
    'Boshlang‘ich', 'Qaytgan (+)', 'Brak (−)', 'Tuzatish (±)',
    'Chiqib ketgan', 'Joriy qoldiq', 'Oxirgi yuk xati'
  ];
  rows.push(headers.map((h) => ({ v: h, s: HEADER_STYLE })));

  models.forEach((m, i) => {
    rows.push([
      { v: i + 1, s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } },
      { v: m.name, s: { border: CELL_BORDER, font: { bold: true } } },
      { v: m.cutQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.producedQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.openingQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.returnQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.defectQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.manualAdjustQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.dispatchedQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' } } },
      { v: m.remainingQty, s: { border: CELL_BORDER, alignment: { horizontal: 'right' }, font: { bold: true, color: { rgb: m.remainingQty < 0 ? 'DC2626' : '065F46' } } } },
      { v: m.lastDispatchDate ? formatDateUz(m.lastDispatchDate) : '—', s: { border: CELL_BORDER, alignment: { horizontal: 'center' } } }
    ]);
  });

  const ts = { font: { bold: true, color: { rgb: '065F46' } }, fill: { fgColor: { rgb: 'ECFDF5' } }, border: CELL_BORDER, alignment: { horizontal: 'right' } };
  rows.push([
    { v: '', s: ts },
    { v: `Jami (${models.length} model)`, s: { ...ts, alignment: { horizontal: 'left' } } },
    { v: totals.cut, s: ts },
    { v: totals.produced, s: ts },
    { v: totals.opening, s: ts },
    { v: totals.ret, s: ts },
    { v: totals.defect, s: ts },
    { v: totals.manual, s: ts },
    { v: totals.dispatched, s: ts },
    { v: totals.remaining, s: ts },
    { v: '', s: ts }
  ]);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 }, { wch: 28 }, { wch: 14 }, { wch: 14 },
    { wch: 13 }, { wch: 12 }, { wch: 11 }, { wch: 12 },
    { wch: 14 }, { wch: 14 }, { wch: 15 }
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Jami-ish-sonlari');
  XLSX.writeFile(wb, `Jami-ish-sonlari-${today}.xlsx`);
}
