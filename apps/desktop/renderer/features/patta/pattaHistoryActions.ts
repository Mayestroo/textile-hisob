import type { PrintedPartyRecord } from '../../types/workbook';
import { appendAuditLog } from '../journal/auditLog';

type PartyReference = Pick<PrintedPartyRecord, 'id' | 'partyNumber'> & { modelName?: string };
type ConfirmOptions = {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  isDanger?: boolean;
};

export async function confirmAndArchivePartyHistoryRecord(
  party: PartyReference,
  confirmAction: (options: ConfirmOptions) => Promise<boolean>,
  archiveParty: (id: string) => Promise<void> | void
): Promise<boolean> {
  const confirmed = await confirmAction({
    title: "Partiyani o'chirish",
    message: `Partiya ${party.partyNumber} ni o'chirishni xohlaysizmi?`,
    confirmText: "Ha, o'chirilsin",
    isDanger: true
  });
  if (!confirmed) return false;
  await archiveParty(party.id);
  appendAuditLog({
    id: `party_delete_${party.id}`,
    amal: "O'chirildi",
    actionType: 'delete',
    obyekt: `${party.modelName ? `${party.modelName} · ` : ''}Partiya ${party.partyNumber}`
  });
  return true;
}
