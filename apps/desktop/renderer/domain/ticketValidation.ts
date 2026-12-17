import { ModelConfig, Worker, TicketFormState, PrintedPartyRecord, SubmittedTicketRecord } from '../types/workbook';
import { formatTicketDateTime } from '../utils/formatters';


/** A party's exact printed list when it has one (may be non-contiguous). */
function explicitPattaNumbers(party?: { pattaNumbers?: number[]; pattaCount: number } | null): number[] | null {
  return party && Array.isArray(party.pattaNumbers) && party.pattaNumbers.length === party.pattaCount
    ? party.pattaNumbers : null;
}

/** Absolute owned number as-is; a legacy relative 1..count maps to its slot. */
function resolveOwnedPattaNumber(owned: number[], entered: number): number {
  if (owned.includes(entered)) return entered;
  // A short relative number (1..count) is read as a sheet position only when it
  // lies below every owned number; a number inside the list's span that this
  // party does not own belongs to another party and stays out of range.
  return entered >= 1 && entered <= owned.length && entered < Math.min(...owned) ? owned[entered - 1] : entered;
}

function formatOwnedNumbers(owned: number[]): string {
  const sorted = [...owned].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    parts.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j;
  }
  return parts.join(', ');
}

export interface TicketValidationResult {
  isValid: boolean;
  errorType?: 'warning' | 'error';
  title?: string;
  message?: string;
  actualPattaNum?: number;
  filledEntries?: Array<{
    opName: string;
    workerId: number;
    workerNameSnapshot?: string;
    rateSnapshot?: number;
    qty?: number;
  }>;
  partyOwner?: PrintedPartyRecord;
  /** A never-accepted ticket for the same patta, held for allocation review, that this entry corrects. */
  replacesTicket?: SubmittedTicketRecord;
}

export interface TicketPartyStatus {
  partyOwner?: PrintedPartyRecord;
  isNonExistentParty: boolean;
  isWrongModelParty: boolean;
  /** The entered number only matches a closed (finished) party, which takes no new work. */
  isClosedParty?: boolean;
  minPattaForParty: number;
  maxPattaForParty: number;
  actualPattaNum: number;
  isExceededPattaNum: boolean;
  alreadySubmittedTicket?: SubmittedTicketRecord;
  /** Held for allocation review; re-entering the patta replaces it. */
  reviewTicket?: SubmittedTicketRecord;
  hasBlockingError: boolean;
  errorBannerText: string;
}

/**
 * Splits tickets into those that occupy a patta and those held for allocation
 * review. A held ticket was never accepted by the server, so it must not block
 * the operator from entering the same patta again with corrected data.
 */
function splitReviewTickets(tickets: SubmittedTicketRecord[] | undefined) {
  const active: SubmittedTicketRecord[] = [];
  const review: SubmittedTicketRecord[] = [];
  for (const ticket of tickets || []) (ticket.allocationReview ? review : active).push(ticket);
  return { active, review };
}

/** The authoritative per-patta issued quantity of a printed party, if known. */
export function getIssuedPattaQuantity(party: PrintedPartyRecord | null | undefined): number | null {
  const issued = Number(party?.ishSoniPerPatta);
  return Number.isSafeInteger(issued) && issued > 0 ? issued : null;
}

/**
 * Finds the open party a new ticket belongs to. A closed party (finished series,
 * completed month or deleted) never takes new work: after «Partiyani yakunlash»
 * numbering restarts from 1, so an old party with the same number is unrelated.
 * The closed match is returned only so the operator can be told why entry is refused.
 */
export function findTicketPartyOwner(
  printedPartyHistory: PrintedPartyRecord[] | null | undefined,
  modelId: string,
  partyStr: string
): { partyOwner: PrintedPartyRecord | undefined; closedParty: PrintedPartyRecord | undefined } {
  const history = printedPartyHistory || [];
  const party = partyStr.trim();
  const matches = (h: PrintedPartyRecord) => h.modelId === modelId && String(h.partyNumber).trim() === party;
  const partyOwner = history.find((h) => !h.isClosed && matches(h));
  const closedParty = partyOwner ? undefined : history.slice().reverse().find((h) => h.isClosed && matches(h));
  return { partyOwner, closedParty };
}

function closedPartyMessage(partyStr: string, party: PrintedPartyRecord): string {
  const date = party.closedAt ? new Date(party.closedAt) : null;
  const when = date && !Number.isNaN(date.getTime())
    ? ` ${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.${date.getFullYear()} da`
    : '';
  const name = `Partiya ${partyStr} («${party.modelName}»)`;
  // Unfinished parties of a closed month stay open and roll over, so a closed party is one of:
  if (party.isArchived) return `${name}${when} o'chirilgan. O'chirilgan partiyaga ish kiritib bo'lmaydi.`;
  if (party.monthClosedPeriodId && !party.endedAt) {
    return `${name} barcha pattalari kiritilgani uchun oy yopilganda${when} yopilgan. Unda kiritilmagan patta qolmagan — partiya va patta raqamini tekshiring.`;
  }
  return `${name}${when} yakunlangan. Yakunlangan partiyaga ish kiritib bo'lmaydi — joriy turkumdagi partiya raqamini tekshiring.`;
}

export function isDuplicateTicketRecord(
  ticket: SubmittedTicketRecord,
  partyOwner: PrintedPartyRecord | null | undefined,
  modelId: string,
  partyStr: string,
  pattaNumbers: number[]
): boolean {
  const matchPatta = pattaNumbers.some(
    (pNum) => pNum !== undefined && pNum !== null && ticket.pattaNumber === pNum
  );
  if (!matchPatta) return false;

  if (partyOwner?.id && ticket.partyRecordId) {
    return ticket.partyRecordId === partyOwner.id;
  }
  const matchParty = String(ticket.partyNumber || '').trim() === partyStr.trim();
  const matchModel = ticket.modelId === modelId;
  if (partyOwner && !partyOwner.isClosed) {
    return !ticket.isClosed && matchModel && matchParty;
  }
  return matchModel && matchParty;
}

/**
 * Computes party status for UI banner display in PattaView
 */
export function getTicketPartyStatus(
  form: TicketFormState,
  model: ModelConfig,
  printedPartyHistory: PrintedPartyRecord[],
  submittedTickets: SubmittedTicketRecord[],
  options?: { requireTicketValidation?: boolean; strictParty?: boolean; strictPatta?: boolean }
): TicketPartyStatus {
  const strictParty = options?.strictParty ?? options?.requireTicketValidation !== false;
  const strictPatta = options?.strictPatta ?? options?.requireTicketValidation !== false;
  const currentPartyStr = String(form.party || '');
  const currentPattaNum = parseInt(form.patta || '0', 10) || 0;
  const { active: activeTickets, review: reviewTickets } = splitReviewTickets(submittedTickets);
  submittedTickets = activeTickets;

  if (!strictParty && !strictPatta) {
    let alreadySubmittedTicket: SubmittedTicketRecord | undefined;
    if (currentPartyStr && currentPattaNum > 0) {
      alreadySubmittedTicket = (submittedTickets || []).find(
        (s) =>
          s.modelId === model.id &&
          String(s.partyNumber) === currentPartyStr &&
          s.pattaNumber === currentPattaNum
      );
    }
    const reviewTicket = currentPartyStr && currentPattaNum > 0 ? reviewTickets.find((s) =>
      s.modelId === model.id && String(s.partyNumber) === currentPartyStr && s.pattaNumber === currentPattaNum) : undefined;
    const hasBlockingError = !!alreadySubmittedTicket;
    let errorBannerText = '';
    if (alreadySubmittedTicket) {
      errorBannerText = `Partiya ${currentPartyStr}, Patta ${currentPattaNum} allaqachon hisobga kiritilgan (${formatTicketDateTime(alreadySubmittedTicket)} da)!`;
    }

    return {
      partyOwner: undefined,
      isNonExistentParty: false,
      isWrongModelParty: false,
      minPattaForParty: 1,
      maxPattaForParty: 999999,
      actualPattaNum: currentPattaNum || 1,
      isExceededPattaNum: false,
      alreadySubmittedTicket,
      reviewTicket,
      hasBlockingError,
      errorBannerText
    };
  }

  const { partyOwner, closedParty } = findTicketPartyOwner(printedPartyHistory, model.id, currentPartyStr);
  if (closedParty) {
    return {
      partyOwner: undefined,
      isNonExistentParty: false,
      isWrongModelParty: false,
      isClosedParty: true,
      minPattaForParty: 1,
      maxPattaForParty: 1,
      actualPattaNum: currentPattaNum,
      isExceededPattaNum: false,
      alreadySubmittedTicket: undefined,
      reviewTicket: undefined,
      hasBlockingError: true,
      errorBannerText: closedPartyMessage(currentPartyStr, closedParty)
    };
  }

  const isNonExistentParty = strictParty && !partyOwner;
  const isWrongModelParty = strictParty && !!partyOwner && partyOwner.modelId !== model.id;

  const minPattaForParty = partyOwner
    ? (partyOwner.pattaStartNumber ?? (partyOwner.cumulativePattaCount > partyOwner.pattaCount
        ? partyOwner.cumulativePattaCount - partyOwner.pattaCount + 1
        : 1))
    : 1;
  const maxPattaForParty = partyOwner
    ? (partyOwner.pattaEndNumber ?? (partyOwner.cumulativePattaCount || partyOwner.pattaCount))
    : 1;

  const ownedNumbers = explicitPattaNumbers(partyOwner);
  let actualPattaNum = currentPattaNum;
  if (ownedNumbers) {
    actualPattaNum = resolveOwnedPattaNumber(ownedNumbers, currentPattaNum);
  } else if (
    partyOwner &&
    currentPattaNum >= 1 &&
    currentPattaNum <= partyOwner.pattaCount &&
    minPattaForParty > 1 &&
    currentPattaNum < minPattaForParty
  ) {
    actualPattaNum = minPattaForParty + currentPattaNum - 1;
  }

  // Non-contiguous parties own exactly their list: 2743 between 2741 and
  // 2750 belongs to another party even though it is inside min..max.
  const isValidSequential = ownedNumbers
    ? ownedNumbers.includes(currentPattaNum)
    : currentPattaNum >= minPattaForParty && currentPattaNum <= maxPattaForParty;
  const isValidRelative = ownedNumbers
    ? ownedNumbers.includes(actualPattaNum)
    : currentPattaNum >= 1 && currentPattaNum <= (partyOwner?.pattaCount || 0);
  const isExceededPattaNum = strictPatta && !!partyOwner && partyOwner.modelId === model.id && !isValidSequential && !isValidRelative;

  const isArchivedInPreviousPeriod = !!(
    partyOwner &&
    partyOwner.archivedPattaNumbers &&
    (partyOwner.archivedPattaNumbers.includes(actualPattaNum) || partyOwner.archivedPattaNumbers.includes(currentPattaNum))
  );

  const alreadySubmittedTicket = (submittedTickets || []).find((s) =>
    isDuplicateTicketRecord(s, partyOwner, model.id, currentPartyStr, [actualPattaNum, currentPattaNum])
  );

  const reviewTicket = reviewTickets.find((s) =>
    isDuplicateTicketRecord(s, partyOwner, model.id, currentPartyStr, [actualPattaNum, currentPattaNum]));

  const hasBlockingError = isNonExistentParty || isWrongModelParty || isExceededPattaNum || isArchivedInPreviousPeriod || !!alreadySubmittedTicket;

  let errorBannerText = '';
  if (isNonExistentParty) {
    errorBannerText = `Partiya ${currentPartyStr} hali chop etilmagan! Avval «Patta» varag'ida chop eting.`;
  } else if (isWrongModelParty) {
    errorBannerText = `Partiya ${currentPartyStr} «${partyOwner?.modelName}» modeli uchun chiqarilgan!`;
  } else if (isExceededPattaNum && ownedNumbers) {
    errorBannerText = `Partiya ${currentPartyStr} pattalari: ${formatOwnedNumbers(ownedNumbers)} (${partyOwner?.pattaCount} ta)!`;
  } else if (isExceededPattaNum) {
    errorBannerText = minPattaForParty > 1
      ? `Partiya ${currentPartyStr} da pattalar ${minPattaForParty} dan ${maxPattaForParty} gacha (${partyOwner?.pattaCount} ta)!`
      : `Partiya ${currentPartyStr} da jami ${partyOwner?.pattaCount} ta patta bor!`;
  } else if (isArchivedInPreviousPeriod) {
    errorBannerText = `Partiya ${currentPartyStr}, Patta ${currentPattaNum} oldingi yopilgan oyda topshirilgan!`;
  } else if (alreadySubmittedTicket) {
    errorBannerText = `Partiya ${currentPartyStr}, Patta ${currentPattaNum} allaqachon hisobga kiritilgan (${formatTicketDateTime(alreadySubmittedTicket)} da)!`;
  }

  return {
    partyOwner,
    isNonExistentParty,
    isWrongModelParty,
    minPattaForParty,
    maxPattaForParty,
    actualPattaNum,
    isExceededPattaNum,
    alreadySubmittedTicket,
    reviewTicket,
    hasBlockingError,
    errorBannerText
  };
}

/**
 * Validates a ticket prior to submission (Jonatish)
 */
export function validateTicketForSubmission(
  form: TicketFormState,
  model: ModelConfig,
  workers: Worker[],
  printedPartyHistory: PrintedPartyRecord[],
  submittedTickets: SubmittedTicketRecord[],
  options?: { requireTicketValidation?: boolean; strictParty?: boolean; strictPatta?: boolean }
): TicketValidationResult {
  const strictParty = options?.strictParty ?? options?.requireTicketValidation !== false;
  const strictPatta = options?.strictPatta ?? options?.requireTicketValidation !== false;
  const isStrict = strictParty || strictPatta;
  const { active: activeTickets, review: reviewTickets } = splitReviewTickets(submittedTickets);
  submittedTickets = activeTickets;

  const qty = Number(form.qty);
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    return {
      isValid: false,
      errorType: 'warning',
      title: 'Ish sonini kiriting',
      message: 'J3 dagi ish sonini kiriting (musbat butun son).'
    };
  }

  const filledEntries: Array<{
    opName: string;
    workerId: number;
    workerNameSnapshot?: string;
    rateSnapshot?: number;
    qty?: number;
  }> = [];
  const identities = new Set<string>();
  const totals = new Map<string, number>();
  for (const [opName, rawValue] of Object.entries(form.entries)) {
    const allocations = Array.isArray(rawValue)
      ? rawValue
      : rawValue !== '' && rawValue !== undefined && rawValue !== null
        ? [{ workerId: rawValue, qty }]
        : [];
    for (const allocation of allocations) {
      const wVal = typeof allocation === 'object' ? allocation.workerId : allocation;
      const allocationQty = typeof allocation === 'object' ? Number(allocation.qty) : qty;
    if (wVal !== '' && wVal !== undefined && wVal !== null) {
      if (!model.operations.some((operation) => operation.name === opName)) {
        return {
          isValid: false,
          errorType: 'error',
          title: "Noto'g'ri operatsiya",
          message: `«${opName}» ushbu model operatsiyalari ro'yxatida yo'q.`
        };
      }
      let wId = Number(wVal);
      if (!Number.isSafeInteger(wId) || wId <= 0) {
        return {
          isValid: false,
          errorType: 'error',
          title: "Noto'g'ri ishchi kodi",
          message: `Ishchi kodi noto'g'ri: "${wVal}"`
        };
      }
      const matchedWorker = workers.find((w) => w.id === wId);
      if (!matchedWorker) {
        return {
          isValid: false,
          errorType: 'error',
          title: 'Ishchi topilmadi',
          message: `Ishchi topilmadi (hisob varaqda)! Kodi: ${wId}`
        };
      }
      if (!Number.isSafeInteger(allocationQty) || allocationQty <= 0) return { isValid: false, errorType: 'error', title: 'Noto‘g‘ri taqsimot', message: 'Har bir ishchi miqdori musbat butun son bo‘lishi kerak.' };
      const identity = `${opName}\u0000${wId}`;
      if (identities.has(identity)) return { isValid: false, errorType: 'error', title: 'Takroriy taqsimot', message: `«${opName}» operatsiyasida bir ishchini ikki marta kiritib bo‘lmaydi.` };
      identities.add(identity);
      const total = (totals.get(opName) || 0) + allocationQty;
      if (total > qty) return { isValid: false, errorType: 'error', title: 'Miqdor oshib ketdi', message: `«${opName}» taqsimoti ${qty} donadan oshmasligi kerak.` };
      totals.set(opName, total);
      const matchedOp = model.operations.find((operation) => operation.name === opName);
      const rawRate = matchedOp?.rate;
      const numericRate = rawRate === null || rawRate === undefined || String(rawRate).trim() === ''
        ? NaN
        : Number(rawRate);
      filledEntries.push({
        opName,
        workerId: wId,
        workerNameSnapshot: matchedWorker.name,
        ...(Number.isFinite(numericRate) && numericRate >= 0
          ? { rateSnapshot: numericRate } : {}),
        qty: allocationQty
      });
    }
    }
  }

  if (filledEntries.length === 0) {
    return {
      isValid: false,
      errorType: 'warning',
      title: 'Ishchilar kiritilmadi',
      message: "Hech bo'lmaganda bitta operatsiyaga ishchi raqamini kiriting."
    };
  }

  const currentPartyStr = String(form.party || '').trim();
  const pattaText = String(form.patta || '').trim();
  const currentPattaNum = /^\d+$/.test(pattaText) ? Number(pattaText) : 0;

  if (!isStrict) {
    let actualPattaNum = currentPattaNum;
    if (!Number.isSafeInteger(actualPattaNum) || actualPattaNum <= 0) {
      if (!strictPatta) {
        return { isValid: true, actualPattaNum: 0, filledEntries, partyOwner: undefined };
      }
      // Auto-assign next patta number if left blank or 0 in free mode
      const partyKey = currentPartyStr || '1';
      const existingForParty = (submittedTickets || []).filter(
        (s) => s.modelId === model.id && String(s.partyNumber || '1') === partyKey
      );
      const maxExisting = existingForParty.length > 0
        ? Math.max(...existingForParty.map((s) => s.pattaNumber || 0))
        : 0;
      actualPattaNum = maxExisting + 1;
    } else {
      // User explicitly typed a patta number: check if already submitted
      let alreadySubmitted: SubmittedTicketRecord | undefined;
      if (currentPartyStr && actualPattaNum > 0) {
        alreadySubmitted = (submittedTickets || []).find(
          (s) =>
            s.modelId === model.id &&
            String(s.partyNumber) === currentPartyStr &&
            s.pattaNumber === actualPattaNum
        );
      }
      if (alreadySubmitted) {
        return {
          isValid: false,
          errorType: 'error',
          title: 'Bu patta allaqachon kiritilgan!',
          message: `Partiya ${currentPartyStr}, Patta ${actualPattaNum} allaqachon hisobga o'tkazilgan (${formatTicketDateTime(alreadySubmitted)} da, ${alreadySubmitted.qty} dona).`
        };
      }
    }

    const replacesTicket = currentPartyStr && actualPattaNum > 0 ? reviewTickets.find((s) =>
      s.modelId === model.id && String(s.partyNumber) === currentPartyStr && s.pattaNumber === actualPattaNum) : undefined;
    return {
      isValid: true,
      actualPattaNum,
      filledEntries,
      partyOwner: undefined,
      ...(replacesTicket ? { replacesTicket } : {})
    };
  }

  // --- Qat'iy rejim (Strict Mode) checks below ---
  if (strictPatta && (!Number.isSafeInteger(currentPattaNum) || currentPattaNum <= 0)) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Patta raqami xato!',
      message: 'Patta raqamini musbat butun son sifatida kiriting.'
    };
  }

  const { partyOwner, closedParty } = findTicketPartyOwner(printedPartyHistory, model.id, currentPartyStr);
  if (closedParty) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Partiya yakunlangan!',
      message: closedPartyMessage(currentPartyStr, closedParty)
    };
  }

  if (strictParty && !partyOwner) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Partiya topilmadi!',
      message: `Partiya ${currentPartyStr} mavjud emas (hali chop etilmagan)! Avval «Pattalar (Pechat)» varag'ida ushbu partiyani shakllantirib chop eting.`
    };
  }

  if (strictParty && partyOwner && partyOwner.modelId !== model.id) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Model xato!',
      message: `Partiya ${currentPartyStr} «${partyOwner.modelName}» modeli uchun chiqarilgan! Ushbu partiyani «${model.name}» varag'iga kiritib bo'lmaydi. Iltimos, «${partyOwner.modelName}» varag'iga o'tib kiriting.`
    };
  }

  const minPattaForParty = partyOwner?.pattaStartNumber
    ?? (partyOwner ? partyOwner.cumulativePattaCount - partyOwner.pattaCount + 1 : 1);
  const maxPattaForParty = partyOwner?.pattaEndNumber ?? partyOwner?.cumulativePattaCount ?? Number.MAX_SAFE_INTEGER;

  const ownedNumbers = explicitPattaNumbers(partyOwner);
  let actualPattaNum = currentPattaNum;
  if (ownedNumbers) {
    actualPattaNum = resolveOwnedPattaNumber(ownedNumbers, currentPattaNum);
  } else if (
    currentPattaNum >= 1 &&
    currentPattaNum <= (partyOwner?.pattaCount || 0) &&
    minPattaForParty > 1 &&
    currentPattaNum < minPattaForParty
  ) {
    actualPattaNum = minPattaForParty + currentPattaNum - 1;
  }

  if (strictPatta && ownedNumbers && !ownedNumbers.includes(actualPattaNum)) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Patta raqami xato!',
      message: `Partiya ${currentPartyStr} da faqat ${formatOwnedNumbers(ownedNumbers)} pattalar chiqarilgan! Patta ${currentPattaNum} bu partiyaga tegishli emas.`
    };
  }

  if (strictPatta && (actualPattaNum < minPattaForParty || actualPattaNum > maxPattaForParty)) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Patta raqami xato!',
      message: `Partiya ${currentPartyStr} da faqat ${minPattaForParty} dan ${maxPattaForParty} gacha patta chiqarilgan! Patta ${currentPattaNum} mavjud emas.`
    };
  }

  const alreadySubmitted = (submittedTickets || []).find((s) =>
    isDuplicateTicketRecord(s, partyOwner, model.id, currentPartyStr, [actualPattaNum])
  );

  if (alreadySubmitted) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Bu patta allaqachon kiritilgan!',
      message: `Partiya ${currentPartyStr}, Patta ${actualPattaNum} allaqachon hisobga o'tkazilgan (${formatTicketDateTime(alreadySubmitted)} da, ${alreadySubmitted.qty} dona). Bitta patta ikki marta kiritilishi mumkin emas!`
    };
  }

  // A printed patta's quantity is fixed by its issuance. The server refuses a
  // linked ticket whose qty differs and holds it for accountant review, so the
  // mismatch must be caught here. Fewer finished pieces are recorded through
  // smaller worker allocations, not by changing the patta quantity.
  const issuedQty = partyOwner ? getIssuedPattaQuantity(partyOwner) : null;
  if (issuedQty !== null && qty !== issuedQty) {
    return {
      isValid: false,
      errorType: 'error',
      title: 'Ish soni xato!',
      message: `Partiya ${currentPartyStr} har bir pattasi ${issuedQty} dona qilib chiqarilgan, siz ${qty} kiritdingiz. `
        + `Ish sonini ${issuedQty} qiling; kam tikilgan bo‘lsa, ishchilar taqsimotiga kamroq miqdor yozing.`
    };
  }

  const replacesTicket = reviewTickets.find((s) =>
    isDuplicateTicketRecord(s, partyOwner, model.id, currentPartyStr, [actualPattaNum]));
  return {
    isValid: true,
    actualPattaNum,
    filledEntries,
    partyOwner,
    ...(replacesTicket ? { replacesTicket } : {})
  };
}
