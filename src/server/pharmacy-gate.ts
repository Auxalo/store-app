import type { ClientSession, Db } from "mongodb";
import {
  PHARMACY_POLICY_SETTING_KEY,
  PHARMACY_PROFILE_SETTING_KEY,
  type PharmacyGate,
  pharmacyGateFrom,
  pharmacyGateOf,
} from "@/lib/business-type";
import { caches } from "./cache";

/**
 * The pharmacy's policy and licences as the server checks a sale against them (plan §3.1): worked
 * out from `pharmacy.policy` and `pharmacy.profile` whenever either is saved, and kept on the store
 * record (`stores.pharmacyGate`). The sale path reads it from the store write it already does (the
 * sync counter, src/server/sync/txn.ts allocSeqWithStore) and every request from the cached
 * shopGate, so checking a sale costs no extra read.
 */

/** The settings whose saving rewrites the mirror. */
export const PHARMACY_GATE_KEYS: readonly string[] = [
  PHARMACY_POLICY_SETTING_KEY,
  PHARMACY_PROFILE_SETTING_KEY,
];

/** The gate of a store record as read; null for a shop that is not a pharmacy (grocery: unchanged). */
export function pharmacyGateOfStore(store: {
  businessType?: string;
  pharmacyGate?: unknown;
}): PharmacyGate | null {
  return store.businessType === "pharmacy"
    ? pharmacyGateFrom(store.pharmacyGate)
    : null;
}

const settings = (db: Db) =>
  db.collection<{ _id: string; value?: unknown; deletedAt?: string | null }>(
    "settings",
  );

async function settingValue(
  db: Db,
  session: ClientSession | undefined,
  storeId: string,
  key: string,
): Promise<unknown> {
  return (
    await settings(db).findOne(
      { _id: `${storeId}:${key}`, deletedAt: null },
      { session, projection: { value: 1 } },
    )
  )?.value;
}

async function writeGate(
  db: Db,
  session: ClientSession | undefined,
  storeId: string,
  gate: PharmacyGate,
) {
  await db
    .collection<{ _id: string; pharmacyGate?: PharmacyGate }>("stores")
    .updateOne({ _id: storeId }, { $set: { pharmacyGate: gate } }, { session });
  caches.gate.delete(storeId);
}

/**
 * Rewrites the store's mirror after `key` was saved as `value` (one read of the other setting, one
 * write; only for the two pharmacy keys), and forgets the cached shopGate.
 */
export async function mirrorPharmacyGate(
  db: Db,
  session: ClientSession,
  storeId: string,
  key: string,
  value: unknown,
): Promise<PharmacyGate | null> {
  if (!PHARMACY_GATE_KEYS.includes(key)) return null;
  const other =
    key === PHARMACY_POLICY_SETTING_KEY
      ? PHARMACY_PROFILE_SETTING_KEY
      : PHARMACY_POLICY_SETTING_KEY;
  const stored = await settingValue(db, session, storeId, other);
  const gate =
    key === PHARMACY_POLICY_SETTING_KEY
      ? pharmacyGateOf(value, stored)
      : pharmacyGateOf(stored, value);
  await writeGate(db, session, storeId, gate);
  return gate;
}

/**
 * The gate a sale is checked against, from the store head the sale's counter write returned. A
 * pharmacy whose settings were saved before the mirror existed (Phase 1) has none yet: it is worked
 * out from the two settings once (two reads) and written back in the same transaction, so every
 * later sale reads nothing more. A shop that is not a pharmacy gets the defaults (a grocery line
 * has no class, so nothing in it applies) at no cost.
 */
export async function pharmacyGateForSale(
  db: Db,
  session: ClientSession,
  storeId: string,
  store: { businessType?: string; pharmacyGate?: unknown },
): Promise<PharmacyGate> {
  if (store.pharmacyGate !== undefined || store.businessType !== "pharmacy")
    return pharmacyGateFrom(store.pharmacyGate);
  // One after the other: a transaction's session runs one operation at a time.
  const policy = await settingValue(
    db,
    session,
    storeId,
    PHARMACY_POLICY_SETTING_KEY,
  );
  const profile = await settingValue(
    db,
    session,
    storeId,
    PHARMACY_PROFILE_SETTING_KEY,
  );
  const gate = pharmacyGateOf(policy, profile);
  await writeGate(db, session, storeId, gate);
  return gate;
}
