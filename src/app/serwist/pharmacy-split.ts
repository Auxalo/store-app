import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { runInNewContext } from "node:vm";
import { assertPrecacheSplit, splitPrecache } from "@/lib/pharmacy-precache";

/**
 * Which built files only the pharmacy uses (plan §3.6, Phase 5), worked out during `next build` by
 * the service worker's route (route.ts), from what Turbopack has written by then. A grocery device
 * saves everything else; a pharmacy device also saves these, when its page asks (src/app/sw.ts).
 *
 * What is read (Next 16, Turbopack):
 *  - `.next/server/app/**\/page_client-reference-manifest.js` and `page/*.json`: the files each page
 *    loads, and its `react-loadable-manifest.json` (its `next/dynamic` modules);
 *  - the built scripts themselves. The loadable manifest names a module by number only, and leaves
 *    out plain `import()`, so it cannot say which modules are the pharmacy's. Every lazy module has
 *    a small loader in the script that asks for it, `Promise.all([files]).then(() => load(id))`:
 *    these give the whole graph of who loads what;
 *  - the sources: which modules `import()` asks for, and the names they export. A built module keeps
 *    its export names, which tells whose it is.
 *
 * When in doubt, a file stays with everyone: a script asked for in any other way, a lazy module that
 * is not surely the pharmacy's, a file nobody claims. The build then fails (assertPrecacheSplit) if
 * a file ended up in both lists, or if a file the page manifests give to a non-pharmacy page or
 * module is missing from everyone's list.
 */

/** A module some source file loads with `import()`. */
export interface LazyTarget {
  /** From `src/`, with forward slashes. */
  file: string;
  exports: Set<string>;
}

export interface BuiltPage {
  /** Its folder under the app folder: "(app)/pharmacy/expiry". */
  dir: string;
  files: string[];
  /** Module id → the files it needs, of its `next/dynamic` modules. */
  loadables: Record<string, string[]>;
}

export interface Build {
  /** Every script and style, "static/chunks/x.js" → its text ("" for styles). */
  chunks: Map<string, string>;
  pages: BuiltPage[];
}

export interface PharmacySplit {
  core: string[];
  pharmacy: string[];
  /** Pharmacy modules that were not found in the build (their files stay with everyone). */
  unknown: string[];
}

const PHARMACY_PAGE = /^\(app\)\/pharmacy(\/|$)/;
const PHARMACY_MODULE = /^features\/pharmacy\/(ui|catalog)\//;
/**
 * Pharmacy modules that core code runs whatever the shop type, so every device needs them offline:
 *  - "Clear all data" also deletes the medicine catalog (src/db/local/wipe.ts);
 *  - a shop that was a pharmacy and went back to a general store keeps its products with batches:
 *    selling one shows its batch, reads the recalls and the catalog's facts;
 *  - a cart saved with an exchange underway still shows it.
 * A core file that loads any other pharmacy module must ask for a pharmacy first: the list of those
 * is in __tests__/pharmacy-split.test.ts, which fails when one is added.
 */
const USED_BY_EVERYONE = new Set([
  "features/pharmacy/catalog/db.ts",
  "features/pharmacy/catalog/facts.ts",
  "features/pharmacy/catalog/progress.ts",
  "features/pharmacy/ui/counter-recalls.ts",
  "features/pharmacy/ui/counter/batch-ui.tsx",
  "features/pharmacy/ui/counter/exchange-strip.tsx",
]);

export const isPharmacyPage = (dir: string) => PHARMACY_PAGE.test(dir);
export const isPharmacyModule = (file: string) =>
  PHARMACY_MODULE.test(file) && !USED_BY_EVERYONE.has(file);

const FILE = /static\/chunks\/[\w.~-]+\.(?:js|css)/g;
const filesIn = (text: string): string[] => [
  ...new Set(text.match(FILE) ?? []),
];

/**
 * The loader of a lazy module: `e=>{e.v(t=>Promise.all([…].map(t=>e.l(t))).then(()=>t(123)))}`, or
 * `Promise.resolve().then(…)` for one whose files are there already.
 */
const LOADER =
  /Promise\.(?:all\(\[([^\]]*)\]\.map\([^()]*=>\w+\.l\(\w+\)\)\)|resolve\(\))\.then\(\(\)=>\w+\(([\w"]+)\)\)/g;

interface Asks {
  /** Files asked for in any other way than by a lazy module's loader. */
  direct: string[];
  lazy: Array<{ id: string; files: string[] }>;
}

/** What a script asks for. */
export function asksOf(text: string): Asks {
  const lazy: Asks["lazy"] = [];
  const rest = text.replace(
    LOADER,
    (_all, files: string | undefined, id: string) => {
      lazy.push({ id: id.replaceAll('"', ""), files: filesIn(files ?? "") });
      return "";
    },
  );
  return { direct: filesIn(rest), lazy };
}

type Factory = { ids: string[]; text: string };

/**
 * The modules of a script: `TURBOPACK.push([script, id, function, id, id, function, …])`, one
 * function for each module (or a few joined in one, with all their ids). The script is run in an
 * empty context to get that list; the modules themselves do not run.
 */
function modulesOf(text: string): Factory[] {
  if (!text.startsWith("(globalThis.TURBOPACK")) return [];
  const pushed: unknown[][] = [];
  try {
    runInNewContext(text, {
      TURBOPACK: { push: (list: unknown[]) => pushed.push(list) },
    });
  } catch {
    // Not only a list of modules: they are then nobody's in particular, so everyone's.
    return [];
  }
  const modules: Factory[] = [];
  for (const [, ...list] of pushed) {
    let ids: string[] = [];
    for (const part of list)
      if (typeof part === "function") {
        modules.push({ ids, text: part.toString() });
        ids = [];
      } else ids.push(String(part));
  }
  return modules;
}

/** The export names of each built module, by id. */
export function exportNames(scripts: Iterable<string>) {
  const byId = new Map<string, Factory>();
  for (const text of scripts)
    for (const module of modulesOf(text))
      for (const id of module.ids) if (!byId.has(id)) byId.set(id, module);

  const names = (id: string, depth = 0): string[] => {
    const module = byId.get(id);
    if (!module || depth > 3) return [];
    // `next/dynamic` asks for a wrapper that only passes the real module on.
    const passes = /^[^{]*\{(\w+)\.n\(\1\.i\((\d+)\)\)\}/.exec(module.text);
    if (passes) return names(passes[2], depth + 1);
    // `e.s(["Name",0,value,"Other",()=>value], id)`; several modules joined in one each say their id.
    let text = module.text;
    const end = text.indexOf(`],${id})`);
    if (end >= 0) text = text.slice(0, end);
    else if (module.ids.length > 1) return [];
    const start = end >= 0 ? text.lastIndexOf(".s([") : text.indexOf(".s([");
    if (start < 0) return [];
    return [
      ...text.slice(start).matchAll(/"([A-Za-z_$][\w$]*)",(?:0,|\(\)=>)/g),
    ].map((m) => m[1]);
  };
  return names;
}

export function pharmacySplit(
  build: Build,
  targets: readonly LazyTarget[],
): PharmacySplit {
  const asks = new Map(
    [...build.chunks].map(([file, text]) => [file, asksOf(text)]),
  );
  const names = exportNames(build.chunks.values());

  // Whose is each lazy module? The pharmacy's when its names are those of a pharmacy source, and of
  // no other module that is loaded this way.
  const found = new Set<string>();
  const known = new Map<string, boolean>();
  const isPharmacy = (id: string): boolean => {
    let answer = known.get(id);
    if (answer === undefined) {
      const exported = names(id);
      const matches = targets.filter((t) =>
        exported.some((name) => t.exports.has(name)),
      );
      for (const t of matches) found.add(t.file);
      answer =
        matches.length > 0 && matches.every((t) => isPharmacyModule(t.file));
      known.set(id, answer);
    }
    return answer;
  };

  /** Every file reached from `start`; lazy modules only where `follow` says so. */
  const reach = (start: Iterable<string>, follow: (id: string) => boolean) => {
    const seen = new Set<string>();
    const queue = [...start];
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      const next = asks.get(file);
      if (!next) continue;
      queue.push(...next.direct);
      for (const l of next.lazy) if (follow(l.id)) queue.push(...l.files);
    }
    return seen;
  };

  const lazyFiles = new Set<string>();
  for (const { lazy } of asks.values())
    for (const l of lazy)
      if (isPharmacy(l.id)) for (const f of l.files) lazyFiles.add(f);
  const pharmacyPages = build.pages.filter((p) => isPharmacyPage(p.dir));
  const corePages = build.pages.filter((p) => !isPharmacyPage(p.dir));

  const usedByCore = reach(
    corePages.flatMap((p) => p.files),
    (id) => !isPharmacy(id),
  );
  const usedByPharmacy = reach(
    [...pharmacyPages.flatMap((p) => p.files), ...lazyFiles],
    () => true,
  );

  const all = [...build.chunks.keys()];
  const split = splitPrecache({ all, usedByPharmacy, usedByCore });
  // Checked against the pages' own lists of lazy modules, which the graph above did not look at: had
  // a loader in a script gone unseen, the module's files would be missing here.
  assertPrecacheSplit({
    all,
    usedByCore: corePages.flatMap((p) => [
      ...p.files,
      ...Object.entries(p.loadables)
        .filter(([id]) => !isPharmacy(id))
        .flatMap(([, files]) => files),
    ]),
    ...split,
  });
  return {
    ...split,
    unknown: targets
      .filter((t) => isPharmacyModule(t.file) && !found.has(t.file))
      .map((t) => t.file),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading the build and the sources.

const slashes = (path: string) => path.split(sep).join("/");

const walk = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry: Dirent) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/** The build in `nextDir` (".next"). */
export function readBuild(nextDir: string): Build {
  const chunks = new Map<string, string>();
  for (const path of walk(join(nextDir, "static", "chunks"))) {
    const file = slashes(relative(nextDir, path));
    if (file.endsWith(".js")) chunks.set(file, readFileSync(path, "utf8"));
    else if (file.endsWith(".css")) chunks.set(file, "");
  }
  const app = join(nextDir, "server", "app");
  const pages = walk(app)
    .filter((path) => path.endsWith("page_client-reference-manifest.js"))
    .map((path): BuiltPage => {
      const own = join(dirname(path), "page");
      const read = (name: string) => readFileSync(join(own, name), "utf8");
      const loadable = JSON.parse(
        read("react-loadable-manifest.json"),
      ) as Record<string, { files: string[] }>;
      return {
        dir: slashes(relative(app, dirname(path))),
        files: filesIn(
          readFileSync(path, "utf8") + read("build-manifest.json"),
        ),
        loadables: Object.fromEntries(
          Object.entries(loadable).map(([id, l]) => [id, l.files]),
        ),
      };
    });
  return { chunks, pages };
}

/** The names a source file exports (types may be among them: they match nothing). */
export function sourceExports(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(
    /^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gm,
  ))
    names.add(m[1]);
  for (const m of text.matchAll(/^export\s*\{([^}]*)\}/gm))
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+/).at(-1);
      if (name && !part.trim().startsWith("type ")) names.add(name);
    }
  if (/^export\s+default\b/m.test(text)) names.add("default");
  return names;
}

/** Every module of `srcDir` that some source loads with `import()`. */
export function readLazyTargets(srcDir: string): LazyTarget[] {
  const sources = new Map(
    walk(srcDir)
      .filter((p) => /\.tsx?$/.test(p) && !/\.test\.|__tests__/.test(p))
      .map((p) => [slashes(relative(srcDir, p)), readFileSync(p, "utf8")]),
  );
  const targets = new Map<string, LazyTarget>();
  for (const [file, text] of sources)
    for (const m of text.matchAll(
      /(?<!typeof\s+)\bimport\(\s*["']([^"']+)["'],?\s*\)/g,
    )) {
      const base = m[1].startsWith("@/")
        ? m[1].slice(2)
        : m[1].startsWith(".")
          ? slashes(join(dirname(file), m[1]))
          : null;
      if (!base) continue;
      const found = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      ].find((name) => sources.has(name));
      if (found && !targets.has(found))
        targets.set(found, {
          file: found,
          exports: sourceExports(sources.get(found) as string),
        });
    }
  return [...targets.values()];
}
