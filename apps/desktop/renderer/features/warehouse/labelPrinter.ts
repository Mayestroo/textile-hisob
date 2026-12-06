import { getElectronApi } from '../../store/runtimeMode';
import { buildRollLabelHtml, DEFAULT_LABEL_SIZE, type LabelSize } from './rollLabel';
import type { Roll } from './warehouseApi';

// Label printer choice is per computer: the warehouse PC has the sticker printer attached.
const STORAGE_KEY = 'novda.warehouse.labelPrinter.v1';

export interface LabelPrinterSettings extends LabelSize {
  deviceName: string;
  autoPrint: boolean;
}

export interface PrinterInfo { name: string; displayName: string; isDefault: boolean }

export function loadLabelSettings(): LabelPrinterSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const widthMm = Number(saved.widthMm);
    const heightMm = Number(saved.heightMm);
    return {
      deviceName: typeof saved.deviceName === 'string' ? saved.deviceName : '',
      autoPrint: saved.autoPrint !== false,
      widthMm: widthMm >= 20 && widthMm <= 150 ? widthMm : DEFAULT_LABEL_SIZE.widthMm,
      heightMm: heightMm >= 15 && heightMm <= 150 ? heightMm : DEFAULT_LABEL_SIZE.heightMm
    };
  } catch {
    return { deviceName: '', autoPrint: true, ...DEFAULT_LABEL_SIZE };
  }
}

export function saveLabelSettings(settings: LabelPrinterSettings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

export async function listPrinters(): Promise<PrinterInfo[]> {
  const api = getElectronApi() as any;
  if (!api?.listPrinters) return [];
  const result = await api.listPrinters();
  return result?.success ? result.printers || [] : [];
}

/** Prints one sticker. Without a chosen label printer it falls back to the system print dialog. */
export async function printRollLabel(roll: Roll, settings: LabelPrinterSettings = loadLabelSettings(), copies = 1): Promise<void> {
  const api = getElectronApi() as any;
  const html = buildRollLabelHtml(roll, settings);
  if (settings.deviceName && api?.printLabel) {
    const result = await api.printLabel({ html, deviceName: settings.deviceName, widthMm: settings.widthMm, heightMm: settings.heightMm, copies });
    if (!result?.success) throw new Error(`Stiker chiqmadi: ${result?.error || 'printer javob bermadi'}`);
    return;
  }
  if (api?.printHtml) {
    const result = await api.printHtml({ html, title: roll.code });
    if (result && result.success === false && result.failureReason && result.failureReason !== 'cancelled') {
      throw new Error(`Stiker chiqmadi: ${result.failureReason}`);
    }
    return;
  }
  throw new Error('Chop etish faqat desktop dasturda ishlaydi');
}
