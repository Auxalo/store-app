import type { RxClass } from "@/lib/catalog";
import type { ExpenseCategory } from "@/schemas/expense";

/**
 * What the demo pharmacy stocks, who works there and who it deals with (pnpm db:seed:pharmacy, see
 * pharmacy-seed.ts).
 *
 * Written by hand from general knowledge of what a Bangladesh neighbourhood pharmacy keeps. Brand,
 * generic and maker names are real; every PRICE, PACK SIZE and CLASS here is ILLUSTRATIVE, for a demo
 * only: never use them to price, sell or register a medicine. Registration (DAR) numbers, licence
 * numbers, BMDC numbers, people and phone numbers are made up.
 */

// ---------------------------------------------------------------------------------------------
// The demo login. On a database that is not on this computer the seed refuses these default
// passwords: set SEED_PHARMACY_PASSWORD there.

export const OWNER = {
  storeName: "সেবা ফার্মেসি (ডেমো)",
  ownerName: "মাহবুব আলম",
  username: "pharmademo",
  password: "demo1234",
};

export const STAFF = [
  {
    key: "manager" as const,
    name: "নাসরিন সুলতানা",
    username: "pharmamanager",
    password: "demo1234",
    role: "manager" as const,
  },
  {
    key: "morning" as const,
    name: "রাকিব হাসান",
    username: "pharmacashier1",
    password: "demo1234",
    role: "cashier" as const,
  },
  {
    key: "evening" as const,
    name: "শারমিন আক্তার",
    username: "pharmacashier2",
    password: "demo1234",
    role: "cashier" as const,
  },
];

export const STORE_PROFILE = {
  name: OWNER.storeName,
  address: "১৪/বি, শান্তিনগর বাজার রোড, ঢাকা-১২১৭",
  phone: "01700-000000",
};

export const RECEIPT_FOOTER = "ওষুধ চিকিৎসকের পরামর্শ মতো খান। ধন্যবাদ, সুস্থ থাকুন!";

/** Obviously made-up licence and registration numbers. `licenceDays`: valid for so long from today. */
export const PHARMACY_PROFILE = {
  drugLicenceNo: "DEMO-DL-00000",
  licenceDays: 410,
  tradeLicenceNo: "DEMO-TL-00000",
  accreditation: "model_medicine_shop" as const,
  pharmacist: { name: "নাসরিন সুলতানা", regNo: "DEMO-C-0000", grade: "C" as const },
};

export const PHARMACY_POLICY = {
  /** Every line gets 2% off, as many neighbourhood shops do. */
  defaultDiscountBp: 200,
  receiptShowBatch: true,
  cashierMaxDiscountBp: 700,
  receiptSignatureLine: true,
};

// ---------------------------------------------------------------------------------------------
// Makers (the name as a registry writes it)

export const COMPANIES = {
  BEX: "Beximco Pharmaceuticals Ltd.",
  SQU: "Square Pharmaceuticals PLC",
  INC: "Incepta Pharmaceuticals Ltd.",
  REN: "Renata PLC",
  ACI: "ACI Limited",
  SKF: "Eskayef Pharmaceuticals Ltd.",
  OPS: "Opsonin Pharma Ltd.",
  HPL: "Healthcare Pharmaceuticals Ltd.",
  ARI: "Aristopharma Ltd.",
  RAD: "Radiant Pharmaceuticals Ltd.",
  DIL: "Drug International Ltd.",
  ACM: "The ACME Laboratories Ltd.",
  POP: "Popular Pharmaceuticals Ltd.",
  BEA: "Beacon Pharmaceuticals PLC",
  GEN: "General Pharmaceuticals Ltd.",
  IBN: "The IBN SINA Pharmaceutical Industry PLC",
  NOV: "Novo Nordisk Pharma (Pvt.) Ltd.",
  SAN: "Sanofi Bangladesh Ltd.",
  SMC: "SMC Enterprise Ltd.",
  ORI: "Orion Pharma Ltd.",
} as const;
export type CompanyCode = keyof typeof COMPANIES;

/** Short names for makers that scripts/catalog/overrides.json does not shorten yet. */
export const COMPANY_SHORTS: Partial<Record<CompanyCode, string>> = {
  RAD: "Radiant",
  BEA: "Beacon",
  IBN: "Ibn Sina",
  ORI: "Orion",
};

/** How each maker writes its batch numbers: L a letter, N a digit, YY and MM the making date. */
export const BATCH_FORMATS: Partial<Record<CompanyCode, string>> = {
  BEX: "LLYYNNN",
  SQU: "YLNNNNN",
  INC: "YYNNN",
  REN: "RYYMMNN",
  ACI: "LNNNN",
  SKF: "YYLNNN",
  OPS: "LL-NNNN",
  HPL: "HYYNNNN",
  NOV: "NRNLNNN",
  SMC: "YYMMNNL",
};
export const DEFAULT_BATCH_FORMAT = "LYYMMNN";

// ---------------------------------------------------------------------------------------------
// Categories and medicines

/**
 * How people buy it: `acute` a few loose tablets or a strip or two, `chronic` strips or a whole box for
 * the month, `single` one bottle / tube / vial, `many` several small pieces at once.
 */
export type BuyingStyle = "acute" | "chronic" | "single" | "many";

export interface SeedCategory {
  key: string;
  name: string;
}
export const CATEGORIES: SeedCategory[] = [
  { key: "pain", name: "জ্বর ও ব্যথা" },
  { key: "gastric", name: "গ্যাস্ট্রিক ও পেট" },
  { key: "antibiotic", name: "অ্যান্টিবায়োটিক" },
  { key: "allergy", name: "অ্যালার্জি ও কাশি" },
  { key: "diabetes", name: "ডায়াবেটিস" },
  { key: "heart", name: "প্রেসার ও হার্ট" },
  { key: "vitamin", name: "ভিটামিন ও মিনারেল" },
  { key: "skin", name: "ত্বকের ওষুধ" },
  { key: "eye", name: "চোখ, কান ও নাক" },
  { key: "asthma", name: "হাঁপানি ও ইনহেলার" },
  { key: "injection", name: "ইনজেকশন ও স্যালাইন" },
  { key: "women", name: "মা ও নারীস্বাস্থ্য" },
  { key: "nerve", name: "ঘুম ও স্নায়ু" },
  { key: "surgical", name: "সার্জিক্যাল ও যন্ত্রপাতি" },
  { key: "baby", name: "শিশু ও পরিচর্যা" },
];

export interface SeedMedicine {
  brand: string;
  /** Generic(s) with strength, as a registry writes them. */
  generic: string;
  form: string;
  company: CompanyCode;
  /** Base units in a strip and a box; 0: sold only whole (a bottle, a tube). */
  strip: number;
  box: number;
  /** MRP in taka, per strip (or per piece when there is no strip). */
  mrp: number;
  /** How often it is bought, against the others. */
  weight: number;
  shelf: string;
  rx: RxClass;
  category: string;
  style: BuyingStyle;
}

type Section = [
  category: string,
  style: BuyingStyle,
  rx: RxClass,
  rows: string,
];

/**
 * brand | generic | form | maker | strip | box | MRP (৳ per strip or piece) | weight | shelf [| class] [| style]
 */
const SECTIONS: Section[] = [
  [
    "pain",
    "acute",
    "otc",
    `
Napa|Paracetamol 500 mg|Tablet|BEX|10|500|12|46|A-1
Napa Extend|Paracetamol 665 mg|Extended Release Tablet|BEX|12|120|24|22|A-1
Napa Extra|Paracetamol 500 mg + Caffeine 65 mg|Tablet|BEX|12|240|30|34|A-1
Napa|Paracetamol 120 mg/5 ml|Syrup|BEX|0|0|35|20|A-2||single
Napa|Paracetamol 125 mg|Suppository|BEX|5|20|20|4|ফ্রিজ
Ace|Paracetamol 500 mg|Tablet|SQU|10|500|12|28|A-1
Ace Plus|Paracetamol 500 mg + Caffeine 65 mg|Tablet|SQU|10|200|25|24|A-1
Ace|Paracetamol 120 mg/5 ml|Suspension|SQU|0|0|35|12|A-2||single
Renova|Paracetamol 500 mg|Tablet|OPS|10|200|12|8|A-1
Rolac|Ketorolac Tromethamine 10 mg|Tablet|REN|10|50|120|12|A-3|rx
Torax|Ketorolac Tromethamine 10 mg|Tablet|SQU|10|50|120|9|A-3|rx
Naprosyn|Naproxen 500 mg|Tablet|RAD|10|50|160|12|A-3|rx
Xenapro|Naproxen 500 mg|Tablet|REN|10|50|110|7|A-3|rx
Clofenac|Diclofenac Sodium 50 mg|Delayed Release Tablet|SQU|10|200|20|10|A-3|rx
Flexi|Aceclofenac 100 mg|Tablet|SQU|10|100|50|14|A-3|rx
Reservix|Aceclofenac 100 mg|Tablet|INC|10|100|50|8|A-3|rx
Etorix|Etoricoxib 90 mg|Tablet|SKF|10|30|140|9|A-3|rx
Inflam|Ibuprofen 400 mg|Tablet|BEX|10|100|20|5|A-3|rx
Beklo|Baclofen 10 mg|Tablet|OPS|10|50|80|9|A-4|rx
Myolax|Tolperisone Hydrochloride 50 mg|Tablet|INC|10|50|110|8|A-4|rx
Algin|Tiemonium Methylsulphate 50 mg|Tablet|REN|10|100|80|13|A-4|rx
Anadol|Tramadol Hydrochloride 50 mg|Capsule|SQU|10|30|80|2|লকার|rx
`,
  ],
  [
    "gastric",
    "acute",
    "otc",
    `
Seclo|Omeprazole 20 mg|Capsule|SQU|10|120|60|44|B-1||chronic
Losectil|Omeprazole 20 mg|Capsule|SKF|10|100|60|18|B-1||chronic
Sergel|Esomeprazole 20 mg|Capsule|HPL|10|100|70|46|B-1||chronic
Maxpro|Esomeprazole 20 mg|Tablet|REN|14|98|98|34|B-1||chronic
Nexum|Esomeprazole 40 mg|Capsule|SQU|10|50|110|16|B-1||chronic
Esonix|Esomeprazole 20 mg|Tablet|INC|10|100|70|14|B-1||chronic
Finix|Rabeprazole Sodium 20 mg|Tablet|OPS|10|100|70|13|B-2||chronic
Rabeca|Rabeprazole Sodium 20 mg|Tablet|ACI|10|50|80|7|B-2||chronic
Pantonix|Pantoprazole 20 mg|Tablet|INC|14|98|98|26|B-2||chronic
Pantonix|Pantoprazole 40 mg|Tablet|INC|10|50|90|12|B-2||chronic
Famotack|Famotidine 20 mg|Tablet|SQU|10|100|40|8|B-2
Antacid Plus|Aluminium Hydroxide 200 mg + Magnesium Hydroxide 400 mg + Simethicone 30 mg|Chewable Tablet|SQU|10|200|25|14|B-3
Entacyd Plus|Aluminium Hydroxide 200 mg/5 ml + Magnesium Hydroxide 400 mg/5 ml + Simethicone 30 mg/5 ml|Suspension|SQU|0|0|110|10|B-3||single
Marlox Plus|Aluminium Hydroxide 200 mg/5 ml + Magnesium Hydroxide 400 mg/5 ml + Simethicone 30 mg/5 ml|Suspension|INC|0|0|110|6|B-3||single
Gaviflux|Sodium Alginate 500 mg/10 ml + Potassium Bicarbonate 100 mg/10 ml|Suspension|HPL|0|0|250|9|B-3||single
Omidon|Domperidone 10 mg|Tablet|INC|10|100|35|20|B-4
Don A|Domperidone 10 mg|Tablet|ACI|10|100|35|6|B-4
Emistat|Ondansetron 8 mg|Tablet|HPL|10|50|100|10|B-4|rx
Imotil|Loperamide Hydrochloride 2 mg|Capsule|SQU|10|100|20|5|B-4
Tynium|Tiemonium Methylsulphate 50 mg|Tablet|ACM|10|100|80|5|B-4|rx
Avolac|Lactulose 3.35 g/5 ml|Syrup|ARI|0|0|160|8|B-3||single
Zymet|Pancreatin 325 mg|Tablet|BEX|10|100|100|5|B-4
ORSaline-N|Sodium Chloride 1.3 g + Potassium Chloride 0.75 g + Glucose 6.75 g|Sachet|SMC|0|20|6|32|কাউন্টার||many
Tasty Saline|Sodium Chloride 1.3 g + Potassium Chloride 0.75 g + Glucose 6.75 g|Sachet|ACM|0|20|7|14|কাউন্টার||many
SMC Zinc|Zinc Sulphate 20 mg|Dispersible Tablet|SMC|10|100|30|9|B-4
`,
  ],
  [
    "antibiotic",
    "acute",
    "antibiotic",
    `
Zimax|Azithromycin 500 mg|Tablet|SQU|6|18|240|20|C-1
Azithrocin|Azithromycin 500 mg|Tablet|BEX|6|18|240|12|C-1
Zithrin|Azithromycin 200 mg/5 ml|Powder for Suspension|REN|0|0|135|8|C-2||single
Cef-3|Cefixime 200 mg|Capsule|SQU|7|21|315|14|C-1
Cef-3 DS|Cefixime 400 mg|Capsule|SQU|6|12|360|6|C-1
Emixef|Cefixime 100 mg/5 ml|Powder for Suspension|INC|0|0|210|7|C-2||single
Cefotil|Cefuroxime 500 mg|Tablet|SQU|7|14|350|8|C-1
Kilbac|Cefuroxime 250 mg|Tablet|INC|7|14|210|4|C-1
Moxacil|Amoxicillin 500 mg|Capsule|SQU|10|100|75|15|C-3
Tycil|Amoxicillin 125 mg/5 ml|Powder for Suspension|BEX|0|0|70|5|C-2||single
Moxaclav|Amoxicillin 500 mg + Clavulanic Acid 125 mg|Tablet|SQU|6|18|300|9|C-1
Fimoxyclav|Amoxicillin 500 mg + Clavulanic Acid 125 mg|Tablet|ARI|6|18|300|3|C-1
Ciprocin|Ciprofloxacin 500 mg|Tablet|SQU|10|50|150|15|C-3
Neofloxin|Ciprofloxacin 500 mg|Tablet|BEX|10|50|150|6|C-3
Levoking|Levofloxacin 500 mg|Tablet|BEA|10|30|150|4|C-3
Doxicap|Doxycycline 100 mg|Capsule|REN|10|100|22|9|C-3
Flagyl|Metronidazole 400 mg|Tablet|SAN|10|200|18|12|C-3
Filmet|Metronidazole 400 mg|Tablet|BEX|10|200|17|13|C-3
Amodis|Metronidazole 200 mg/5 ml|Suspension|SQU|0|0|40|6|C-2||single
Phylopen|Flucloxacillin 500 mg|Capsule|SQU|7|28|98|8|C-3
Fluclox|Flucloxacillin 500 mg|Capsule|ACI|10|50|140|4|C-3
Clarin|Clarithromycin 500 mg|Tablet|DIL|7|14|315|2|C-1
Lebac|Cephradine 500 mg|Capsule|SQU|7|28|105|6|C-3
Nintoin SR|Nitrofurantoin 100 mg|Sustained Release Capsule|SKF|10|30|180|3|C-3
`,
  ],
  [
    "allergy",
    "acute",
    "otc",
    `
Fexo|Fexofenadine Hydrochloride 120 mg|Tablet|SQU|10|50|90|34|D-1
Fexo|Fexofenadine Hydrochloride 180 mg|Tablet|SQU|10|30|120|11|D-1
Fenadin|Fexofenadine Hydrochloride 120 mg|Tablet|REN|10|50|90|14|D-1
Telfast|Fexofenadine Hydrochloride 120 mg|Tablet|SAN|10|50|100|3|D-1
Alatrol|Cetirizine Hydrochloride 10 mg|Tablet|SQU|10|100|30|20|D-1
Rupa|Rupatadine 10 mg|Tablet|ARI|10|50|120|10|D-1
Deslor|Desloratadine 5 mg|Tablet|ORI|10|50|40|7|D-1
Purotrol|Levocetirizine Dihydrochloride 5 mg|Tablet|SQU|10|100|40|6|D-1
Histacin|Chlorpheniramine Maleate 4 mg|Tablet|ACM|10|500|4|12|D-1
Monas|Montelukast 10 mg|Tablet|ACM|15|30|263|27|D-2|rx|chronic
Montair|Montelukast 10 mg|Tablet|INC|15|30|263|14|D-2|rx|chronic
Provair|Montelukast 10 mg|Tablet|OPS|10|30|175|6|D-2|rx|chronic
Doxiva|Doxofylline 200 mg|Tablet|SQU|10|50|80|8|D-2|rx|chronic
Tusca Plus|Guaifenesin 100 mg/5 ml + Levomenthol 1.1 mg/5 ml + Diphenhydramine Hydrochloride 14 mg/5 ml|Syrup|SQU|0|0|85|16|D-3||single
Adovas|Vasaka 134 mg/5 ml|Syrup|SQU|0|0|80|18|D-3||single
Ambrox|Ambroxol Hydrochloride 15 mg/5 ml|Syrup|SQU|0|0|50|14|D-3||single
Mucospel|Bromhexine Hydrochloride 4 mg/5 ml|Syrup|BEX|0|0|45|5|D-3||single
Brofex|Dextromethorphan 10 mg/5 ml|Syrup|SQU|0|0|100|8|D-3||single
Alatrol|Cetirizine Hydrochloride 5 mg/5 ml|Syrup|SQU|0|0|35|8|D-3||single
`,
  ],
  [
    "diabetes",
    "chronic",
    "rx",
    `
Comet|Metformin Hydrochloride 500 mg|Tablet|SQU|10|100|50|24|E-1
Comet|Metformin Hydrochloride 850 mg|Tablet|SQU|10|50|60|10|E-1
Informet|Metformin Hydrochloride 500 mg|Tablet|BEX|10|100|40|7|E-1
Linita|Linagliptin 5 mg|Tablet|INC|10|30|220|13|E-1
Linatab|Linagliptin 5 mg|Tablet|HPL|10|30|220|4|E-1
Siglimet|Sitagliptin 50 mg + Metformin Hydrochloride 500 mg|Tablet|SQU|10|30|180|11|E-1
Galvus Met|Vildagliptin 50 mg + Metformin Hydrochloride 500 mg|Tablet|RAD|10|30|260|7|E-1
Empa|Empagliflozin 10 mg|Tablet|BEA|10|30|250|8|E-1
Diamicron MR|Gliclazide 60 mg|Modified Release Tablet|SQU|15|30|225|9|E-2
Comprid|Gliclazide 80 mg|Tablet|SQU|10|100|80|8|E-2
Secrin|Glimepiride 2 mg|Tablet|SQU|10|50|90|9|E-2
Amaryl|Glimepiride 1 mg|Tablet|SAN|15|30|120|4|E-2
Mixtard 30|Insulin Human 100 IU/ml|Injection|NOV|0|0|420|7|ফ্রিজ||single
NovoMix 30 Penfill|Insulin Aspart 100 IU/ml|Cartridge|NOV|0|5|690|8|ফ্রিজ||single
Maxsulin 30/70|Insulin Human 100 IU/ml|Injection|INC|0|0|390|4|ফ্রিজ||single
Lantus SoloStar|Insulin Glargine 100 IU/ml|Prefilled Pen|SAN|0|5|1150|4|ফ্রিজ||single
`,
  ],
  [
    "heart",
    "chronic",
    "rx",
    `
Osartil|Losartan Potassium 50 mg|Tablet|INC|10|50|100|24|F-1
Angilock|Losartan Potassium 50 mg|Tablet|SQU|10|50|100|18|F-1
Osartil Plus|Losartan Potassium 50 mg + Hydrochlorothiazide 12.5 mg|Tablet|INC|10|30|110|8|F-1
Olmezest|Olmesartan Medoxomil 20 mg|Tablet|BEA|10|30|140|11|F-1
Bizoran|Amlodipine 5 mg + Olmesartan Medoxomil 20 mg|Tablet|BEX|10|30|170|13|F-1
Amdocal|Amlodipine 5 mg|Tablet|BEX|10|100|60|18|F-1
Camlodin|Amlodipine 5 mg|Tablet|SQU|10|100|60|12|F-1
Camoval|Amlodipine 5 mg + Valsartan 80 mg|Tablet|SQU|10|30|160|5|F-1
Bisocor|Bisoprolol Fumarate 2.5 mg|Tablet|SQU|14|28|98|12|F-2
Bisocor|Bisoprolol Fumarate 5 mg|Tablet|SQU|14|28|154|6|F-2
Betaloc|Metoprolol Tartrate 50 mg|Tablet|BEX|10|100|70|4|F-2
Nebita|Nebivolol 5 mg|Tablet|INC|10|30|120|4|F-2
Atova|Atorvastatin 10 mg|Tablet|BEX|10|50|120|15|F-2
Rosuva|Rosuvastatin 10 mg|Tablet|SQU|10|30|220|17|F-2
Rovast|Rosuvastatin 5 mg|Tablet|HPL|10|50|120|7|F-2
Ecosprin|Aspirin 75 mg|Delayed Release Tablet|ACM|10|200|8|15|F-3
Clopid|Clopidogrel 75 mg|Tablet|DIL|10|50|120|8|F-3
Lopirel Plus|Clopidogrel 75 mg + Aspirin 75 mg|Tablet|INC|10|30|130|7|F-3
Fusid|Furosemide 40 mg|Tablet|SQU|10|100|10|5|F-3
Edeloss Plus|Spironolactone 50 mg + Furosemide 20 mg|Tablet|SQU|10|50|90|5|F-3
Nidocard Retard|Nitroglycerin 2.6 mg|Sustained Release Tablet|DIL|10|100|70|5|F-3
`,
  ],
  [
    "vitamin",
    "chronic",
    "otc",
    `
Calbo-D|Calcium 500 mg + Vitamin D3 200 IU|Tablet|SQU|15|30|120|24|G-1
Coralcal-D|Calcium 500 mg + Vitamin D3 200 IU|Tablet|RAD|10|30|110|13|G-1
Coralcal-DX|Calcium 600 mg + Vitamin D3 400 IU|Tablet|RAD|15|30|240|9|G-1
Neuro-B|Vitamin B1 100 mg + Vitamin B6 200 mg + Vitamin B12 200 mcg|Tablet|SQU|10|50|100|18|G-1
Neurobest|Vitamin B1 100 mg + Vitamin B6 200 mg + Vitamin B12 200 mcg|Tablet|BEA|10|50|90|4|G-1
Bextram Gold|Multivitamin 1 mg + Multimineral 1 mg|Tablet|BEX|0|30|9|7|G-2
Filwel Gold|Multivitamin 1 mg + Multimineral 1 mg|Tablet|SQU|0|30|10|7|G-2
Aristovit B|Vitamin B1 5 mg + Vitamin B2 2 mg + Vitamin B6 2 mg|Tablet|BEX|10|300|15|9|G-2||acute
Ceevit|Ascorbic Acid 250 mg|Chewable Tablet|SQU|10|200|19|19|কাউন্টার||acute
D-Rise|Vitamin D3 40000 IU|Capsule|BEX|10|30|350|10|G-1
Zif-CI|Iron 50 mg + Folic Acid 0.5 mg + Zinc 22.5 mg|Capsule|SQU|10|100|50|11|G-2
E-Cap|Vitamin E 400 IU|Soft Gelatin Capsule|DIL|10|50|70|10|G-2
Pep-2|Zinc 10 mg/5 ml|Syrup|INC|0|0|50|7|G-3||single
Aristoplex|Vitamin B Complex 5 mg/5 ml|Syrup|ARI|0|0|100|5|G-3||single
`,
  ],
  [
    "skin",
    "single",
    "otc",
    `
Fungidal-HC|Miconazole Nitrate 2 % + Hydrocortisone 1 %|Cream|SQU|0|0|65|9|H-1|rx
Pevisone|Econazole Nitrate 1 % + Triamcinolone Acetonide 0.1 %|Cream|INC|0|0|80|8|H-1|rx
Dermasol|Clobetasol Propionate 0.05 %|Ointment|SQU|0|0|70|6|H-1|rx
Fusid Skin|Fusidic Acid 2 %|Cream|ACI|0|0|120|5|H-1|rx
Bactrocin|Mupirocin 2 %|Ointment|SQU|0|0|150|6|H-1|rx
Burna|Silver Sulfadiazine 1 %|Cream|SQU|0|0|55|6|H-1
Viodin|Povidone Iodine 5 %|Ointment|SQU|0|0|45|7|H-2
Viodin|Povidone Iodine 10 %|Topical Solution|SQU|0|0|80|6|H-2
Voltalin Emulgel|Diclofenac 1.16 %|Gel|RAD|0|0|140|7|H-2
Scabex|Permethrin 5 %|Cream|DIL|0|0|65|8|H-1
Select Plus|Ketoconazole 2 %|Medicated Shampoo|SQU|0|0|250|6|H-2
`,
  ],
  [
    "eye",
    "single",
    "rx",
    `
Tearon|Carboxymethylcellulose Sodium 0.5 %|Eye Drops|ARI|0|0|220|8|I-1|otc
Moxiflox|Moxifloxacin 0.5 %|Eye Drops|ARI|0|0|140|6|I-1
Optimox|Ciprofloxacin 0.3 %|Eye Drops|SQU|0|0|50|5|I-1
Patalon|Olopatadine 0.1 %|Eye Drops|ACI|0|0|150|5|I-1
Tobrason|Tobramycin 0.3 % + Dexamethasone 0.1 %|Eye Drops|ARI|0|0|180|4|I-1
Otosol|Ciprofloxacin 0.2 %|Ear Drops|OPS|0|0|60|4|I-1
Antazol|Xylometazoline Hydrochloride 0.1 %|Nasal Drops|SQU|0|0|20|15|I-2|otc
Norsol|Sodium Chloride 0.9 %|Nasal Drops|INC|0|0|22|11|I-2|otc
Nasomet|Mometasone Furoate 50 mcg/dose|Nasal Spray|SQU|0|0|250|5|I-2
`,
  ],
  [
    "asthma",
    "single",
    "rx",
    `
Sultolin|Salbutamol 100 mcg/dose|Inhaler|SQU|0|0|250|9|J-1
Azmasol|Salbutamol 100 mcg/dose|Inhaler|BEX|0|0|250|5|J-1
Bexitrol F|Salmeterol 25 mcg/dose + Fluticasone Propionate 250 mcg/dose|Inhaler|BEX|0|0|895|5|J-1
Ticamet|Salmeterol 25 mcg/dose + Fluticasone Propionate 125 mcg/dose|Inhaler|SQU|0|0|690|4|J-1
Windel Plus|Salbutamol 2.5 mg/3 ml + Ipratropium Bromide 0.5 mg/3 ml|Nebuliser Solution|INC|5|20|125|6|J-1||acute
Budicort|Budesonide 0.5 mg/2 ml|Nebuliser Solution|INC|5|20|250|4|J-1||acute
`,
  ],
  [
    "injection",
    "single",
    "rx",
    `
Ceftron|Ceftriaxone 1 g|Powder for Injection|SQU|0|0|190|8|K-1|antibiotic
Rofecin|Ceftriaxone 1 g|Powder for Injection|RAD|0|0|220|2|K-1|antibiotic
Rolac|Ketorolac Tromethamine 30 mg/ml|Injection Ampoule|REN|0|5|55|5|K-1
Neuro-B|Vitamin B1 100 mg + Vitamin B6 100 mg + Vitamin B12 1000 mcg|Injection Ampoule|SQU|0|10|30|5|K-1
Normal Saline|Sodium Chloride 0.9 %|IV Infusion|OPS|0|0|90|5|K-2
TT Vaccine|Tetanus Toxoid 40 IU/dose|Injection Ampoule|POP|0|10|90|4|ফ্রিজ
`,
  ],
  [
    "women",
    "acute",
    "rx",
    `
Femicon|Levonorgestrel 0.15 mg + Ethinylestradiol 0.03 mg|Tablet|SMC|28|84|45|14|L-1|otc|single
Norix|Levonorgestrel 1.5 mg|Tablet|SMC|1|10|70|6|L-1|otc
Folison|Folic Acid 5 mg|Tablet|ACI|10|100|8|8|L-1|otc
Duphaston|Dydrogesterone 10 mg|Tablet|HPL|10|20|480|4|L-1
Normens|Norethisterone 5 mg|Tablet|REN|10|100|60|8|L-1
Traxyl|Tranexamic Acid 500 mg|Capsule|OPS|10|30|200|4|L-1
Gynomix|Clotrimazole 500 mg|Vaginal Tablet|INC|1|10|80|3|L-1
Letrol|Letrozole 2.5 mg|Tablet|REN|10|30|350|2|L-1
Tyrox|Levothyroxine Sodium 50 mcg|Tablet|REN|30|90|66|11|L-1||chronic
`,
  ],
  [
    "nerve",
    "acute",
    "rx",
    `
Rivotril|Clonazepam 0.5 mg|Tablet|RAD|10|50|80|6|লকার|psychotropic
Pase|Clonazepam 0.5 mg|Tablet|OPS|10|50|60|3|লকার|psychotropic
Laxyl|Bromazepam 3 mg|Tablet|SQU|10|100|50|3|লকার|psychotropic
Gabex|Gabapentin 300 mg|Capsule|SQU|10|30|160|5|M-1||chronic
Pregaben|Pregabalin 75 mg|Capsule|OPS|10|30|160|7|M-1||chronic
Amilin|Amitriptyline 10 mg|Tablet|OPS|10|200|11|5|M-1
Stugeron|Cinnarizine 15 mg|Tablet|SKF|10|100|30|6|M-1
Tufnil|Tolfenamic Acid 200 mg|Tablet|ACI|10|30|100|8|M-1
Setra|Sertraline 50 mg|Tablet|INC|10|30|100|3|M-1||chronic
`,
  ],
];

export const MEDICINES: SeedMedicine[] = SECTIONS.flatMap(
  ([category, style, rx, rows]) =>
    rows
      .trim()
      .split("\n")
      .map((row): SeedMedicine => {
        const c = row.split("|").map((x) => x.trim());
        return {
          brand: c[0],
          generic: c[1],
          form: c[2],
          company: c[3] as CompanyCode,
          strip: Number(c[4]),
          box: Number(c[5]),
          mrp: Number(c[6]),
          weight: Number(c[7]),
          shelf: c[8],
          rx: ((c[9] as RxClass) || rx) as RxClass,
          category,
          style: (c[10] as BuyingStyle) || style,
        };
      }),
);

// ---------------------------------------------------------------------------------------------
// Things that are not medicines (no batches, a plain selling price)

export interface SeedGoods {
  name: string;
  unit: "pcs" | "packet" | "box";
  category: string;
  buy: number;
  sell: number;
  weight: number;
  style: BuyingStyle;
}
export const GOODS: SeedGoods[] = [
  ["সেনোরা স্যানিটারি ন্যাপকিন ১০ পিস", "packet", "baby", 98, 120, 15, "single"],
  ["জয়া স্যানিটারি ন্যাপকিন ৮ পিস", "packet", "baby", 48, 60, 11, "single"],
  ["নিওকেয়ার বেবি ডায়াপার M ৫০ পিস", "packet", "baby", 860, 990, 5, "single"],
  ["সুপারমম বেবি ডায়াপার L ২৪ পিস", "packet", "baby", 545, 640, 6, "single"],
  ["অ্যাডাল্ট ডায়াপার L ১০ পিস", "packet", "baby", 640, 760, 4, "single"],
  ["বেবি ওয়াইপস ১২০ পিস", "packet", "baby", 170, 210, 5, "single"],
  ["বেবি লোশন ২০০ মিলি", "pcs", "baby", 285, 340, 3, "single"],
  ["ফিডার বোতল ২৫০ মিলি", "pcs", "baby", 180, 230, 2, "single"],
  ["ডিজিটাল থার্মোমিটার", "pcs", "surgical", 105, 150, 6, "single"],
  ["ডিজিটাল প্রেসার মাপার মেশিন", "pcs", "surgical", 1850, 2250, 1, "single"],
  ["গ্লুকোমিটার স্ট্রিপ ২৫ পিস", "box", "surgical", 560, 680, 4, "single"],
  ["সার্জিক্যাল মাস্ক", "pcs", "surgical", 2.2, 5, 16, "many"],
  ["গজ ব্যান্ডেজ ৩ ইঞ্চি", "pcs", "surgical", 14, 20, 8, "many"],
  ["ক্রেপ ব্যান্ডেজ ৪ ইঞ্চি", "pcs", "surgical", 95, 130, 4, "single"],
  ["ব্যান্ড-এইড স্ট্রিপ", "pcs", "surgical", 1.6, 3, 16, "many"],
  ["তুলা ১০০ গ্রাম", "packet", "surgical", 48, 65, 5, "single"],
  ["ডিসপোজেবল সিরিঞ্জ ৫ মিলি", "pcs", "surgical", 6.5, 10, 12, "many"],
  ["ইনসুলিন সিরিঞ্জ ১ মিলি", "pcs", "surgical", 8, 12, 9, "many"],
  ["হ্যান্ড স্যানিটাইজার ২০০ মিলি", "pcs", "surgical", 105, 130, 4, "single"],
  ["হট ওয়াটার ব্যাগ", "pcs", "surgical", 210, 290, 2, "single"],
].map(([name, unit, category, buy, sell, weight, style]) => ({
  name,
  unit,
  category,
  buy,
  sell,
  weight,
  style,
})) as SeedGoods[];

// ---------------------------------------------------------------------------------------------
// Medicines of the catalog that the shop does NOT stock (POS catalog search shows them too)

/** brand | generic | form | maker [| class when not "rx"] */
export const CATALOG_ONLY = `
Tamen|Paracetamol 500 mg|Tablet|SKF|otc
Fast|Paracetamol 500 mg|Tablet|ACM|otc
Xpa|Paracetamol 500 mg|Tablet|ARI|otc
Napa|Paracetamol 80 mg/ml|Oral Drops|BEX|otc
Napa|Paracetamol 250 mg|Suppository|BEX|otc
Napa|Paracetamol 500 mg|Suppository|BEX|otc
Napa One|Paracetamol 1000 mg|Tablet|BEX|otc
Ace|Paracetamol 80 mg/ml|Oral Drops|SQU|otc
Ace XR|Paracetamol 665 mg|Extended Release Tablet|SQU|otc
Ace|Paracetamol 250 mg|Suppository|SQU|otc
Tamen Turbo|Paracetamol 500 mg + Caffeine 65 mg|Tablet|SKF|otc
Clofenac SR|Diclofenac Sodium 100 mg|Sustained Release Capsule|SQU
Clofenac|Diclofenac Sodium 75 mg/3 ml|Injection Ampoule|SQU
Voltalin SR|Diclofenac Sodium 100 mg|Sustained Release Tablet|RAD
Ultrafen|Diclofenac Sodium 50 mg|Delayed Release Tablet|BEX
Mobifen|Diclofenac Sodium 50 mg|Delayed Release Tablet|ACI
Etorix|Etoricoxib 60 mg|Tablet|SKF
Etorix|Etoricoxib 120 mg|Tablet|SKF
Tory|Etoricoxib 90 mg|Tablet|SQU
Coxitor|Etoricoxib 90 mg|Tablet|HPL
Naprox|Naproxen 500 mg|Tablet|SKF
Napro-A|Naproxen 500 mg|Tablet|ACM
Naprosyn Plus|Naproxen 500 mg + Esomeprazole 20 mg|Tablet|RAD
Zerodol|Aceclofenac 100 mg|Tablet|ACI
Movex|Aceclofenac 100 mg|Tablet|HPL
Etorac|Ketorolac Tromethamine 10 mg|Tablet|INC
Winop|Ketorolac Tromethamine 10 mg|Tablet|BEA
Flexilax|Baclofen 10 mg|Tablet|INC
Beklo|Baclofen 5 mg|Tablet|OPS
Myonil|Tolperisone Hydrochloride 50 mg|Tablet|SQU
Seclo|Omeprazole 40 mg|Capsule|SQU|otc
Seclo|Omeprazole 40 mg|Powder for Injection|SQU
Xeldrin|Omeprazole 20 mg|Capsule|ACI|otc
Cosec|Omeprazole 20 mg|Capsule|DIL|otc
Omenix|Omeprazole 20 mg|Capsule|INC|otc
PPI|Omeprazole 20 mg|Capsule|ACM|otc
Sergel|Esomeprazole 40 mg|Capsule|HPL|otc
Maxpro|Esomeprazole 40 mg|Tablet|REN|otc
Nexum|Esomeprazole 20 mg|Capsule|SQU|otc
Esoral|Esomeprazole 20 mg|Tablet|SKF|otc
Opton|Esomeprazole 20 mg|Tablet|BEX|otc
Progut|Esomeprazole 20 mg|Capsule|POP|otc
Emep|Esomeprazole 20 mg|Tablet|ARI|otc
Acifix|Rabeprazole Sodium 20 mg|Tablet|BEX|otc
Rabe|Rabeprazole Sodium 20 mg|Tablet|ARI|otc
Pantid|Pantoprazole 20 mg|Tablet|OPS|otc
Trupan|Pantoprazole 40 mg|Tablet|SQU|otc
Dexilend|Dexlansoprazole 30 mg|Delayed Release Capsule|INC
Vonomax|Vonoprazan 20 mg|Tablet|REN
Famodin|Famotidine 20 mg|Tablet|ACM|otc
Motigut|Domperidone 10 mg|Tablet|SQU|otc
Omidon|Domperidone 5 mg/5 ml|Suspension|INC|otc
Emistat|Ondansetron 4 mg/5 ml|Syrup|HPL
Emistat|Ondansetron 8 mg/4 ml|Injection Ampoule|HPL
Ofran|Ondansetron 8 mg|Tablet|SQU
Osmolax|Lactulose 3.35 g/5 ml|Syrup|SQU|otc
Butapan|Hyoscine Butylbromide 10 mg|Tablet|SQU
Visral|Tiemonium Methylsulphate 50 mg|Tablet|SQU
Nitazox|Nitazoxanide 500 mg|Tablet|SQU
Zox|Nitazoxanide 100 mg/5 ml|Powder for Suspension|SQU
Zimax|Azithromycin 200 mg/5 ml|Powder for Suspension|SQU|antibiotic
Zimax|Azithromycin 250 mg|Capsule|SQU|antibiotic
Tridosil|Azithromycin 500 mg|Tablet|INC|antibiotic
Zibac|Azithromycin 500 mg|Tablet|POP|antibiotic
Zithrin|Azithromycin 500 mg|Tablet|REN|antibiotic
AZ|Azithromycin 500 mg|Tablet|ARI|antibiotic
Cef-3|Cefixime 100 mg/5 ml|Powder for Suspension|SQU|antibiotic
Denvar|Cefixime 200 mg|Capsule|INC|antibiotic
Orcef|Cefixime 200 mg|Capsule|REN|antibiotic
Triocim|Cefixime 200 mg|Capsule|BEX|antibiotic
Rofixim|Cefixime 200 mg|Capsule|RAD|antibiotic
T-Cef|Cefixime 200 mg|Capsule|DIL|antibiotic
Kilbac|Cefuroxime 500 mg|Tablet|INC|antibiotic
Turbocef|Cefuroxime 500 mg|Tablet|BEX|antibiotic
Rofurox|Cefuroxime 250 mg|Tablet|RAD|antibiotic
Vanprox|Cefpodoxime 200 mg|Capsule|INC|antibiotic
Taxetil|Cefpodoxime 100 mg|Capsule|ACM|antibiotic
Moxacil|Amoxicillin 250 mg|Capsule|SQU|antibiotic
Moxacil|Amoxicillin 125 mg/5 ml|Powder for Suspension|SQU|antibiotic
Tycil|Amoxicillin 500 mg|Capsule|BEX|antibiotic
Fimoxyl|Amoxicillin 500 mg|Capsule|ARI|antibiotic
Ciprocin|Ciprofloxacin 250 mg|Tablet|SQU|antibiotic
Beuflox|Ciprofloxacin 500 mg|Tablet|INC|antibiotic
Flontin|Ciprofloxacin 500 mg|Tablet|REN|antibiotic
Trevox|Levofloxacin 500 mg|Tablet|SQU|antibiotic
Evo|Levofloxacin 500 mg|Tablet|BEX|antibiotic
Leo|Levofloxacin 500 mg|Tablet|ACM|antibiotic
Doxin|Doxycycline 100 mg|Capsule|OPS|antibiotic
Metryl|Metronidazole 400 mg|Tablet|OPS|antibiotic
Flamyd|Metronidazole 400 mg|Tablet|INC|antibiotic
Amodis|Metronidazole 400 mg|Tablet|SQU|antibiotic
Claricin|Clarithromycin 500 mg|Tablet|ACM|antibiotic
Remac|Clarithromycin 500 mg|Tablet|SQU|antibiotic
Eromycin|Erythromycin 500 mg|Tablet|SQU|antibiotic
Sefrad|Cephradine 500 mg|Capsule|SAN|antibiotic
Ceftron|Ceftriaxone 500 mg|Powder for Injection|SQU|antibiotic
Exephin|Ceftriaxone 1 g|Powder for Injection|INC|antibiotic
Arixon|Ceftriaxone 1 g|Powder for Injection|BEX|antibiotic
Fexo|Fexofenadine Hydrochloride 30 mg/5 ml|Suspension|SQU|otc
Fexofast|Fexofenadine Hydrochloride 120 mg|Tablet|INC|otc
Axodin|Fexofenadine Hydrochloride 120 mg|Tablet|BEX|otc
Fixal|Fexofenadine Hydrochloride 120 mg|Tablet|OPS|otc
Acitrin|Cetirizine Hydrochloride 10 mg|Tablet|ACI|otc
Cetizin|Cetirizine Hydrochloride 10 mg|Tablet|OPS|otc
Rupin|Rupatadine 10 mg|Tablet|INC|otc
Bilista|Bilastine 20 mg|Tablet|SQU
Bilamax|Bilastine 20 mg|Tablet|BEX
Ebatin|Ebastine 10 mg|Tablet|SQU
Loratin|Loratadine 10 mg|Tablet|SQU|otc
Monas|Montelukast 5 mg|Chewable Tablet|ACM
Monas|Montelukast 4 mg|Chewable Tablet|ACM
Lumona|Montelukast 10 mg|Tablet|REN
Reversair|Montelukast 10 mg|Tablet|ACI
Trilock|Montelukast 10 mg|Tablet|BEX
Arokast|Montelukast 10 mg|Tablet|ARI
Tofen|Ketotifen 1 mg|Tablet|BEX
Tofen|Ketotifen 1 mg/5 ml|Syrup|BEX
Doxiva|Doxofylline 100 mg/5 ml|Syrup|SQU
Mucolyt|Bromhexine Hydrochloride 4 mg/5 ml|Syrup|OPS|otc
Ambolyt|Ambroxol Hydrochloride 15 mg/5 ml|Syrup|INC|otc
Basok|Vasaka 134 mg/5 ml|Syrup|ACM|otc
Tomephen|Guaifenesin 100 mg/5 ml|Syrup|OPS|otc
Metfo|Metformin Hydrochloride 500 mg|Tablet|INC
Oramet|Metformin Hydrochloride 500 mg|Tablet|ACI
Nobesit|Metformin Hydrochloride 500 mg|Tablet|ARI
Comet XR|Metformin Hydrochloride 1000 mg|Extended Release Tablet|SQU
Linaglip|Linagliptin 5 mg|Tablet|SQU
Lijenta|Linagliptin 5 mg|Tablet|BEX
Linita-M|Linagliptin 2.5 mg + Metformin Hydrochloride 500 mg|Tablet|INC
Sitagil|Sitagliptin 50 mg|Tablet|INC
Sliptin|Sitagliptin 100 mg|Tablet|SQU
Vildapin|Vildagliptin 50 mg|Tablet|INC
Empaglif|Empagliflozin 10 mg|Tablet|INC
Jardian|Empagliflozin 25 mg|Tablet|HPL
Dapaglip|Dapagliflozin 10 mg|Tablet|SQU
Dimerol|Gliclazide 80 mg|Tablet|INC
Glimirid|Glimepiride 2 mg|Tablet|ACM
Losita|Glimepiride 2 mg|Tablet|INC
Ansulin 30/70|Insulin Human 100 IU/ml|Injection|SQU
Actrapid|Insulin Human 100 IU/ml|Injection|NOV
NovoRapid|Insulin Aspart 100 IU/ml|Cartridge|NOV
Vibrenta|Insulin Glargine 100 IU/ml|Cartridge|INC
Losan|Losartan Potassium 50 mg|Tablet|ARI
Prosan|Losartan Potassium 50 mg|Tablet|BEX
Osartil|Losartan Potassium 25 mg|Tablet|INC
Osartil|Losartan Potassium 100 mg|Tablet|INC
Angilock Plus|Losartan Potassium 50 mg + Hydrochlorothiazide 12.5 mg|Tablet|SQU
Olmesan|Olmesartan Medoxomil 20 mg|Tablet|ACI
Abetis|Olmesartan Medoxomil 20 mg|Tablet|ARI
Olmecar|Olmesartan Medoxomil 40 mg|Tablet|INC
Telmitan|Telmisartan 40 mg|Tablet|SQU
Telma|Telmisartan 40 mg|Tablet|HPL
Cardipin|Amlodipine 5 mg|Tablet|ACM
Amlocard|Amlodipine 5 mg|Tablet|DIL
Amdocal Plus|Amlodipine 5 mg + Atenolol 50 mg|Tablet|BEX
Tenoloc|Atenolol 50 mg|Tablet|ACI
Tenoren|Atenolol 50 mg|Tablet|ACM
Bisloc|Bisoprolol Fumarate 5 mg|Tablet|INC
Carvista|Carvedilol 6.25 mg|Tablet|INC
Cardizem|Diltiazem 60 mg|Tablet|SKF
Ramoril|Ramipril 2.5 mg|Capsule|ACI
Tiginor|Atorvastatin 10 mg|Tablet|INC
Lipicon|Atorvastatin 20 mg|Tablet|INC
Anzitor|Atorvastatin 10 mg|Tablet|SQU
Rosutin|Rosuvastatin 10 mg|Tablet|BEX
Rostil|Rosuvastatin 10 mg|Tablet|INC
Carva|Aspirin 75 mg|Delayed Release Tablet|SQU
Clognil|Clopidogrel 75 mg|Tablet|BEX
Anclog|Clopidogrel 75 mg|Tablet|SQU
Rivaban|Rivaroxaban 10 mg|Tablet|BEA
Lasix|Furosemide 40 mg|Tablet|SAN
Ostocal D|Calcium 500 mg + Vitamin D3 200 IU|Tablet|SKF|otc
Acical-D|Calcium 500 mg + Vitamin D3 200 IU|Tablet|ACI|otc
Calcin-D|Calcium 500 mg + Vitamin D3 200 IU|Tablet|REN|otc
Defrol|Vitamin D3 40000 IU|Capsule|SKF
Vital D|Vitamin D3 20000 IU|Capsule|INC
Neurolin|Vitamin B1 100 mg + Vitamin B6 200 mg + Vitamin B12 200 mcg|Tablet|INC|otc
Vitabion|Vitamin B1 100 mg + Vitamin B6 200 mg + Vitamin B12 200 mcg|Tablet|BEX|otc
Nutrivit C|Ascorbic Acid 250 mg|Chewable Tablet|ACI|otc
Vasco|Ascorbic Acid 250 mg|Chewable Tablet|OPS|otc
Feoglobin|Iron 60 mg + Folic Acid 0.35 mg|Capsule|DIL|otc
Hemofix FZ|Iron 48 mg + Folic Acid 0.5 mg + Zinc 22.5 mg|Tablet|SKF|otc
Xinc|Zinc 10 mg/5 ml|Syrup|SQU|otc
E-Gold|Vitamin E 200 IU|Soft Gelatin Capsule|SQU|otc
Fungidal|Miconazole Nitrate 2 %|Cream|SQU|otc
Afun|Clotrimazole 1 %|Cream|SQU|otc
Betnovate N|Betamethasone 0.1 % + Neomycin 0.5 %|Cream|RAD
Dermovate|Clobetasol Propionate 0.05 %|Cream|RAD
Nebanol|Neomycin 0.5 % + Bacitracin 500 IU/g|Ointment|SQU
Elimate|Permethrin 5 %|Cream|OPS|otc
Lotrix|Permethrin 5 %|Cream|INC|otc
Nizoder|Ketoconazole 2 %|Cream|ACI
Flugal|Fluconazole 150 mg|Capsule|SQU
Flugal|Fluconazole 50 mg|Capsule|SQU
Lucan-R|Fluconazole 150 mg|Capsule|REN
Itra|Itraconazole 100 mg|Capsule|SQU
Virux|Aciclovir 400 mg|Tablet|SQU
Algicon|Povidone Iodine 1 %|Mouthwash|INC|otc
Oralon|Chlorhexidine Gluconate 0.2 %|Mouthwash|SQU|otc
Iventi|Moxifloxacin 0.5 %|Eye Drops|SQU
Aristomox|Moxifloxacin 0.5 %|Eye Drops|BEX
Alacot|Olopatadine 0.1 %|Eye Drops|SQU
Cloram|Chloramphenicol 0.5 %|Eye Drops|ACI
Lubtear|Carboxymethylcellulose Sodium 0.5 %|Eye Drops|SQU|otc
Rhinozol|Oxymetazoline 0.05 %|Nasal Spray|ACI|otc
Flonasin|Fluticasone Propionate 50 mcg/dose|Nasal Spray|SQU
Brodil|Salbutamol 100 mcg/dose|Inhaler|ACI
Brodil|Salbutamol 2 mg/5 ml|Syrup|ACI
Beclomin|Beclomethasone 100 mcg/dose|Inhaler|SQU
Seretide|Salmeterol 25 mcg/dose + Fluticasone Propionate 250 mcg/dose|Inhaler|RAD
Tiova|Tiotropium 18 mcg|Inhalation Capsule|INC
Cortan|Prednisolone 5 mg|Tablet|INC
Deltasone|Prednisolone 5 mg|Tablet|REN
Oradexon|Dexamethasone 0.5 mg|Tablet|ORI
Deflacort|Deflazacort 6 mg|Tablet|SQU
Noriday|Norethisterone 0.35 mg|Tablet|SMC|otc
Emcon|Levonorgestrel 1.5 mg|Tablet|REN|otc
Minicon|Levonorgestrel 0.075 mg|Tablet|SMC|otc
Menogia|Norethisterone 5 mg|Tablet|ACM
Dydron|Dydrogesterone 10 mg|Tablet|INC
Thyrin|Levothyroxine Sodium 25 mcg|Tablet|SQU
Thyrox|Levothyroxine Sodium 50 mcg|Tablet|REN
Losectil MUPS|Omeprazole 20 mg|Tablet|SKF|otc
Neugaba|Pregabalin 50 mg|Capsule|INC
Lyrica|Pregabalin 75 mg|Capsule|HPL
Migranil|Tolfenamic Acid 200 mg|Tablet|SQU
Suzaron|Cinnarizine 15 mg|Tablet|ACI
Cinaron Plus|Cinnarizine 20 mg + Dimenhydrinate 40 mg|Tablet|SQU
Epitra|Clonazepam 0.5 mg|Tablet|SQU|psychotropic
Denixil|Clonazepam 1 mg|Tablet|REN|psychotropic
Tenil|Bromazepam 3 mg|Tablet|OPS|psychotropic
Seduxen|Diazepam 5 mg|Tablet|ORI|psychotropic
Neosaline|Sodium Chloride 1.3 g + Potassium Chloride 0.75 g + Glucose 6.75 g|Sachet|BEA|otc
Almex|Albendazole 400 mg|Chewable Tablet|SQU|otc
Alben DS|Albendazole 400 mg|Chewable Tablet|SKF|otc
Solas|Mebendazole 100 mg|Tablet|OPS|otc
Avloquin|Chloroquine Phosphate 250 mg|Tablet|ACI
Urokit|Potassium Citrate 1.5 g/5 ml|Oral Solution|SQU
Uromax|Tamsulosin 0.4 mg|Sustained Release Capsule|SQU
Prostacin|Tamsulosin 0.4 mg|Sustained Release Capsule|INC
Feburen|Febuxostat 40 mg|Tablet|SQU
Zyloric|Allopurinol 100 mg|Tablet|RAD
`
  .trim()
  .split("\n")
  .map((row) => {
    const [brand, generic, form, company, rx] = row.split("|");
    return {
      brand,
      generic,
      form,
      company: company as CompanyCode,
      rx: (rx || "rx") as RxClass,
    };
  });

// ---------------------------------------------------------------------------------------------
// Suppliers

export interface SeedSupplier {
  name: string;
  contactPerson: string;
  phone: string;
  address: string;
  companies: CompanyCode[];
  tpMode: "tp" | "tpVat" | "mrpLess";
  vatBp?: number;
  commissionBp?: number;
  creditDays: number;
  /** Brings the things that are not medicines. */
  goods?: true;
  /** What the shop owed when it started using the app, in taka. */
  previousDue?: number;
}
const phone = (n: number) => `01700-${String(n).padStart(6, "0")}`;
export const SUPPLIERS: SeedSupplier[] = [
  {
    name: "বেক্সিমকো ফার্মা ডিপো",
    contactPerson: "আরিফুল ইসলাম",
    phone: phone(901),
    address: "তেজগাঁও, ঢাকা",
    companies: ["BEX"],
    tpMode: "tp",
    creditDays: 15,
    previousDue: 18_400,
  },
  {
    name: "স্কয়ার ফার্মা ডিপো",
    contactPerson: "মনিরুজ্জামান খান",
    phone: phone(902),
    address: "মহাখালী, ঢাকা",
    companies: ["SQU"],
    tpMode: "tpVat",
    vatBp: 1740,
    creditDays: 15,
    previousDue: 32_650,
  },
  {
    name: "ইনসেপ্টা ফার্মা ডিপো",
    contactPerson: "তানভীর আহমেদ",
    phone: phone(903),
    address: "তেজগাঁও, ঢাকা",
    companies: ["INC"],
    tpMode: "tp",
    creditDays: 21,
  },
  {
    name: "রেনাটা ডিপো",
    contactPerson: "সাইফুল কবির",
    phone: phone(904),
    address: "মিরপুর, ঢাকা",
    companies: ["REN"],
    tpMode: "tpVat",
    vatBp: 1740,
    creditDays: 15,
  },
  {
    name: "এসিআই ডিপো",
    contactPerson: "হাবিবুর রহমান",
    phone: phone(905),
    address: "কাকরাইল, ঢাকা",
    companies: ["ACI"],
    tpMode: "tp",
    creditDays: 14,
  },
  {
    name: "এসকেএফ ডিপো",
    contactPerson: "ইমরান নাজির",
    phone: phone(906),
    address: "গুলশান, ঢাকা",
    companies: ["SKF"],
    tpMode: "tp",
    creditDays: 15,
  },
  {
    name: "অপসোনিন ফার্মা ডিপো",
    contactPerson: "জাহিদ হাসান",
    phone: phone(907),
    address: "বাসাবো, ঢাকা",
    companies: ["OPS"],
    tpMode: "mrpLess",
    commissionBp: 1400,
    creditDays: 10,
  },
  {
    name: "হেলথকেয়ার ফার্মা ডিপো",
    contactPerson: "ফরহাদ মাহমুদ",
    phone: phone(908),
    address: "নাখালপাড়া, ঢাকা",
    companies: ["HPL", "RAD"],
    tpMode: "tpVat",
    vatBp: 1740,
    creditDays: 15,
  },
  {
    name: "নিউ মডার্ন ড্রাগ হাউস (পাইকারি)",
    contactPerson: "আবদুস সাত্তার",
    phone: phone(909),
    address: "মিটফোর্ড, ঢাকা",
    companies: [
      "ARI",
      "DIL",
      "ACM",
      "POP",
      "BEA",
      "GEN",
      "IBN",
      "NOV",
      "SAN",
      "ORI",
    ],
    tpMode: "mrpLess",
    commissionBp: 1300,
    creditDays: 7,
    previousDue: 41_200,
  },
  {
    name: "আল-আমিন সার্জিক্যাল ও বেবি কেয়ার",
    contactPerson: "কামরুল হাসান",
    phone: phone(910),
    address: "বিএমএ ভবন মার্কেট, তোপখানা রোড, ঢাকা",
    companies: ["SMC"],
    tpMode: "tp",
    creditDays: 7,
    goods: true,
  },
];

// ---------------------------------------------------------------------------------------------
// Customers: made-up names, phone numbers that are plainly not real (01700-0000NN)

const CUSTOMER_NAMES = `
আব্দুল করিম মিয়া|রোকেয়া খাতুন|মোঃ শফিকুল ইসলাম|তাসলিমা বেগম|গোলাম মোস্তফা|সেলিনা হোসেন|নূরুল হক|ফাতেমা জোহরা
আনোয়ার হোসেন|মরিয়ম বিবি|দেলোয়ার জাহান|শাহনাজ পারভীন|সিরাজুল ইসলাম|রেহানা আক্তার|মিজানুর রহমান|কোহিনূর বেগম
হুমায়ুন কবীর|লাইলা আরজুমান|আলমগীর হোসেন|জাহানারা ইমাম খান|বিপ্লব কুমার সাহা|সুমিত্রা রানী দাস|আশরাফ আলী|নাজমা খানম
রফিকুল আলম|হাসিনা মমতাজ|তোফাজ্জল হোসেন|বিলকিস আরা|মোজাম্মেল হক|সাবিনা ইয়াসমিন|গৌতম চন্দ্র পাল|মাধবী সরকার
ওয়াহিদুজ্জামান|ফরিদা ইয়াসমিন|খলিলুর রহমান|দিলরুবা খান|জসিম উদ্দিন মোল্লা|আয়েশা সিদ্দিকা|শহিদুল্লাহ কাজী|মাহমুদা খাতুন
নজরুল ইসলাম ভূঁইয়া|পারুল আক্তার|আব্দুর রউফ|রাশেদা চৌধুরী|এমদাদুল হক|শিরিন সুলতানা|বেলাল হোসেন|নিলুফার ইয়াসমিন
সুব্রত বড়ুয়া|তানজিলা রহমান|ইউসুফ আলী|মমতাজ মহল|কামাল পাশা|রুবিনা আফরোজ|হারুন অর রশিদ|সাদিয়া ইসলাম
ফজলুল হক|নাদিরা বেগম|মতিউর রহমান|জেসমিন আরা|ওসমান গনি|রিনা রোজারিও|আতাউর রহমান|সালেহা বেগম
`
  .trim()
  .split(/[|\n]/);
const AREAS = ["শান্তিনগর", "মালিবাগ", "সিদ্ধেশ্বরী", "রাজারবাগ", "চামেলীবাগ", "মগবাজার"];
export interface SeedCustomer {
  name: string;
  phone: string;
  address: string;
  /** Their own fixed discount (basis points). */
  discountBp?: number;
  /** Buys on credit (বাকি) now and then. */
  credit?: true;
  /** What they owed when the shop started using the app, in taka. */
  previousDue?: number;
}
export const CUSTOMERS: SeedCustomer[] = CUSTOMER_NAMES.map((name, i) => ({
  name,
  phone: phone(i + 1),
  address: AREAS[(i * 5) % AREAS.length],
  ...(i === 4 || i === 22 ? { discountBp: 500 } : {}),
  ...(i === 12 ? { discountBp: 400 } : {}),
  ...(i % 4 === 1 ? { credit: true as const } : {}),
  ...(i % 12 === 1 ? { previousDue: 350 + ((i * 370) % 1900) } : {}),
}));

/** Doctors on the prescriptions: made up, with registration numbers that are plainly not real. */
export const DOCTORS = [
  {
    name: "ডা. শামসুন নাহার",
    regNo: "A-00001",
    qualification: "MBBS, FCPS (Medicine)",
  },
  {
    name: "ডা. রেজাউল করিম চৌধুরী",
    regNo: "A-00002",
    qualification: "MBBS, MD (Cardiology)",
  },
  { name: "ডা. অনিন্দিতা রায়", regNo: "A-00003", qualification: "MBBS, DCH" },
  { name: "ডা. মাসুদ পারভেজ", regNo: "A-00004", qualification: "MBBS" },
  { name: "ডা. ফারজানা হক", regNo: "A-00005", qualification: "MBBS, FCPS (Gynae)" },
  {
    name: "ডা. তৌহিদুল আনোয়ার",
    regNo: "A-00006",
    qualification: "MBBS, FCPS (ENT)",
  },
];

// ---------------------------------------------------------------------------------------------
// Expenses

/** By day of the month (taka). */
export const MONTHLY_EXPENSES: Array<{
  day: number;
  category: ExpenseCategory;
  amount: number;
  description: string;
}> = [
  { day: 3, category: "rent", amount: 25_000, description: "দোকান ভাড়া" },
  {
    day: 5,
    category: "salary",
    amount: 18_000,
    description: "নাসরিন সুলতানা — ম্যানেজারের বেতন",
  },
  {
    day: 5,
    category: "salary",
    amount: 13_000,
    description: "রাকিব হাসান — বেতন",
  },
  {
    day: 5,
    category: "salary",
    amount: 12_500,
    description: "শারমিন আক্তার — বেতন",
  },
  { day: 8, category: "internet", amount: 1000, description: "ইন্টারনেট বিল" },
  {
    day: 14,
    category: "electricity",
    amount: 6850,
    description: "বিদ্যুৎ বিল (এসি ও ফ্রিজ)",
  },
  {
    day: 19,
    category: "maintenance",
    amount: 1500,
    description: "ফ্রিজ সার্ভিসিং",
  },
  {
    day: 23,
    category: "other",
    amount: 750,
    description: "ক্যাশ মেমো রোল ও পলিব্যাগ",
  },
];

// ---------------------------------------------------------------------------------------------
// The showcase: slow sellers whose old stock is near or past its expiry

export interface ExpiryStory {
  brand: string;
  /** Narrows a brand that comes in several strengths. */
  generic?: string;
  /**
   * Days from today to the batch's expiry, about (negative: already past it): the seed takes a month
   * end near it, because that is what a pack says.
   */
  days: number;
  /** Strips (or pieces) left over when the seed ends (or when it expires), about. */
  left: number;
  /** Expired and set aside; or taken back by the company (`returnA` / `returnB`); or on clearance. */
  fate?: "setAside" | "returnA" | "returnB" | "clearance" | "writeOff";
}
export const EXPIRY_STORIES: ExpiryStory[] = [
  { brand: "Inflam", days: 9, left: 6 },
  { brand: "Kilbac", days: 17, left: 2 },
  { brand: "Setra", days: 24, left: 4 },
  { brand: "Zymet", days: 28, left: 5 },
  { brand: "Telfast", days: 36, left: 4, fate: "clearance" },
  { brand: "Nebita", days: 44, left: 5 },
  { brand: "Otosol", days: 51, left: 4 },
  { brand: "Betaloc", days: 58, left: 6 },
  { brand: "Bactrocin", days: 63, left: 5 },
  { brand: "Letrol", days: 69, left: 3 },
  { brand: "Camoval", days: 74, left: 5 },
  { brand: "Amilin", days: 81, left: 14 },
  { brand: "Renova", days: 87, left: 12 },
  { brand: "Aristoplex", days: 88, left: 6 },
  { brand: "Neurobest", days: -4, left: 9, fate: "setAside" },
  { brand: "Tobrason", days: -11, left: 6, fate: "setAside" },
  { brand: "Fluclox", days: -19, left: 6, fate: "setAside" },
  { brand: "Mucospel", days: -28, left: 4, fate: "writeOff" },
  { brand: "Laxyl", days: -24, left: 7, fate: "returnA" },
  { brand: "Edeloss Plus", days: -26, left: 6, fate: "returnA" },
  { brand: "Famotack", days: -23, left: 9, fate: "returnA" },
  { brand: "Marlox Plus", days: -7, left: 6, fate: "returnB" },
  { brand: "Budicort", days: 13, left: 3, fate: "returnB" },
];

/** Nothing new comes in of these towards the end, so they are low (or out) today. */
export const RUNNING_LOW = [
  "Monas",
  "Emistat",
  "Doxicap",
  "Nintoin SR",
  "Tyrox",
  "Gaviflux",
  "Pevisone",
  "Mixtard 30",
  "D-Rise",
  "Algin",
  "Tearon",
];

export const SHORT_LIST: Array<{
  daysAgo: number;
  /** A brand of the shop, or a brand of the catalog the shop does not keep, or free text. */
  brand?: string;
  catalogBrand?: string;
  text?: string;
  qtyText: string;
  customer?: number;
  advance?: number;
  note?: string;
  status?: "ordered" | "done";
}> = [
  { daysAgo: 6, brand: "D-Rise", qtyText: "১ বক্স", status: "done" },
  {
    daysAgo: 3,
    catalogBrand: "Rivaban",
    qtyText: "৩ পাতা",
    customer: 6,
    note: "হার্টের রোগী, প্রতি মাসে লাগে",
    status: "ordered",
  },
  {
    daysAgo: 1,
    catalogBrand: "Uromax",
    qtyText: "২ বক্স",
    customer: 16,
    advance: 500,
    note: "আগামীকাল বিকেলে নিতে আসবেন",
  },
  { daysAgo: 1, brand: "Tyrox", qtyText: "১ বক্স" },
  { daysAgo: 1, catalogBrand: "Feburen", qtyText: "১ পাতা", customer: 33 },
  { daysAgo: 0, brand: "Mixtard 30", qtyText: "৪ ভায়াল", customer: 8 },
  {
    daysAgo: 0,
    text: "হুইলচেয়ার (ফোল্ডিং)",
    qtyText: "১টি",
    customer: 40,
    note: "দাম জেনে ফোন করতে হবে",
  },
];
