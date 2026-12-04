import { describe, expect, it } from 'vitest';
import { getTicketPartyStatus, validateTicketForSubmission } from '../ticketValidation';

const model: any = { id: 'model-a', name: 'Model A', operations: [{ id: 'op-sew', name: 'Yeng tikish', rate: 5 }] };
const workers: any[] = [{ id: 1, name: 'Ali' }, { id: 2, name: 'Vali' }];
const printed: any[] = [];

function validate(allocations: Array<{ workerId: number | string; qty: number | string }>) {
  return validateTicketForSubmission({
    date: '2026-11-11', party: '15', patta: '8', color: '', size: '', qty: 100,
    strictParty: false, strictPatta: false, entries: { 'Yeng tikish': allocations }
  }, model, workers, printed, [], { strictParty: false, strictPatta: false });
}

describe('first-time per-worker patta allocations', () => {
  it('accepts a partial initial allocation and retains its worker quantity', () => {
    expect(validate([{ workerId: 1, qty: 40 }])).toMatchObject({
      isValid: true,
      filledEntries: [{ opName: 'Yeng tikish', workerId: 1, qty: 40 }]
    });
  });

  it('accepts a complete 40/60 split and rejects over-allocation or duplicate workers', () => {
    expect(validate([{ workerId: 1, qty: 40 }, { workerId: 2, qty: 60 }]).isValid).toBe(true);
    expect(validate([{ workerId: 1, qty: 40 }, { workerId: 2, qty: 61 }])).toMatchObject({ isValid: false, title: 'Miqdor oshib ketdi' });
    expect(validate([{ workerId: 1, qty: 40 }, { workerId: 1, qty: 60 }])).toMatchObject({ isValid: false, title: 'Takroriy taqsimot' });
  });
});

describe('printed patta quantity must equal its issued quantity', () => {
  const party: any = { id: 'party-205', partyNumber: '205', modelId: 'model-a', modelName: 'Model A', isClosed: false,
    pattaCount: 1, cumulativePattaCount: 680, pattaStartNumber: 680, pattaEndNumber: 680, ishSoniPerPatta: 410, ishSoni: 410 };
  const validatePrinted = (qty: number, allocationQty = qty) => validateTicketForSubmission({
    date: '2026-11-23', party: '205', patta: '680', color: '', size: 'M', qty,
    entries: { 'Yeng tikish': [{ workerId: 1, qty: allocationQty }] }
  } as any, model, workers, [party], [], { strictParty: true, strictPatta: true });

  it('rejects 409 for a party issued at 410 per patta before it reaches the server', () => {
    expect(validatePrinted(409)).toMatchObject({ isValid: false, title: 'Ish soni xato!' });
  });

  it('accepts the issued quantity, with fewer pieces recorded as a smaller allocation', () => {
    expect(validatePrinted(410, 409)).toMatchObject({ isValid: true, partyOwner: { id: 'party-205' } });
  });

  const heldTicket: any = { id: 'held-1', modelId: 'model-a', partyNumber: '205', partyRecordId: 'party-205', pattaNumber: 680,
    qty: 409, status: 'PENDING_SYNC', allocationReview: true, isClosed: false, submittedAt: '2026-11-23T07:34:29Z', entries: [] };
  const form: any = { date: '2026-11-23', party: '205', patta: '680', color: '', size: 'M', qty: 410,
    entries: { 'Yeng tikish': [{ workerId: 1, qty: 410 }] } };

  it('lets a patta held for allocation review be re-entered and reports which ticket it replaces', () => {
    expect(validateTicketForSubmission(form, model, workers, [party], [heldTicket], { strictParty: true, strictPatta: true }))
      .toMatchObject({ isValid: true, replacesTicket: { id: 'held-1' } });
    expect(getTicketPartyStatus(form, model, [party], [heldTicket], { strictParty: true, strictPatta: true }))
      .toMatchObject({ hasBlockingError: false, reviewTicket: { id: 'held-1' } });
  });

  it('still blocks a patta whose ticket is not held for review', () => {
    const accepted = { ...heldTicket, allocationReview: undefined, status: 'CONFIRMED' };
    expect(validateTicketForSubmission(form, model, workers, [party], [accepted], { strictParty: true, strictPatta: true }))
      .toMatchObject({ isValid: false, title: 'Bu patta allaqachon kiritilgan!' });
  });
});

describe('exact patta number lists', () => {
  // After a reset: party 1 [1..3] deleted, party 2 owns [4, 5, 6], party 3 refilled [1, 2, 3, 7].
  const party3: any = { id: 'party-3', partyNumber: '3', modelId: 'model-a', modelName: 'Model A', isClosed: false,
    pattaCount: 4, cumulativePattaCount: 7, pattaStartNumber: 1, pattaEndNumber: 7, pattaNumbers: [1, 2, 3, 7],
    ishSoniPerPatta: 410, ishSoni: 1640 };
  const form = (patta: string): any => ({ date: '2026-12-02', party: '3', patta, color: '', size: 'M', qty: 410,
    entries: { 'Yeng tikish': [{ workerId: 1, qty: 410 }] } });
  const options = { strictParty: true, strictPatta: true };

  it('refuses a number inside the span that belongs to another party instead of mapping it to a sheet', () => {
    expect(validateTicketForSubmission(form('4'), model, workers, [party3], [], options)).toMatchObject({ isValid: false, title: 'Patta raqami xato!' });
    expect(getTicketPartyStatus(form('4'), model, [party3], [], options)).toMatchObject({ hasBlockingError: true });
  });

  it('accepts an owned number', () => {
    expect(validateTicketForSubmission(form('7'), model, workers, [party3], [], options)).toMatchObject({ isValid: true, actualPattaNum: 7 });
  });
});

describe('a closed party never takes new work', () => {
  // After «Partiyani yakunlash» numbering restarts, so an old party 17 is unrelated to new work.
  const oldParty: any = { id: 'old-17', partyNumber: '17', modelId: 'model-a', modelName: 'Model A', isClosed: true,
    closedAt: '2026-10-06T06:15:04.272Z', pattaCount: 3, cumulativePattaCount: 165, pattaStartNumber: 163, pattaEndNumber: 165,
    ishSoniPerPatta: 104, ishSoni: 312 };
  const newParty: any = { ...oldParty, id: 'new-17', isClosed: false, closedAt: undefined,
    pattaCount: 12, pattaStartNumber: 209, pattaEndNumber: 220, cumulativePattaCount: 220 };
  const form = (patta: string): any => ({ date: '2026-11-23', party: '17', patta, color: '', size: 'M', qty: 104,
    entries: { 'Yeng tikish': [{ workerId: 1, qty: 104 }] } });
  const options = { strictParty: true, strictPatta: true };

  it('refuses a patta that only matches a closed party, before it reaches the server', () => {
    const result = validateTicketForSubmission(form('164'), model, workers, [oldParty], [], options);
    expect(result).toMatchObject({ isValid: false, title: 'Partiya yakunlangan!' });
    expect(result.message).toContain('06.10.2026');
    expect(getTicketPartyStatus(form('164'), model, [oldParty], [], options))
      .toMatchObject({ hasBlockingError: true, isClosedParty: true, partyOwner: undefined });
  });

  it('links to the open party of the current series when one has the same number', () => {
    expect(validateTicketForSubmission({ ...form('210'), qty: 104 }, model, workers, [oldParty, newParty], [], options))
      .toMatchObject({ isValid: true, partyOwner: { id: 'new-17' } });
  });
});

describe('parties of a closed month versus finished parties', () => {
  const base: any = { partyNumber: '30', modelId: 'model-a', modelName: 'Model A', pattaCount: 4, cumulativePattaCount: 99,
    pattaStartNumber: 96, pattaEndNumber: 99, ishSoniPerPatta: 91, ishSoni: 364 };
  const form = (patta: string): any => ({ date: '2026-11-28', party: '30', patta, color: '', size: 'M', qty: 91,
    entries: { 'Yeng tikish': [{ workerId: 1, qty: 91 }] } });
  const options = { strictParty: true, strictPatta: true };

  it('still accepts a late patta of an unfinished party carried over from a closed month', () => {
    const carried = { ...base, id: 'carried', isClosed: false, archivedPattaNumbers: [96, 97] };
    expect(validateTicketForSubmission(form('98'), model, workers, [carried], [], options))
      .toMatchObject({ isValid: true, partyOwner: { id: 'carried' } });
  });

  it('names why a closed party refuses work: completed at month close, finished series, deleted', () => {
    const completed = { ...base, id: 'done', isClosed: true, closedAt: '2026-10-07T09:24:35Z', monthClosedPeriodId: 'p-sep' };
    const finished = { ...base, id: 'ended', isClosed: true, closedAt: '2026-10-06T06:15:04Z', endedAt: '2026-10-06T06:15:04Z' };
    const deleted = { ...base, id: 'gone', isClosed: true, isArchived: true, closedAt: '2026-10-06T06:15:04Z' };
    expect(validateTicketForSubmission(form('98'), model, workers, [completed], [], options).message).toContain('oy yopilganda');
    expect(validateTicketForSubmission(form('98'), model, workers, [finished], [], options).message).toContain('yakunlangan');
    expect(validateTicketForSubmission(form('98'), model, workers, [deleted], [], options).message).toContain("o'chirilgan");
  });
});
