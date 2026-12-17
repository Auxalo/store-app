import { MED_FORMS, medFormById, OTHER_FORM_ID } from "@/lib/med-forms";

/**
 * Raw dosage-form names of the registry (about 126 spellings) → the canonical forms of
 * src/lib/med-forms.ts (the Foundation table: name, Bangla name, abbreviation, base unit,
 * splittable). Exact spellings first (`EXACT`), then keyword rules in order (`RULES`), then
 * "other". The operator can add a spelling in overrides.json (`forms`) without a release; every
 * unmapped name is listed in the build report so the table can grow.
 */

/** Lower case, "&" as "and", punctuation as spaces, single spaces. */
export const formKey = (raw: string) =>
  (raw ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

/** Spellings seen in registries, already as `formKey`. */
const EXACT: Record<string, string> = {
  tablet: "tab",
  tablets: "tab",
  tab: "tab",
  "film coated tablet": "tab-fc",
  "film coated tab": "tab-fc",
  "fc tablet": "tab-fc",
  "sugar coated tablet": "tab",
  "enteric coated tablet": "tab-dr",
  "chewable tablet": "tab-chew",
  "dispersible tablet": "tab-disp",
  "effervescent tablet": "tab-eff",
  "extended release tablet": "tab-sr",
  "sustained release tablet": "tab-sr",
  "sr tablet": "tab-sr",
  "xr tablet": "tab-sr",
  "er tablet": "tab-sr",
  "modified release tablet": "tab-sr",
  "prolonged release tablet": "tab-sr",
  "delayed release tablet": "tab-dr",
  "orally disintegrating tablet": "tab-odt",
  "mouth dissolving tablet": "tab-odt",
  "vaginal tablet": "tab-vag",
  lozenge: "lozenge",
  lozenges: "lozenge",
  capsule: "cap",
  capsules: "cap",
  "hard gelatin capsule": "cap",
  "extended release capsule": "cap-sr",
  "sustained release capsule": "cap-sr",
  "sr capsule": "cap-sr",
  "delayed release capsule": "cap-dr",
  "enteric coated capsule": "cap-dr",
  "soft gelatin capsule": "softgel",
  "soft capsule": "softgel",
  "inhalation capsule": "inh-cap",
  syrup: "syrup",
  suspension: "susp",
  "oral suspension": "susp",
  "powder for suspension": "pfs",
  "powder for oral suspension": "pfs",
  "dry syrup": "pfs",
  "oral solution": "oral-sol",
  solution: "oral-sol",
  elixir: "elixir",
  emulsion: "emulsion",
  "oral emulsion": "emulsion",
  "oral drops": "oral-drops",
  "paediatric drops": "oral-drops",
  "pediatric drops": "oral-drops",
  drops: "oral-drops",
  sachet: "sachet",
  "powder in sachet": "sachet",
  "oral saline": "sachet",
  "oral rehydration salt": "sachet",
  "oral gel": "oral-gel",
  mouthwash: "mouthwash",
  "mouth wash": "mouthwash",
  injection: "inj",
  "injection vial": "inj",
  "injection ampoule": "inj-amp",
  ampoule: "inj-amp",
  "powder for injection": "inj-powder",
  "lyophilized powder for injection": "inj-powder",
  "prefilled syringe": "inj-pfs",
  "pre filled syringe": "inj-pfs",
  "iv infusion": "infusion",
  infusion: "infusion",
  "intravenous infusion": "infusion",
  "iv fluid": "infusion",
  cartridge: "cartridge",
  "injection cartridge": "cartridge",
  "prefilled pen": "pen",
  "pre filled pen": "pen",
  "eye drops": "eye-drops",
  "eye drop": "eye-drops",
  "ophthalmic solution": "eye-drops",
  "ophthalmic suspension": "eye-drops",
  "eye ointment": "eye-oint",
  "ophthalmic ointment": "eye-oint",
  "ear drops": "ear-drops",
  "ear drop": "ear-drops",
  "otic solution": "ear-drops",
  "eye and ear drops": "eye-drops",
  "nasal drops": "nasal-drops",
  "nasal drop": "nasal-drops",
  "nasal spray": "nasal-spray",
  ointment: "oint",
  cream: "cream",
  gel: "gel",
  "topical gel": "gel",
  lotion: "lotion",
  "topical solution": "topical-sol",
  "scalp lotion": "lotion",
  shampoo: "shampoo",
  "dusting powder": "powder",
  "topical powder": "powder",
  "transdermal patch": "patch",
  patch: "patch",
  inhaler: "inhaler",
  "metered dose inhaler": "inhaler",
  "inhalation aerosol": "inhaler",
  "dry powder inhaler": "inhaler",
  "nebuliser solution": "nebuliser",
  "nebulizer solution": "nebuliser",
  "respirator solution": "nebuliser",
  "inhalation solution": "nebuliser",
  suppository: "supp",
  suppositories: "supp",
  "rectal suppository": "supp",
  "vaginal suppository": "supp",
};

/** Keyword rules for spellings not listed above (first match wins). */
const RULES: Array<[RegExp, string]> = [
  [/\b(eye|ophthalmic)\b.*\b(ointment|oint)\b/, "eye-oint"],
  [/\b(eye|ophthalmic)\b/, "eye-drops"],
  [/\b(ear|otic)\b/, "ear-drops"],
  [/\bnasal\b.*\bspray\b/, "nasal-spray"],
  [/\bnasal\b/, "nasal-drops"],
  [/\b(nebuli[sz]er|respule)\b/, "nebuliser"],
  [/\b(inhaler|aerosol|evohaler|accuhaler)\b/, "inhaler"],
  [/\bcartridge\b/, "cartridge"],
  [/\bpen\b/, "pen"],
  [/\bsyringe\b/, "inj-pfs"],
  [/\binfusion\b|\biv\b/, "infusion"],
  [/\bpowder\b.*\binjection\b/, "inj-powder"],
  [/\bampoule\b/, "inj-amp"],
  [/\binjection\b|\binj\b|\bvial\b/, "inj"],
  [/\b(suppositor(y|ies))\b/, "supp"],
  [/\bsoft\b.*\bcapsule\b/, "softgel"],
  [/\b(sr|er|xr|extended|sustained)\b.*\bcapsule\b/, "cap-sr"],
  [/\b(dr|delayed|enteric)\b.*\bcapsule\b/, "cap-dr"],
  [/\bcapsule\b/, "cap"],
  [/\bchewable\b/, "tab-chew"],
  [/\bdispersible\b/, "tab-disp"],
  [/\beffervescent\b/, "tab-eff"],
  [
    /\b(sr|er|xr|mr|extended|sustained|prolonged|modified)\b.*\btablet\b/,
    "tab-sr",
  ],
  [/\b(dr|delayed|enteric)\b.*\btablet\b/, "tab-dr"],
  [/\b(odt|orally disintegrating|mouth dissolving)\b/, "tab-odt"],
  [/\bfilm\b.*\btablet\b/, "tab-fc"],
  [/\btablet\b/, "tab"],
  [/\bpowder\b.*\bsuspension\b|\bdry syrup\b/, "pfs"],
  [/\bsuspension\b/, "susp"],
  [/\bsyrup\b/, "syrup"],
  [/\bsachet\b|\bsaline\b/, "sachet"],
  [/\bdrops?\b/, "oral-drops"],
  [/\bointment\b/, "oint"],
  [/\bcream\b/, "cream"],
  [/\bgel\b/, "gel"],
  [/\blotion\b/, "lotion"],
  [/\bshampoo\b/, "shampoo"],
  [/\bpatch\b/, "patch"],
  [/\bpowder\b/, "powder"],
  [/\bsolution\b/, "oral-sol"],
];

/**
 * The canonical form of a raw dosage-form name: `extra` (overrides.json `forms`, by raw name) first,
 * then the exact table, then the keyword rules, else "other". `known` says whether it was mapped.
 */
export function mapForm(
  raw: string,
  extra: Record<string, string> = {},
): { id: string; known: boolean } {
  const key = formKey(raw);
  const fromExtra = Object.entries(extra).find(([k]) => formKey(k) === key);
  if (fromExtra && medFormById(fromExtra[1]))
    return { id: fromExtra[1], known: true };
  const exact = EXACT[key];
  if (exact) return { id: exact, known: true };
  for (const [pattern, id] of RULES)
    if (pattern.test(key)) return { id, known: true };
  return { id: OTHER_FORM_ID, known: false };
}

/** Every id the tables point at exists in the Foundation table (checked by the tests). */
export const MAPPED_FORM_IDS: readonly string[] = [
  ...new Set([...Object.values(EXACT), ...RULES.map(([, id]) => id)]),
];

/** The forms as catalog rows (`medCatalogForms` and the snapshot), with the raw names seen. */
export const canonicalForms = () =>
  MED_FORMS.map((f) => ({
    _id: f.id,
    name: f.name,
    nameBn: f.nameBn,
    abbr: f.abbr,
    base: f.base,
    splittable: f.splittable,
  }));
