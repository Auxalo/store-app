import type { CatalogDB } from "../db";

/**
 * TEST ONLY. fake-indexeddb removes a row's index entries by walking the WHOLE index for every row
 * replaced or deleted (RecordStore.deleteByValue): about 0.3 s a row in a catalog of 30,000, where a
 * browser looks them up. Any update of a few hundred rows then takes a minute and a half, whatever
 * the app does. This gives the fake what an engine has, a list of each row's index entries, so a
 * timing says something about the app's own work. What is stored and answered is unchanged.
 */

interface IndexRecord {
  key: unknown;
  value: unknown;
}
interface RawRecords {
  records: {
    getAllRecords(): Iterable<IndexRecord>;
    delete(record: IndexRecord): void;
  };
  put(record: IndexRecord, noOverwrite?: boolean): unknown;
  deleteByValue(key: unknown): IndexRecord[];
}

const only = (key: unknown): string | null => {
  if (typeof key === "string") return key;
  const { lower, upper } = (key ?? {}) as { lower?: unknown; upper?: unknown };
  return typeof lower === "string" && lower === upper ? lower : null;
};

/** Speeds up index deletes of the catalog's live items (call once they are imported). */
export function indexDeletes(db: CatalogDB): void {
  const store = db.backendDB().transaction("items").objectStore("items");
  const raw = (
    store as unknown as {
      _rawObjectStore: { rawIndexes: Map<string, { records: RawRecords }> };
    }
  )._rawObjectStore;
  for (const { records } of raw.rawIndexes.values()) {
    const byRow = new Map<string, IndexRecord[]>();
    const note = (record: IndexRecord) => {
      const id = String(record.value);
      const list = byRow.get(id);
      if (list) list.push(record);
      else byRow.set(id, [record]);
    };
    for (const record of records.records.getAllRecords()) note(record);
    const put = records.put.bind(records);
    const walk = records.deleteByValue.bind(records);
    records.put = (record, noOverwrite) => {
      note(record);
      return put(record, noOverwrite);
    };
    records.deleteByValue = (key) => {
      const id = only(key);
      if (id === null) return walk(key);
      const gone = byRow.get(id) ?? [];
      byRow.delete(id);
      for (const record of gone) records.records.delete(record);
      return gone;
    };
  }
}
