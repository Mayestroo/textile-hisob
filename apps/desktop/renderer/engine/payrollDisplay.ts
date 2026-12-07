import { ModelConfig, PayrollValuation, Worker } from '../types/workbook';
import { calculateMasterPayroll, calculateModelTotals } from './formulaEngine';
import { formatMoney } from '../utils/formatters';

export function displayedMoney(value: number, ready: boolean, incomplete: boolean): string {
  return !ready ? 'Noma’lum' : `${incomplete ? '≈ ' : ''}${formatMoney(value)}`;
}
type CellRow = { amounts: Array<number | null>; quantities: Array<number | null> };
type ModelCells = { opIndex: Map<string, number>; byWorker: Map<number, CellRow> };

/**
 * Per-cell money and quantity, stored as one small array pair per model and
 * worker. A workbook has ~100k model × worker × operation cells; keeping them
 * in string-keyed records cost most of this function's time on every payroll
 * change, while readers only ever ask for a handful of cells.
 */
function createCellStore(legacy: boolean, key: (modelId: string, workerId: number, opName: string) => string) {
  const models = new Map<string, ModelCells>();
  const lookup = (modelId: string, workerId: number, opName: string) => {
    const entry = models.get(modelId);
    const index = entry?.opIndex.get(opName);
    const row = index === undefined ? undefined : entry!.byWorker.get(workerId);
    return row ? { row, index: index! } : undefined;
  };
  let records: { cellAmounts: Record<string, number | null>; cellQuantities: Record<string, number | null>; unknown: Set<string> } | null = null;
  return {
    /** Starts a model's cells; a repeated operation name resolves to its last column, as a record key would. */
    model(model: ModelConfig): ModelCells {
      const entry: ModelCells = { opIndex: new Map(model.operations.map((op, index) => [op.name, index])), byWorker: new Map() };
      models.set(model.id, entry);
      return entry;
    },
    amount(modelId: string, workerId: number, opName: string): number | null | undefined {
      const cell = lookup(modelId, workerId, opName);
      return cell ? cell.row.amounts[cell.index] : undefined;
    },
    quantity(modelId: string, workerId: number, opName: string): number | null | undefined {
      const cell = lookup(modelId, workerId, opName);
      return cell ? cell.row.quantities[cell.index] : undefined;
    },
    /** A valued cell whose money is unknown (never in a legacy workbook). */
    unknown(modelId: string, workerId: number, opName: string): boolean {
      if (legacy) return false;
      const cell = lookup(modelId, workerId, opName);
      return cell ? cell.row.amounts[cell.index] === null : false;
    },
    /** The previous `key`-indexed shape, built only if something still reads it. */
    records() {
      if (records) return records;
      const built = { cellAmounts: {} as Record<string, number | null>, cellQuantities: {} as Record<string, number | null>, unknown: new Set<string>() };
      for (const [modelId, entry] of models) for (const [workerId, row] of entry.byWorker) for (const [opName, index] of entry.opIndex) {
        const cell = key(modelId, workerId, opName);
        built.cellAmounts[cell] = row.amounts[index];
        built.cellQuantities[cell] = row.quantities[index];
        if (!legacy && row.amounts[index] === null) built.unknown.add(cell);
      }
      return records = built;
    }
  };
}

type CellStore = ReturnType<typeof createCellStore>;

/**
 * Adds the cell readers. The former record fields stay readable for older
 * callers, as non-enumerable getters so nothing builds them by accident.
 */
function withCells<T extends object>(result: T, cells: CellStore) {
  const access = Object.assign(result, {
    cellAmount: cells.amount,
    cellQuantity: cells.quantity,
    isUnknownCell: cells.unknown
  });
  return Object.defineProperties(access, {
    unknown: { get: () => cells.records().unknown, enumerable: false },
    cellAmounts: { get: () => cells.records().cellAmounts, enumerable: false },
    cellQuantities: { get: () => cells.records().cellQuantities, enumerable: false }
  }) as typeof access & {
    /** @deprecated Use isUnknownCell; materializes every cell on first read. */
    readonly unknown: Set<string>;
    /** @deprecated Use cellAmount; materializes every cell on first read. */
    readonly cellAmounts: Record<string, number | null>;
    /** @deprecated Use cellQuantity; materializes every cell on first read. */
    readonly cellQuantities: Record<string, number | null>;
  };
}

const validRate = (value: unknown): value is number | string =>
  (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));

// The read contract is the only money source in a company-bound workbook. The
// optimistic grid remains the editing/quantity source, never an extra wage fact.
export function payrollDisplay(models: ModelConfig[], workers: Worker[], valuationInput: PayrollValuation | null | undefined,
  companyId: string | undefined, periodId: string) {
  // Store hydration can briefly leave older or partially persisted state without a valuation.
  // Treat that as unavailable rather than crashing the renderer while reading companyId.
  const valuation: PayrollValuation = valuationInput || {
    companyId: '', period: null, workers: [], accountingStatus: 'UNAVAILABLE',
    accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN',
  };
  const legacy = !companyId;
  const ready = legacy || (valuation.companyId === companyId && valuation.period?.periodId === periodId
    && valuation.accountingStatus !== 'UNAVAILABLE' && Array.isArray(valuation.workers));
  const key = (modelId: string, workerId: number, opName: string) => JSON.stringify([modelId, workerId, opName]);
  const cells = createCellStore(legacy, key);
  const workerValues = new Map(ready ? valuation.workers.map((w) => [Number(w.workerId), w]) : []);
  const displayModels = [...models];
  const listed = new Set(models.map((model) => model.id));
  if (ready) for (const valued of workerValues.values()) for (const [id, breakdown] of Object.entries(valued.models_breakdown || {})) {
    if (listed.has(id)) continue;
    listed.add(id);
    const historical = breakdown as { name: string; operations: Array<{ name: string; qty: number }> };
    const tariff = valuation.tariffs?.find((item) => String(item.id) === id);
    const quantities: ModelConfig['hisobQuantities'] = {};
    for (const item of workerValues.values()) {
      const own = item.models_breakdown?.[id];
      if (own) quantities[item.workerId] = Object.fromEntries(own.operations.map((op: { name: string; qty: number }) => [op.name, op.qty]));
    }
    displayModels.push({ id, name: historical.name || id, hisobSheetName: `${id}-hisob`,
      title: '', party: '', color: '', size: '', pattaOpsOrder: [],
      operations: (tariff?.operations || historical.operations).map((op, index) => ({ id: `${id}-${index}`, name: op.name,
        rate: 'rate' in op && validRate(op.rate) ? Number(op.rate) : null as unknown as number })),
      hisobQuantities: quantities });
  }
  const modelTotals = Object.fromEntries(displayModels.map((model) => [model.id, calculateModelTotals(model, workers)]));
  const masterReport = calculateMasterPayroll(displayModels, workers);
  const modelPrices: Record<string, number | null> = {};
  const operationRates: Record<string, Record<string, number | null>> = {};
  for (const model of displayModels) {
    const tariff = legacy ? model : valuation.tariffs?.find((item) => String(item.id) === String(model.id));
    const rates = tariff?.operations;
    operationRates[model.id] = Object.fromEntries(model.operations.map((op) => {
      const tariffRate = rates?.find((rate) => rate.name === op.name)?.rate;
      return [op.name, ready && validRate(tariffRate) ? Number(tariffRate) : null];
    }));
    modelPrices[model.id] = ready && Array.isArray(rates) && rates.every((op) => validRate(op.rate))
      ? rates.reduce((sum, op) => sum + Number(op.rate), 0) : null;
  }
  if (legacy) {
    for (const model of displayModels) {
      const modelCells = cells.model(model);
      for (const worker of workers) {
        const quantities = model.operations.map((op) => Number(model.hisobQuantities?.[worker.id]?.[op.name] || 0));
        const amounts = model.operations.map((op, opIndex) => quantities[opIndex] * Number(op.rate || 0));
        modelCells.byWorker.set(worker.id, { amounts, quantities });
      }
    }
    const workerMoneyReady = new Set(masterReport.workers.map((row) => row.workerId));
    return withCells({ modelTotals, masterReport, displayModels, ready: true, reportReady: true, workerMoneyReady,
      manualMoneyReady: new Set<number>(),
      legacy: true, key, modelPrices,
      operationRates, closed: false, incomplete: true, label: 'Eski ish daftari: hisob taxminiy' }, cells);
  }

  const modelAmounts: Record<string, number> = {};
  type ValuedLine = { name: string; amount: number | null; qty: number };
  const NO_LINES: ValuedLine[] = [];
  for (const model of displayModels) {
    const modelCells = cells.model(model);
    const totals = modelTotals[model.id];
    totals.grandTotalAmount = 0;
    totals.grandTotalQuantity = 0;
    for (const op of model.operations) {
      totals.operations[op.name].totalAmount = 0;
      totals.operations[op.name].totalQuantity = 0;
    }
    for (const worker of workers) {
      const byModel = workerValues.get(worker.id)?.models_breakdown?.[model.id];
      totals.workerTotals[worker.id] ||= { workerId: worker.id, totalPieces: 0, totalEarnings: 0 };
      totals.workerTotals[worker.id].totalEarnings = ready ? Number(byModel?.earnings || 0) : 0;
      // This worker's valued lines for the model, by operation name, in their
      // original order (what `operations.filter((line) => line.name === name)` gave).
      const linesByName = new Map<string, ValuedLine[]>();
      const valuedLines: ValuedLine[] | undefined = byModel?.operations;
      if (valuedLines) for (const line of valuedLines) {
        const group = linesByName.get(line.name);
        if (group) group.push(line);
        else linesByName.set(line.name, [line]);
      }
      const row: CellRow = { amounts: new Array(model.operations.length), quantities: new Array(model.operations.length) };
      modelCells.byWorker.set(worker.id, row);
      for (let opIndex = 0; opIndex < model.operations.length; opIndex += 1) {
        const op = model.operations[opIndex];
        const lines: ValuedLine[] = linesByName.get(op.name) || NO_LINES;
        if (!ready || !workerValues.has(worker.id)) {
          row.amounts[opIndex] = null; row.quantities[opIndex] = null;
        } else {
          const quantity = lines.reduce((sum, line) => sum + Number(line.qty || 0), 0);
          row.quantities[opIndex] = quantity;
          if (lines.some((line) => line.amount === null)) {
            row.amounts[opIndex] = null;
          } else {
            const amount = lines.reduce((sum, line) => sum + Number(line.amount), 0);
            row.amounts[opIndex] = amount;
            totals.operations[op.name].totalAmount += amount;
          }
          totals.operations[op.name].totalQuantity += quantity || 0;
          totals.grandTotalQuantity += quantity || 0;
        }
      }
      totals.grandTotalAmount += totals.workerTotals[worker.id].totalEarnings;
    }
    modelAmounts[model.id] = totals.grandTotalAmount;
  }
  masterReport.modelTotals = modelAmounts;
  masterReport.totalUmumiy = 0;
  masterReport.totalPieceworkGross = 0;
  masterReport.totalOklad = 0;
  masterReport.totalFoiz = 0;
  masterReport.totalMagazin = 0;
  masterReport.totalStaj = 0;
  masterReport.totalAvans = 0;
  masterReport.totalJarima = 0;
  masterReport.totalSofFoyda = 0;
  const workerMoneyReady = new Set<number>();
  const manualMoneyReady = new Set<number>();
  let reportReady = ready;
  for (const row of masterReport.workers) {
    const valued = workerValues.get(row.workerId);
    if (!ready || !valued) {
      reportReady = false;
      row.pieceworkGross = 0;
      row.oklad = 0;
      row.foiz = 0;
      row.magazin = 0;
      row.umumiy = 0;
      row.staj = 0;
      row.avans = 0;
      row.jarima = 0;
      row.sofFoyda = 0;
      row.earningsByModel = Object.fromEntries(displayModels.map((model) => [model.id, 0]));
      continue;
    }
    workerMoneyReady.add(row.workerId);
    manualMoneyReady.add(row.workerId);
    row.earningsByModel = Object.fromEntries(displayModels.map((model) => [model.id,
      Number(valued.models_breakdown?.[model.id]?.earnings || 0)]));
    row.pieceworkGross = Number(valued.pieceworkGross ?? valued.gross ?? 0);
    row.oklad = Number(valued.oklad ?? 0);
    row.magazin = Number(valued.magazin ?? 0);
    row.umumiy = Number(valued.gross ?? (row.pieceworkGross + row.oklad));
    row.foiz = Number(valued.foiz ?? Math.round(row.pieceworkGross * 0.01));
    row.staj = Number(valued.staj ?? 0);
    row.avans = Number(valued.avans ?? 0);
    row.jarima = Number(valued.jarima ?? 0);
    row.sofFoyda = Number(valued.net ?? (row.umumiy - row.foiz - row.magazin - row.avans - row.staj - row.jarima));
    masterReport.totalUmumiy += row.umumiy;
    masterReport.totalPieceworkGross += row.pieceworkGross;
    masterReport.totalOklad += row.oklad;
    masterReport.totalFoiz += row.foiz;
    masterReport.totalMagazin += row.magazin;
    masterReport.totalStaj += row.staj;
    masterReport.totalAvans += row.avans;
    masterReport.totalJarima += row.jarima;
    masterReport.totalSofFoyda += row.sofFoyda;
  }
  const incomplete = !reportReady || valuation.accountingStatus !== 'COMPLETE' || valuation.syncStatus !== 'CURRENT';
  const missingRate = valuation.accountingReasons?.some((reason) =>
    ['UNKNOWN_HISTORICAL_RATE', 'UNKNOWN_CURRENT_RATE', 'CLOSED_TARIFF_UNAVAILABLE'].includes(reason));
  const label = !ready || !reportReady ? 'Ishchi yoki hisob ma’lumoti yuklanmagan — summa noma’lum' : missingRate
    ? 'Noma’lum tarif: ko‘rsatilgan summa faqat aniqlangan qism; yakuniy ish haqi emas' : incomplete
      ? 'Taxminiy hisob: sinxronlash / tarixiy ma’lumotlar to‘liq tasdiqlanmagan'
      : valuation.feedEvidence?.status === 'APPLIED_AS_OF'
        ? `Server holati (cursor ${valuation.feedEvidence.asOfCursor}) bo‘yicha` : '';
  return withCells({ modelTotals, masterReport, displayModels, ready, reportReady, workerMoneyReady, manualMoneyReady,
    legacy: false, key, modelPrices,
    operationRates, closed: ready && valuation.period?.isClosed === true, incomplete, label }, cells);
}
