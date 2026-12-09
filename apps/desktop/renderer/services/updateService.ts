import { AppUpdateInfo, UpdateProgress } from '../types/update';

export const CURRENT_APP_VERSION = import.meta.env.VITE_APP_VERSION as string;

type UpdateBridge = {
  checkAppUpdate?: () => Promise<{ success?: boolean; available?: boolean; version?: string | null }>;
  onUpdateAvailable?: (callback: (info: { version: string }) => void) => () => void;
  downloadAppUpdate?: () => Promise<{ success?: boolean; error?: string }>;
  installAppUpdate?: () => Promise<{ success?: boolean; error?: string }>;
  onUpdateProgress?: (callback: (progress: UpdateProgress) => void) => () => void;
};

function updateBridge(): UpdateBridge | undefined {
  return (window as unknown as { electronAPI?: UpdateBridge }).electronAPI;
}

/**
 * Main process yangilanishni tekshiradi (ishga tushgach va har 6 soatda).
 * Yangi versiya topilsa, onAvailable chaqiriladi. Qaytgan funksiya obunani bekor qiladi.
 */
export function watchForAppUpdates(onAvailable: (update: AppUpdateInfo) => void): () => void {
  const eAPI = updateBridge();
  if (!eAPI?.checkAppUpdate) return () => {};

  const unsubscribe = eAPI.onUpdateAvailable?.((info) => {
    if (info?.version) onAvailable({ version: info.version });
  });
  eAPI.checkAppUpdate()
    .then((status) => {
      if (status?.available && status.version) onAvailable({ version: status.version });
    })
    .catch(() => {});
  return () => unsubscribe?.();
}

/**
 * Tekshirilgan o'rnatuvchini yuklab oladi (fonda allaqachon yuklangan bo'lishi mumkin)
 * va dasturni yopib, jim rejimda o'rnatadi; o'rnatuvchi dasturni qayta ochadi.
 */
export async function startDownloadAndInstall(
  onProgress?: (progress: UpdateProgress) => void
): Promise<{ success: boolean; error?: string }> {
  const eAPI = updateBridge();
  if (!eAPI?.downloadAppUpdate || !eAPI.installAppUpdate) {
    return { success: false, error: 'Yangilanish faqat o\'rnatilgan dasturda ishlaydi' };
  }

  const cleanupProgress = onProgress && eAPI.onUpdateProgress ? eAPI.onUpdateProgress(onProgress) : undefined;
  try {
    const dlResult = await eAPI.downloadAppUpdate();
    if (!dlResult?.success) throw new Error(dlResult?.error || 'Yuklab olishda xatolik yuz berdi');

    const instResult = await eAPI.installAppUpdate();
    if (!instResult?.success) throw new Error(instResult?.error || 'O\'rnatishda xatolik yuz berdi');

    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : 'Yangilanishda xatolik' };
  } finally {
    cleanupProgress?.();
  }
}
