// The in-memory IndexedDB of the seed's simulated device, made quick enough for months of sales.
//
// fake-indexeddb 6 looks through a WHOLE index every time a record is overwritten (its RecordStore
// .deleteByValue), so each sale costs more the more products there are. This keeps, next to each
// index, which entries belong to which record, and gives the same answer from there. It also never
// forgets a finished transaction, and reads the whole list on every new one: finished ones are dropped
// here. Only for scripts: the app and the tests use the package as it is.
import "fake-indexeddb/auto";

const inside = async (file) =>
  (await import(new URL(file, import.meta.resolve("fake-indexeddb")).href))
    .default;
const RecordStore = await inside("./lib/RecordStore.js");
const FDBDatabase = await inside("./FDBDatabase.js");

const { transaction } = FDBDatabase.prototype;
FDBDatabase.prototype.transaction = function (...args) {
  const raw = this._rawDatabase;
  if (raw.transactions.length > 50)
    raw.transactions = raw.transactions.filter((t) => t._state !== "finished");
  return transaction.apply(this, args);
};

const { put, deleteByValue, clear } = RecordStore.prototype;
const del = RecordStore.prototype.delete;

/** Index → primary key → its entries. (An index's values are primary keys; a table's are records.) */
const entries = new WeakMap();
const isKey = (v) => typeof v === "string" || typeof v === "number";
const forget = (store, record) => {
  if (isKey(record?.value))
    entries.get(store)?.get(record.value)?.delete(record);
};

RecordStore.prototype.put = function (record, noOverwrite) {
  const replaced = put.call(this, record, noOverwrite);
  if (replaced) forget(this, replaced);
  if (isKey(record.value)) {
    if (!entries.has(this)) entries.set(this, new Map());
    const byKey = entries.get(this);
    const own = byKey.get(record.value);
    if (own) own.add(record);
    else byKey.set(record.value, new Set([record]));
  }
  return replaced;
};
RecordStore.prototype.delete = function (key) {
  const gone = del.call(this, key);
  for (const record of gone) forget(this, record);
  return gone;
};
RecordStore.prototype.deleteByValue = function (key) {
  if (!isKey(key)) {
    const gone = deleteByValue.call(this, key);
    for (const record of gone) forget(this, record);
    return gone;
  }
  const byKey = entries.get(this);
  const gone = [...(byKey?.get(key) ?? [])];
  byKey?.delete(key);
  for (const record of gone) this.records.delete(record);
  return gone;
};
RecordStore.prototype.clear = function () {
  entries.delete(this);
  return clear.call(this);
};
