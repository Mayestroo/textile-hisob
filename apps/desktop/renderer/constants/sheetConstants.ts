export const SYSTEM_SHEETS = {
  UMUMIY: 'Umumiy',
  MODELLAR_JAMI: 'Modellar-jami',
  PATTA: 'Patta',
  PATTA_HISOB: 'Patta-hisob',
  KONVEYER: 'Konveyer',
  OPERATSIYA_NARXLARI: 'Operatsiya-narxlari',
  AMALLAR_JURNALI: 'Amallar-jurnali',
  MODEL_OLCHAMLARI: 'Model-olchamlari',
  KORIB_CHIQISH: 'Korib-chiqish',
  OMBOR: 'Ombor',
  AKSESUARLAR: 'Aksesuarlar',
  YUK_XATI: 'Yuk-xati',
  ISH_SONLARI: 'Ish-sonlari',
  DAVOMAT: 'Davomat',
} as const;

export const SYSTEM_SHEET_NAMES = [
  SYSTEM_SHEETS.UMUMIY,
  SYSTEM_SHEETS.MODELLAR_JAMI,
  SYSTEM_SHEETS.PATTA,
  SYSTEM_SHEETS.PATTA_HISOB,
  SYSTEM_SHEETS.KONVEYER,
  SYSTEM_SHEETS.OPERATSIYA_NARXLARI,
  SYSTEM_SHEETS.AMALLAR_JURNALI,
  SYSTEM_SHEETS.MODEL_OLCHAMLARI,
  SYSTEM_SHEETS.KORIB_CHIQISH,
  SYSTEM_SHEETS.OMBOR,
  SYSTEM_SHEETS.AKSESUARLAR,
  SYSTEM_SHEETS.YUK_XATI,
  SYSTEM_SHEETS.ISH_SONLARI,
  SYSTEM_SHEETS.DAVOMAT,
] as const;

export const DEFAULT_ACTIVE_SHEET = SYSTEM_SHEETS.UMUMIY;

// Davomat oy yopilgandan keyin ishga tushiriladi (yoqish uchun true qiling)
export const DAVOMAT_ENABLED = false;

export const STORAGE_KEY = 'BUXORO_FUTBOLKA_WORKBOOK_V1';
export const ACTIVE_SHEET_STORAGE_KEY = 'novda_active_sheet';
