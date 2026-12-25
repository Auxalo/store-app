// Fails when en.json and bn.json drift apart (missing keys, or different {placeholders}).
import { readFileSync } from "node:fs";

const read = (file) =>
  JSON.parse(
    readFileSync(
      new URL(`../src/i18n/messages/${file}.json`, import.meta.url),
      "utf8",
    ),
  );
// The pharmacy's texts are a file of their own (src/i18n/messages.ts): no part may be in both.
const load = (name) => {
  const [core, pharmacy] = [read(name), read(`${name}.pharmacy`)];
  for (const part of Object.keys(pharmacy))
    if (part in core)
      problems.push(`"${part}" is in ${name}.json and ${name}.pharmacy.json`);
  return { ...core, ...pharmacy };
};
const flatten = (obj, prefix = "") =>
  Object.entries(obj).flatMap(([k, v]) =>
    typeof v === "object" && v !== null
      ? flatten(v, `${prefix}${k}.`)
      : [[`${prefix}${k}`, String(v)]],
  );
// Unique names: English plurals may use {n} in several branches while Bangla has one.
const placeholders = (s) =>
  [...new Set([...s.matchAll(/\{(\w+)/g)].map((m) => m[1]))].sort().join(",");

const problems = [];
const en = new Map(flatten(load("en")));
const bn = new Map(flatten(load("bn")));

for (const key of en.keys())
  if (!bn.has(key)) problems.push(`bn.json is missing "${key}"`);
for (const key of bn.keys())
  if (!en.has(key)) problems.push(`en.json is missing "${key}"`);
for (const [key, value] of en) {
  if (bn.has(key) && placeholders(value) !== placeholders(bn.get(key))) {
    problems.push(`placeholder mismatch in "${key}"`);
  }
}
for (const [key, value] of bn)
  if (value.trim() === "") problems.push(`bn.json "${key}" is empty`);

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`i18n OK — ${en.size} keys in both languages.`);
