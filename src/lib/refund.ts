import { divRound } from "./money";
import { stockQty } from "./packs";
import { lineTax, shareDiscount } from "./sale-math";

/**
 * What a customer really paid, line by line, and what comes back when goods are returned.
 * One set of rules for the screen, the device and the server.
 *
 * Quantities that come back are counted in BASE units (milli tablets, not strips): a strip line can
 * come back as 4 tablets now and 6 later. A line or return without a factor (every grocery sale and
 * every older record) has factor 1, so its base quantity is its quantity and nothing changes.
 */

export interface PaidLine {
  /** Milli-units of the line's own unit. */
  qty: number;
  /** Poisha per 1 of the line's unit. */
  unitPrice: number;
  /** Poisha taken off this line. */
  discount?: number;
  /** Tax rate (hundredths of a percent), when the sale had tax. */
  taxRate?: number;
  /** Base units in one of the line's unit (absent = 1). */
  factor?: number | null;
}

/** A line of a return, as the person typed it (in any level) and in base units. */
export interface ReturnedLine {
  itemIndex: number;
  /** Milli-units of the unit it was returned in. */
  qty: number;
  /** Base units in one of that unit; absent on older returns (the sold line's own factor). */
  factor?: number | null;
  /** Milli base units coming back; absent on older returns. */
  qtyBase?: number | null;
  /**
   * Which of the sale line's batches each part goes back to (milli base units adding up to the
   * line's base quantity). Absent on lines without batches and on older returns.
   */
  batches?: ReadonlyArray<{ batchId: string | null; qty: number }> | null;
  /** Put back into stock; absent: the return's own `restock` says (older returns). */
  restock?: boolean | null;
}

/**
 * How many milli base units a return line brings back: its `qtyBase`, else its quantity in the
 * unit it names, else (an older return) in the sold line's own unit.
 */
export function returnLineBase(line: ReturnedLine, itemFactor = 1): number {
  if (typeof line.qtyBase === "number") return line.qtyBase;
  return line.qty * (line.factor ?? itemFactor);
}

const factorAt = (
  items: ArrayLike<{ factor?: number | null }> | undefined,
  index: number,
) => items?.[index]?.factor ?? 1;

/**
 * Shares `amount` (either sign) over values in proportion to them, worked out from the running
 * total so the shares add up to `amount` exactly.
 */
function shareOver(values: number[], amount: number): number[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (amount === 0 || total <= 0) return values.map(() => 0);
  let before = 0;
  let allocated = 0;
  return values.map((v) => {
    before += v;
    const cumulative = divRound(amount * before, total);
    const share = cumulative - allocated;
    allocated = cumulative;
    return share;
  });
}

/**
 * The amount each line of a sale really cost the customer: its price × quantity, less its own
 * discount, less its share of the bill discount (so the lines add up to the sale's total exactly),
 * plus its tax when the tax was added on top of the prices, plus its share of the bill's cash
 * rounding (taken off when the bill was rounded down, added when rounded up), so returning
 * everything gives back exactly what was paid. Without rounding (older sales) nothing changes.
 */
export function lineNets(
  lines: PaidLine[],
  billDiscount: number,
  taxOnTop = false,
  rounding = 0,
): number[] {
  const amounts = lines.map((l) => ({
    qty: l.qty,
    unitPrice: l.unitPrice,
    discount: l.discount ?? 0,
  }));
  const discounted = shareDiscount(amounts, billDiscount);
  const nets = taxOnTop
    ? discounted.map(
        (net, i) => net + lineTax(net, lines[i].taxRate ?? 0, false),
      )
    : discounted;
  if (!rounding) return nets;
  const shares = shareOver(nets, rounding);
  return nets.map((net, i) => Math.max(0, net + shares[i]));
}

/**
 * What goes back for returning `qty` of a line that cost `net` in all and had `itemQty` sold, when
 * `alreadyReturned` of it came back earlier. Worked out from the running total, so the pieces of
 * several returns always add up to exactly `net` and never more. All three quantities are in the
 * same unit: base units for a line sold in packs (itemQty = qty × factor).
 */
export function refundFor(
  net: number,
  itemQty: number,
  alreadyReturned: number,
  qty: number,
): number {
  if (itemQty <= 0) return 0;
  return (
    divRound(net * (alreadyReturned + qty), itemQty) -
    divRound(net * alreadyReturned, itemQty)
  );
}

/**
 * The refund for each requested line of a return (lines of the same item are counted in order).
 * `returnedBefore` is in milli base units (see returnedQuantities); `rounding` is the sale's.
 */
export function refundAmounts(
  items: PaidLine[],
  billDiscount: number,
  returnedBefore: Map<number, number>,
  lines: ReturnedLine[],
  taxOnTop = false,
  rounding = 0,
): number[] {
  const nets = lineNets(items, billDiscount, taxOnTop, rounding);
  const running = new Map(returnedBefore);
  return lines.map((line) => {
    const item = items[line.itemIndex];
    if (!item) return 0;
    const base = returnLineBase(line, item.factor ?? 1);
    const before = running.get(line.itemIndex) ?? 0;
    running.set(line.itemIndex, before + base);
    return refundFor(nets[line.itemIndex], stockQty(item), before, base);
  });
}

/**
 * How much of each line came back through returns, whether or not it went back into stock, in
 * milli base units. `items` (the sale's lines) gives the factor of older returns that do not say.
 */
export function returnedQuantities(
  returns: Array<{ lines: ReturnedLine[] }>,
  items?: ArrayLike<{ factor?: number | null }>,
): Map<number, number> {
  const back = new Map<number, number>();
  for (const r of returns)
    for (const l of r.lines)
      back.set(
        l.itemIndex,
        (back.get(l.itemIndex) ?? 0) +
          returnLineBase(l, factorAt(items, l.itemIndex)),
      );
  return back;
}

/**
 * Which problem a return's lines have, or null: a line that is not on the sale (or names another
 * product), or more of a line coming back than was sold less what already came back. Counted in
 * base units, so 4 tablets of a strip line are checked against the strip's 10.
 */
export function returnLinesProblem(
  items: ArrayLike<{ productId: string; qty: number; factor?: number | null }>,
  returnedBefore: Map<number, number>,
  lines: Array<ReturnedLine & { productId: string }>,
): "INVALID_LINE" | "RETURN_TOO_MUCH" | null {
  const asked = new Map<number, number>();
  for (const line of lines) {
    const item = items[line.itemIndex];
    if (!item || item.productId !== line.productId) return "INVALID_LINE";
    asked.set(
      line.itemIndex,
      (asked.get(line.itemIndex) ?? 0) + returnLineBase(line, item.factor ?? 1),
    );
  }
  for (const [index, base] of asked)
    if (base > stockQty(items[index]) - (returnedBefore.get(index) ?? 0))
      return "RETURN_TOO_MUCH";
  return null;
}

/**
 * Every line has come back in full. Such a sale has nothing left to cancel (the goods and the money
 * were already reversed by the returns), and cancelling it would only make its returns disappear
 * from the reports. `items` are the sale's lines, or their quantities already in base units.
 */
export function isFullyReturned(
  items: Array<number | { qty: number; factor?: number | null }>,
  returns: Array<{ lines: ReturnedLine[] }>,
): boolean {
  if (items.length === 0) return false;
  const lines = items.map((i) => (typeof i === "number" ? {} : i));
  const back = returnedQuantities(returns, lines);
  return items.every(
    (item, index) =>
      (back.get(index) ?? 0) >=
      (typeof item === "number" ? item : stockQty(item)),
  );
}

/**
 * How a refund is settled: part comes off what the customer owes (or what the shop owes a supplier),
 * and the rest is handed over in cash. `credited + cashBack` is the whole refund (both 0 for a company
 * return made with settlement "later", whose money comes with its settlements).
 */
export interface Split {
  cashBack: number;
  credited: number;
}

/**
 * The part of a refund that was paid for with the customer's store credit: it goes back as store
 * credit, never as cash. Spread over the sale in proportion to what has come back, so all the
 * returns of a sale together give back exactly what was used.
 */
export function creditShare(
  creditUsed: number,
  saleTotal: number,
  refundedBefore: number,
  refund: number,
): number {
  if (creditUsed <= 0 || saleTotal <= 0) return 0;
  const upTo = (amount: number) =>
    Math.round((creditUsed * Math.min(amount, saleTotal)) / saleTotal);
  return upTo(refundedBefore + refund) - upTo(refundedBefore);
}

/**
 * What the screen offers first: the store credit the sale used goes back as credit, what the
 * customer still owes is cleared next, and only the rest is handed back (or kept as credit).
 */
export function defaultSplit(
  refund: number,
  balance: number,
  options: { hasParty: boolean; keepAsCredit?: boolean; creditShare?: number },
): Split {
  if (!options.hasParty) return { cashBack: refund, credited: 0 };
  if (options.keepAsCredit) return { cashBack: 0, credited: refund };
  const share = Math.min(options.creditShare ?? 0, refund);
  const offDue = Math.min(refund - share, Math.max(0, balance));
  const credited = share + offDue;
  return { cashBack: refund - credited, credited };
}

/** How a refund is settled, as the person chose it on the return screen. */
export type SettleMode = "cash" | "due" | "advance";

/**
 * The split for the way the person chose:
 *   - cash: handed back in cash (only the part paid with store credit goes back as credit);
 *   - due: taken off what they owe (as much as they owe), the rest in cash;
 *   - advance: all of it kept on their account (store credit / advance with the supplier).
 * Nothing is taken off a due unless "due" was chosen.
 */
export function splitFor(
  refund: number,
  balance: number,
  mode: SettleMode,
  options: { hasParty: boolean; creditShare?: number },
): Split {
  if (!options.hasParty) return { cashBack: refund, credited: 0 };
  const share = Math.min(options.creditShare ?? 0, refund);
  if (mode === "advance") return { cashBack: 0, credited: refund };
  const offDue =
    mode === "due" ? Math.min(refund - share, Math.max(0, balance)) : 0;
  const credited = share + offDue;
  return { cashBack: refund - credited, credited };
}

/**
 * The split a return is saved with. A new return says how much goes back in cash; an older one only
 * said "cash" or "credit", which means all of it one way or the other. Without a person on the
 * invoice (a walk-in sale) there is nobody to credit, so it is all cash.
 */
export function resolveSplit(
  total: number,
  asked: { cashBack?: number; settlement?: "cash" | "credit" | "later" },
  hasParty: boolean,
): Split {
  if (asked.settlement === "later") return { cashBack: 0, credited: 0 };
  if (!hasParty) return { cashBack: total, credited: 0 };
  const cashBack =
    typeof asked.cashBack === "number"
      ? Math.min(total, Math.max(0, asked.cashBack))
      : asked.settlement === "credit"
        ? 0
        : total;
  return { cashBack, credited: total - cashBack };
}

/**
 * The split of a saved return, new or old. A company return made with settlement "later" (plan
 * §9.3) moved no money when it was made: both parts are 0, and its money comes with its
 * settlements (src/lib/company-returns.ts).
 */
export function returnSplit(ret: {
  total: number;
  cashBack?: number;
  credited?: number;
  settlement?: "cash" | "credit" | "later";
}): Split {
  if (ret.settlement === "later") return { cashBack: 0, credited: 0 };
  if (typeof ret.cashBack === "number") {
    const cashBack = Math.min(ret.total, Math.max(0, ret.cashBack));
    return { cashBack, credited: ret.total - cashBack };
  }
  return ret.settlement === "credit"
    ? { cashBack: 0, credited: ret.total }
    : { cashBack: ret.total, credited: 0 };
}

export interface EarlierReturn {
  lines: ReturnedLine[];
  settlement?: "cash" | "credit" | "later";
  cashBack?: number;
  credited?: number;
  restock?: boolean;
  total: number;
}

/**
 * What earlier returns of a sale already did: the quantity of each line put back into stock (milli
 * base units; a line says itself whether it went back, else its return does), and the money taken
 * off the customer's due. Cancelling the sale must reverse only
 * what is left. `items` (the sale's lines) gives the factor of older returns that do not say.
 */
export function returnedOf(
  returns: EarlierReturn[],
  items?: ArrayLike<{ factor?: number | null }>,
) {
  const restocked = new Map<number, number>();
  let credited = 0;
  for (const r of returns) {
    for (const l of r.lines)
      if ((l.restock ?? r.restock) !== false)
        restocked.set(
          l.itemIndex,
          (restocked.get(l.itemIndex) ?? 0) +
            returnLineBase(l, factorAt(items, l.itemIndex)),
        );
    credited += returnSplit(r).credited;
  }
  return { restocked, credited };
}

// ---------------------------------------------------------------------------------------------
// Batches: which of a sold line's allocations a return takes back

/** One allocation of a sold line (see src/lib/batches.ts): a batch (or the pool) and its qty. */
export interface SoldAllocation {
  batchId: string | null;
  /** Milli base units. */
  qty: number;
  expiry?: string;
}

/** What came back earlier from one sold line: its base qty and, when it said, from which batches. */
export interface ReturnedPart {
  /** Milli base units. */
  base: number;
  batches?: ReadonlyArray<{ batchId: string | null; qty: number }> | null;
}

/**
 * The order a return takes a line's allocations back in when it does not say: the latest expiry
 * first (that is what the customer most likely still holds), the pool last.
 */
function returnOrder(allocations: readonly SoldAllocation[]): number[] {
  return allocations
    .map((_, i) => i)
    .sort((a, b) => {
      const ea =
        allocations[a].batchId === null ? "" : (allocations[a].expiry ?? "");
      const eb =
        allocations[b].batchId === null ? "" : (allocations[b].expiry ?? "");
      if (ea !== eb) return ea > eb ? -1 : 1;
      return a - b;
    });
}

/**
 * How much of each allocation of a sold line is still with the customer after earlier returns
 * (milli base units, one number per allocation, in the allocation's order). A return that named
 * its batches takes from those; one that did not, from the latest expiry first.
 */
export function allocationsLeft(
  allocations: readonly SoldAllocation[],
  returned: readonly ReturnedPart[],
): number[] {
  const left = allocations.map((a) => Math.max(0, a.qty));
  const order = returnOrder(allocations);
  const takeInOrder = (qty: number) => {
    let rest = qty;
    for (const i of order) {
      if (rest <= 0) break;
      const n = Math.min(left[i], rest);
      left[i] -= n;
      rest -= n;
    }
  };
  for (const r of returned) {
    if (!r.batches?.length) {
      takeInOrder(r.base);
      continue;
    }
    for (const part of r.batches) {
      let rest = part.qty;
      allocations.forEach((a, i) => {
        if (rest <= 0 || a.batchId !== part.batchId) return;
        const n = Math.min(left[i], rest);
        left[i] -= n;
        rest -= n;
      });
      if (rest > 0) takeInOrder(rest);
    }
  }
  return left;
}

/**
 * Which batches `qtyBase` coming back goes to when the person does not choose: what is still with
 * the customer, the latest expiry first. Parts of the same batch are added together.
 */
export function defaultReturnBatches(
  allocations: readonly SoldAllocation[],
  returned: readonly ReturnedPart[],
  qtyBase: number,
): Array<{ batchId: string | null; qty: number }> {
  const left = allocationsLeft(allocations, returned);
  const parts: Array<{ batchId: string | null; qty: number }> = [];
  let rest = qtyBase;
  for (const i of returnOrder(allocations)) {
    if (rest <= 0) break;
    const n = Math.min(left[i], rest);
    if (n <= 0) continue;
    const same = parts.find((p) => p.batchId === allocations[i].batchId);
    if (same) same.qty += n;
    else parts.push({ batchId: allocations[i].batchId, qty: n });
    rest -= n;
  }
  return parts;
}

/**
 * What is wrong with the batches new return lines of one sold line name, or null: a batch the line
 * was not sold from, or more of a batch than is still with the customer. Lines that name no batch
 * are checked by returnLinesProblem (in base units) only.
 */
export function returnBatchesProblem(
  allocations: readonly SoldAllocation[],
  returned: readonly ReturnedPart[],
  lines: readonly ReturnedPart[],
): "INVALID_BATCH" | "RETURN_TOO_MUCH" | null {
  const left = allocationsLeft(allocations, returned);
  const available = new Map<string | null, number>();
  allocations.forEach((a, i) => {
    available.set(a.batchId, (available.get(a.batchId) ?? 0) + left[i]);
  });
  const asked = new Map<string | null, number>();
  for (const line of lines)
    for (const part of line.batches ?? []) {
      if (!available.has(part.batchId)) return "INVALID_BATCH";
      asked.set(part.batchId, (asked.get(part.batchId) ?? 0) + part.qty);
    }
  for (const [batchId, qty] of asked)
    if (qty > (available.get(batchId) ?? 0)) return "RETURN_TOO_MUCH";
  return null;
}
