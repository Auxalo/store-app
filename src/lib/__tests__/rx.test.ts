import { describe, expect, it } from "vitest";
import { DEFAULT_PHARMACY_POLICY } from "../business-type";
import {
  hasAntibiotic,
  normRxText,
  printsCourseNote,
  printsSignatureLine,
  type RxBlock,
  rxBlockHasDetails,
  rxBlockIsEmpty,
  rxKeyOf,
  rxKeyText,
  rxKindsOf,
  rxNeed,
  rxProblems,
  rxRecordForViewer,
  rxRecordId,
  rxRecordOf,
  rxReuses,
  rxReuseVerdict,
  rxSerialOrder,
  rxSheetAnswered,
  SALE_FLAG_NARCOTIC,
  SALE_FLAG_RX_MISSING,
  SALE_FLAG_RX_REUSED,
  saleIdOfRxRecord,
  serverRxFlags,
  shortOfCourse,
  stripRxPatient,
} from "../rx";

const levels = DEFAULT_PHARMACY_POLICY.rx;
const line = (rx?: string) => (rx ? { ph: { rx, gen: "" } } : {});
const full: RxBlock = {
  patient: { name: "Rahima Begum", age: 54, phone: "01711000000" },
  doctor: { name: "Dr. Alam", regNo: "A-12345" },
  rxDate: "2026-12-01",
  rxRef: "17",
};

describe("rx ids", () => {
  it("one record per sale", () => {
    expect(rxRecordId("s1")).toBe("s1:rx");
    expect(saleIdOfRxRecord("s1:rx")).toBe("s1");
    expect(saleIdOfRxRecord("s1:ph")).toBeNull();
  });
});

describe("what a cart needs", () => {
  it("otc, unknown and plain lines never prompt", () => {
    const need = rxNeed([line("otc"), line("unknown"), line()], levels);
    expect(need).toMatchObject({ kinds: [], level: null, sheet: false });
  });

  it("an antibiotic at the default (record) needs zero taps", () => {
    const need = rxNeed([line("antibiotic"), line("otc")], levels);
    expect(need.kinds).toEqual(["antibiotic"]);
    expect(need.level).toBe("record");
    expect(need.sheet).toBe(false);
    expect(rxProblems(need, undefined, { dncLicence: false })).toEqual([]);
  });

  it("a psychotropic opens a skippable sheet", () => {
    const need = rxNeed([line("psychotropic")], levels);
    expect(need).toMatchObject({ sheet: true, skippable: true });
    expect(rxProblems(need, undefined, { dncLicence: false })).toEqual([]);
  });

  it("ask: the prescription or a reason", () => {
    const need = rxNeed([line("antibiotic")], { ...levels, antibiotic: "ask" });
    expect(need).toMatchObject({ level: "ask", sheet: true, skippable: true });
    expect(rxProblems(need, undefined, { dncLicence: false })).toEqual([
      "rxOrReason",
    ]);
    expect(
      rxProblems(
        need,
        {
          patient: { name: "" },
          doctor: { name: "" },
          noRxReason: "emergency",
        },
        { dncLicence: false },
      ),
    ).toEqual([]);
    expect(rxProblems(need, full, { dncLicence: false })).toEqual([]);
  });

  it("the strictest level of the classes present wins", () => {
    const need = rxNeed([line("antibiotic"), line("psychotropic")], {
      ...levels,
      psychotropic: "require",
    });
    expect(need.level).toBe("require");
    expect(need.skippable).toBe(false);
  });

  it("narcotic: licence and doctor + reg. no. + patient, else blocked", () => {
    const need = rxNeed([line("narcotic")], {
      ...levels,
      narcotic: "record",
    });
    expect(need.level).toBe("require");
    expect(rxProblems(need, full, { dncLicence: false })).toEqual([
      "narcoticLicence",
    ]);
    expect(rxProblems(need, full, { dncLicence: true })).toEqual([]);
    expect(
      rxProblems(
        need,
        {
          patient: { name: "X" },
          doctor: { name: "Dr" },
          rxDate: "2026-01-05",
        },
        { dncLicence: true },
      ),
    ).toEqual(["regNoRequired"]);
    expect(rxProblems(need, undefined, { dncLicence: true })).toEqual([
      "patientRequired",
      "doctorRequired",
      "regNoRequired",
      "rxDateRequired",
    ]);
  });

  it("a narcotic's prescription needs its date or its no. (one key per paper)", () => {
    const need = rxNeed([line("narcotic")], levels);
    const base = {
      patient: { name: "Rahim" },
      doctor: { name: "Dr", regNo: "A-1234" },
    };
    expect(rxProblems(need, base, { dncLicence: true })).toEqual([
      "rxDateRequired",
    ]);
    expect(
      rxProblems(need, { ...base, rxDate: "2026-01-05" }, { dncLicence: true }),
    ).toEqual([]);
    expect(
      rxProblems(need, { ...base, rxRef: "N-9" }, { dncLicence: true }),
    ).toEqual([]);
    // Another `require` class (not a narcotic) does not need it.
    const anti = rxNeed([line("antibiotic")], {
      ...levels,
      antibiotic: "require",
    });
    expect(rxProblems(anti, base, { dncLicence: false })).toEqual([]);
    // So two undated prescriptions of the same doctor and patient can no longer share one key,
    // and the same paper cannot be sold once with its date and once without.
    expect(
      serverRxFlags(
        [line("narcotic")],
        base,
        { dncLicence: true, rx: levels },
        false,
      ),
    ).toEqual([SALE_FLAG_NARCOTIC]);
  });

  it("the sheet is answered by a prescription, or by an `ask` bill's reason", () => {
    const ask = rxNeed([line("antibiotic")], { ...levels, antibiotic: "ask" });
    const psycho = rxNeed([line("psychotropic")], levels);
    const reason = {
      patient: { name: "" },
      doctor: { name: "" },
      noRxReason: "Emergency",
    };
    expect(rxSheetAnswered(ask, reason)).toBe(true);
    expect(rxSheetAnswered(ask, undefined)).toBe(false);
    expect(rxSheetAnswered(psycho, reason)).toBe(false);
    expect(rxSheetAnswered(psycho, full)).toBe(true);
  });

  it("kinds in a fixed order", () => {
    expect(
      rxKindsOf([line("narcotic"), line("rx"), line("antibiotic"), line("rx")]),
    ).toEqual(["antibiotic", "narcotic", "rx"]);
  });

  it("empty and detailed blocks", () => {
    expect(rxBlockIsEmpty(undefined)).toBe(true);
    expect(
      rxBlockIsEmpty({ patient: { name: " " }, doctor: { name: "" } }),
    ).toBe(true);
    expect(
      rxBlockIsEmpty({ patient: { name: "" }, doctor: { name: "Dr" } }),
    ).toBe(false);
    expect(
      rxBlockHasDetails({
        patient: { name: "" },
        doctor: { name: "" },
        noRxReason: "x",
      }),
    ).toBe(false);
  });
});

describe("reuse key", () => {
  it("normalises Bangla digits, case and spaces", () => {
    expect(normRxText("  Dr.  ALAM ১২৩ ")).toBe("dr. alam 123");
    const a = rxKeyOf(full);
    const b = rxKeyOf({
      patient: { name: "rahima   BEGUM" },
      doctor: { name: "someone else", regNo: "a-১২৩৪৫" },
      rxDate: "2026-12-01",
      rxRef: "১৭",
    });
    expect(a).toMatch(/^rk_[a-z2-7]{26}$/);
    expect(b).toBe(a);
    expect(rxKeyOf({ ...full, rxDate: "2026-12-02" })).not.toBe(a);
  });

  it("no key without a patient and a doctor", () => {
    expect(
      rxKeyText({ patient: { name: "" }, doctor: { name: "Dr" } }),
    ).toBeNull();
    expect(rxKeyOf({ patient: { name: "P" }, doctor: { name: "" } })).toBe(
      undefined,
    );
    // The doctor's name stands in for a missing reg. no.
    expect(
      rxKeyText({ patient: { name: "P" }, doctor: { name: "Dr X" } }),
    ).toBe("dr x|p||");
  });

  it("the key never holds the patient's name", () => {
    expect(rxKeyOf(full)).not.toContain("rahima");
  });

  it("reuse: other live sales only; a voided sale releases its Rx", () => {
    const key = rxKeyOf(full);
    const records = [
      { saleId: "s1", rxKey: key },
      { saleId: "s2", rxKey: key, voided: true },
      { saleId: "s3", rxKey: key },
      { saleId: "s4", rxKey: "rk_other" },
    ];
    expect(
      rxReuses(key, records, {
        excludeSaleId: "s1",
        voidedSaleIds: new Set(["s3"]),
      }),
    ).toEqual([]);
    expect(rxReuses(key, records).map((r) => r.saleId)).toEqual(["s1", "s3"]);
    expect(rxReuses(undefined, records)).toEqual([]);
  });

  it("verdict: narcotic blocks, psychotropic warns unless repeat", () => {
    const narcotic = rxNeed([line("narcotic")], levels);
    const psycho = rxNeed([line("psychotropic")], levels);
    const anti = rxNeed([line("antibiotic")], levels);
    expect(rxReuseVerdict(narcotic, true)).toBe("block");
    expect(rxReuseVerdict(narcotic, true, true)).toBe("block");
    expect(rxReuseVerdict(psycho, true)).toBe("warn");
    expect(rxReuseVerdict(psycho, true, true)).toBe("ok");
    expect(rxReuseVerdict(anti, true)).toBe("ok");
    expect(rxReuseVerdict(narcotic, false)).toBe("ok");
  });
});

describe("server flags on a pushed sale (never a refusal)", () => {
  const gate = { dncLicence: false, rx: levels };
  it("narcotic without licence or details", () => {
    expect(serverRxFlags([line("narcotic")], full, gate, false)).toEqual([
      SALE_FLAG_NARCOTIC,
    ]);
    expect(
      serverRxFlags(
        [line("narcotic")],
        full,
        { ...gate, dncLicence: true },
        false,
      ),
    ).toEqual([]);
  });
  it("narcotic reused across devices", () => {
    expect(
      serverRxFlags(
        [line("narcotic")],
        full,
        { ...gate, dncLicence: true },
        true,
      ),
    ).toEqual([SALE_FLAG_RX_REUSED]);
    expect(serverRxFlags([line("psychotropic")], full, gate, true)).toEqual([]);
  });
  it("a required class without details", () => {
    expect(
      serverRxFlags(
        [line("antibiotic")],
        undefined,
        { ...gate, rx: { ...levels, antibiotic: "require" } },
        false,
      ),
    ).toEqual([SALE_FLAG_RX_MISSING]);
    expect(serverRxFlags([line("antibiotic")], undefined, gate, false)).toEqual(
      [],
    );
  });
});

describe("the record a sale writes", () => {
  const sale = {
    id: "s1",
    invoiceNo: "INV-1",
    createdBy: "u1",
    createdAt: "2026-12-17T10:00:00.000Z",
    rx: { ...full, patient: { ...full.patient, name: " Rahima Begum " } },
    lines: [
      {
        productId: "p1",
        productName: "Azithro 500",
        qty: 1000,
        factor: 3,
        batches: [{ batchId: "b_1" }, { batchId: null }, { batchId: "b_1" }],
        ph: { rx: "antibiotic", gen: "Azithromycin" },
      },
      { productId: "p2", productName: "Soap", qty: 2000 },
      {
        productId: "p3",
        productName: "Napa",
        qty: 5000,
        ph: { rx: "otc", gen: "Paracetamol" },
      },
    ],
  };

  it("lists the medicines, the kinds and the key", () => {
    const r = rxRecordOf(sale);
    expect(r).toEqual({
      id: "s1:rx",
      saleId: "s1",
      invoiceNo: "INV-1",
      kinds: ["antibiotic"],
      patient: { name: "Rahima Begum", age: 54, phone: "01711000000" },
      doctor: { name: "Dr. Alam", regNo: "A-12345" },
      rxDate: "2026-12-01",
      rxRef: "17",
      // An antibiotic's record keeps no reuse key (only a narcotic's or psychotropic's does).
      lines: [
        {
          itemIndex: 0,
          productId: "p1",
          productName: "Azithro 500",
          batchIds: ["b_1"],
          qtyBase: 3000,
          rx: "antibiotic",
        },
        {
          itemIndex: 2,
          productId: "p3",
          productName: "Napa",
          batchIds: [],
          qtyBase: 5000,
          rx: "otc",
        },
      ],
      createdBy: "u1",
      createdAt: "2026-12-17T10:00:00.000Z",
    });
  });

  it("without any medicine line, every line is listed", () => {
    const r = rxRecordOf({
      ...sale,
      rx: {
        patient: { name: "" },
        doctor: { name: "" },
        noRxReason: "x",
        repeat: true,
      },
      lines: [sale.lines[1]],
    });
    expect(r.lines.map((l) => l.productId)).toEqual(["p2"]);
    expect(r.noRxReason).toBe("x");
    expect(r.repeat).toBe(true);
    expect(r.rxKey).toBeUndefined();
    expect(r.kinds).toEqual([]);
  });

  it("only a narcotic's or psychotropic's record keeps the reuse key", () => {
    const psycho = {
      ...sale,
      lines: [{ ...sale.lines[0], ph: { rx: "psychotropic", gen: "x" } }],
    };
    expect(rxRecordOf(psycho).rxKey).toBe(rxKeyOf(full));
    const narcotic = {
      ...sale,
      lines: [
        sale.lines[2],
        { ...sale.lines[0], ph: { rx: "narcotic", gen: "x" } },
      ],
    };
    expect(rxRecordOf(narcotic).rxKey).toBe(rxKeyOf(full));
    expect(rxRecordOf(sale).rxKey).toBeUndefined();
  });

  it("a cashier gets the patient stripped (the key stays)", () => {
    const r = rxRecordOf({
      ...sale,
      lines: [{ ...sale.lines[0], ph: { rx: "psychotropic", gen: "x" } }],
    });
    const stripped = stripRxPatient(r);
    expect(stripped.patient).toEqual({ name: "" });
    expect(stripped.patientHidden).toBe(true);
    expect(stripped.rxKey).toBe(r.rxKey);
    expect(stripped.doctor).toEqual(r.doctor);
    expect(rxRecordForViewer(r, true)).toBe(r);
    expect(rxRecordForViewer(r, false).patient.name).toBe("");
  });

  it("serials by time, then id", () => {
    const rows = [
      { id: "b", createdAt: "2026-01-02" },
      { id: "a", createdAt: "2026-01-02" },
      { id: "z", createdAt: "2026-01-01" },
    ].sort(rxSerialOrder);
    expect(rows.map((r) => r.id)).toEqual(["z", "a", "b"]);
  });
});

describe("receipt", () => {
  it("course note and signature line on antibiotic bills", () => {
    const lines = [line("antibiotic"), line("otc")];
    expect(hasAntibiotic(lines)).toBe(true);
    expect(printsCourseNote(lines[0])).toBe(true);
    expect(printsCourseNote(lines[1])).toBe(false);
    expect(printsSignatureLine(lines, { receiptSignatureLine: true })).toBe(
      true,
    );
    expect(printsSignatureLine(lines, { receiptSignatureLine: false })).toBe(
      false,
    );
    expect(
      printsSignatureLine([line("otc")], { receiptSignatureLine: true }),
    ).toBe(false);
  });

  it("course warning only below a set course", () => {
    expect(shortOfCourse(10_000, 14)).toBe(true);
    expect(shortOfCourse(14_000, 14)).toBe(false);
    expect(shortOfCourse(1000, undefined)).toBe(false);
    expect(shortOfCourse(1000, 0)).toBe(false);
  });
});
