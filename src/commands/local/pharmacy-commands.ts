import {
  medicineCreate,
  medicineQuickAdd,
  medicineUpdate,
  productRebase,
} from "./medicine";
import type { LocalHandler } from "./registry";
import { shortListAdd, shortListClose, shortListUpdate } from "./short-list";
import { stockCount } from "./stock-count";

/** The commands only a pharmacy runs. */
export type PharmacyCommand =
  | "medicine.create"
  | "medicine.update"
  | "medicine.quickAdd"
  | "product.rebase"
  | "stock.count"
  | "shortList.add"
  | "shortList.update"
  | "shortList.close";

/**
 * Their handlers, loaded by the first of them (src/commands/local/run.ts, before its transaction),
 * so a grocery's phone does not download them. The offline files of every shop have them.
 */
export const pharmacyCommands: {
  [T in PharmacyCommand]: LocalHandler<T>;
} = {
  "medicine.create": medicineCreate,
  "medicine.update": medicineUpdate,
  "medicine.quickAdd": medicineQuickAdd,
  "product.rebase": productRebase,
  "stock.count": stockCount,
  "shortList.add": shortListAdd,
  "shortList.update": shortListUpdate,
  "shortList.close": shortListClose,
};
