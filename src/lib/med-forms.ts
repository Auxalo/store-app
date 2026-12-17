import type { UnitCode } from "./units";

/**
 * Canonical dosage forms of the medicine catalog (plan §4.2). The build pipeline maps the ~126 raw
 * form names of the registry onto these (scripts/catalog/forms.ts), the device shows them, and
 * "add to my shop" takes the base unit and the name's abbreviation from them.
 *
 * - `id`: stable, never reused (catalog rows store it as `formId`).
 * - `abbr`: what goes into a product name ("Napa 500 mg Tab") and the search tokens.
 * - `base`: the unit a shop counts it in (a built-in unit code, see src/lib/units.ts).
 * - `splittable`: commonly sold loose, one base unit at a time out of a strip or box (tablets,
 *   capsules, ampoules, sachets); false: sold whole only (a bottle, a tube, an inhaler).
 */
export interface MedForm {
  id: string;
  name: string;
  nameBn: string;
  abbr: string;
  base: UnitCode;
  splittable: boolean;
}

const f = (
  id: string,
  name: string,
  nameBn: string,
  abbr: string,
  base: UnitCode,
  splittable: boolean,
): MedForm => ({ id, name, nameBn, abbr, base, splittable });

export const MED_FORMS: readonly MedForm[] = [
  // Tablets
  f("tab", "Tablet", "ট্যাবলেট", "tab", "tab", true),
  f("tab-fc", "Film Coated Tablet", "ফিল্ম কোটেড ট্যাবলেট", "tab", "tab", true),
  f("tab-chew", "Chewable Tablet", "চুষে খাওয়ার ট্যাবলেট", "tab", "tab", true),
  f("tab-disp", "Dispersible Tablet", "পানিতে গোলানো ট্যাবলেট", "tab", "tab", true),
  f("tab-eff", "Effervescent Tablet", "ইফারভেসেন্ট ট্যাবলেট", "tab", "tab", true),
  f("tab-sr", "Extended Release Tablet", "এসআর ট্যাবলেট", "tab", "tab", true),
  f("tab-dr", "Delayed Release Tablet", "ডিআর ট্যাবলেট", "tab", "tab", true),
  f(
    "tab-odt",
    "Orally Disintegrating Tablet",
    "মুখে গলে যাওয়া ট্যাবলেট",
    "tab",
    "tab",
    true,
  ),
  f("tab-vag", "Vaginal Tablet", "ভ্যাজাইনাল ট্যাবলেট", "tab", "tab", true),
  f("lozenge", "Lozenge", "লজেন্স", "lozenge", "tab", true),
  // Capsules
  f("cap", "Capsule", "ক্যাপসুল", "cap", "cap", true),
  f("cap-sr", "Extended Release Capsule", "এসআর ক্যাপসুল", "cap", "cap", true),
  f("cap-dr", "Delayed Release Capsule", "ডিআর ক্যাপসুল", "cap", "cap", true),
  f("softgel", "Soft Gelatin Capsule", "সফটজেল ক্যাপসুল", "cap", "cap", true),
  f("inh-cap", "Inhalation Capsule", "ইনহেলেশন ক্যাপসুল", "inh cap", "cap", true),
  // Oral liquids and powders
  f("syrup", "Syrup", "সিরাপ", "syr", "bottle", false),
  f("susp", "Suspension", "সাসপেনশন", "susp", "bottle", false),
  f("pfs", "Powder for Suspension", "ড্রাই সিরাপ", "susp", "bottle", false),
  f("oral-sol", "Oral Solution", "খাওয়ার সলিউশন", "sol", "bottle", false),
  f("elixir", "Elixir", "এলিক্সির", "elixir", "bottle", false),
  f("emulsion", "Emulsion", "ইমালশন", "emulsion", "bottle", false),
  f("oral-drops", "Oral Drops", "খাওয়ার ড্রপস", "drop", "bottle", false),
  f("sachet", "Powder in Sachet", "স্যাশে", "sach", "sachet", true),
  f("oral-gel", "Oral Gel", "মুখের জেল", "gel", "tube", false),
  f("mouthwash", "Mouthwash", "মাউথওয়াশ", "mouthwash", "bottle", false),
  // Injections
  f("inj", "Injection", "ইনজেকশন", "inj", "vial", true),
  f("inj-amp", "Injection (Ampoule)", "ইনজেকশন (অ্যাম্পুল)", "inj", "amp", true),
  f("inj-powder", "Powder for Injection", "পাউডার ইনজেকশন", "inj", "vial", true),
  f("inj-pfs", "Prefilled Syringe", "প্রিফিলড সিরিঞ্জ", "inj", "pcs", true),
  f("infusion", "IV Infusion", "স্যালাইন / ইনফিউশন", "inf", "bottle", false),
  f("cartridge", "Cartridge", "কার্টিজ", "cartridge", "pcs", true),
  f("pen", "Prefilled Pen", "পেন", "pen", "pen", false),
  // Eye, ear, nose
  f("eye-drops", "Eye Drops", "চোখের ড্রপ", "drop", "bottle", false),
  f("eye-oint", "Eye Ointment", "চোখের মলম", "oint", "tube", false),
  f("ear-drops", "Ear Drops", "কানের ড্রপ", "drop", "bottle", false),
  f("nasal-drops", "Nasal Drops", "নাকের ড্রপ", "drop", "bottle", false),
  f("nasal-spray", "Nasal Spray", "নাকের স্প্রে", "spray", "bottle", false),
  // Skin
  f("oint", "Ointment", "মলম", "oint", "tube", false),
  f("cream", "Cream", "ক্রিম", "cream", "tube", false),
  f("gel", "Gel", "জেল", "gel", "tube", false),
  f("lotion", "Lotion", "লোশন", "lotion", "bottle", false),
  f("topical-sol", "Topical Solution", "লাগানোর সলিউশন", "sol", "bottle", false),
  f("shampoo", "Medicated Shampoo", "শ্যাম্পু", "shampoo", "bottle", false),
  f("powder", "Dusting Powder", "পাউডার", "powder", "pot", false),
  f("patch", "Transdermal Patch", "প্যাচ", "patch", "pcs", true),
  // Lungs
  f("inhaler", "Inhaler", "ইনহেলার", "inh", "inhaler", false),
  f(
    "nebuliser",
    "Nebuliser Solution",
    "নেবুলাইজার সলিউশন",
    "neb",
    "respule",
    true,
  ),
  // Other routes
  f("supp", "Suppository", "সাপোজিটরি", "supp", "supp", true),
  f("other", "Other", "অন্যান্য", "", "pcs", false),
];

/** The form every unmapped raw name falls back to. */
export const OTHER_FORM_ID = "other";

const BY_ID = new Map(MED_FORMS.map((form) => [form.id, form]));

/** A form by id (null when unknown, e.g. a form a newer catalog added). */
export const medFormById = (id: string | null | undefined): MedForm | null =>
  (id && BY_ID.get(id)) || null;

/** A form's name in the screen's language (its Bangla name when there is one). */
export const medFormName = (
  form: { name: string; nameBn?: string | null },
  locale: string,
): string => (locale === "bn" && form.nameBn ? form.nameBn : form.name);

/** Every abbreviation used (the search tokens of forms). */
export const MED_FORM_ABBRS: readonly string[] = [
  ...new Set(MED_FORMS.flatMap((form) => form.abbr.split(" ")).filter(Boolean)),
];
