import path from "node:path";

/**
 * Source languages other than JS/TS and SQL. They are indexed without a parser: the file's own
 * description plus the names it declares, found line by line. No import edges are derived, so the
 * impact radar knows such a file only through its flows. Missing a declaration is acceptable; a
 * project whose every file is skipped without a word is not.
 */
const PATTERNS: Record<string, RegExp[]> = {
  python: [/^(?:async\s+)?def\s+([A-Za-z]\w*)/, /^class\s+([A-Za-z]\w*)/, /^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/],
  ruby: [/^\s*(?:class|module)\s+([A-Z][\w:]*)/, /^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/, /^type\s+([A-Z]\w*)/, /^(?:var|const)\s+([A-Z]\w*)/],
  rust: [/^\s*pub(?:\([^)]*\))?\s+(?:async\s+|unsafe\s+|const\s+)*(?:fn|struct|enum|trait|type|mod|static|const)\s+([A-Za-z_]\w*)/],
  // Java, Kotlin, C#, Swift, Scala, Dart: types anywhere, and functions of the languages that have a keyword for them.
  types: [
    /^\s*(?:(?:public|protected|internal|open|abstract|final|sealed|static|partial|data|export)\s+)*(?:class|interface|enum|record|struct|object|trait|protocol|actor|extension|mixin)\s+([A-Z]\w*)/,
    /^\s*(?:(?:public|internal|open|override|suspend|static|inline)\s+)*(?:fun|func|def)\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/,
    /^\s*public\s+(?:(?:static|final|abstract|synchronized|virtual|override|async)\s+)*[\w<>[\],.?]+\s+([A-Za-z_]\w*)\s*\(/
  ],
  php: [/^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Z]\w*)/, /^\s*(?:(?:public|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)/],
  c: [/^(?:typedef\s+)?(?:struct|class|enum|union|namespace)\s+([A-Za-z_]\w*)/, /^[A-Za-z_][\w\s*&:<>,]*?[\s*&]([A-Za-z_]\w*)\s*\([^;]*$/],
  elixir: [/^\s*defmodule\s+([\w.]+)/, /^\s*def\s+([a-z_]\w*[?!]?)/],
  shell: [/^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{?/, /^\s*function\s+([A-Za-z_][\w-]*)/i],
  // Single-file components: the description and the component's own name (its file name) are enough.
  component: [],
  schema: [/^\s*(?:model|enum|message|service|type|interface|input|union|resource|module)\s+"?([A-Za-z_][\w-]*)/]
};

const LANGUAGE_BY_EXT: Record<string, keyof typeof PATTERNS> = {
  ".py": "python", ".rb": "ruby", ".go": "go", ".rs": "rust",
  ".java": "types", ".kt": "types", ".kts": "types", ".cs": "types", ".swift": "types", ".scala": "types", ".dart": "types",
  ".php": "php",
  ".c": "c", ".h": "c", ".cc": "c", ".cpp": "c", ".cxx": "c", ".hpp": "c", ".m": "c",
  ".ex": "elixir", ".exs": "elixir",
  ".sh": "shell", ".bash": "shell", ".ps1": "shell",
  ".vue": "component", ".svelte": "component", ".astro": "component",
  ".prisma": "schema", ".graphql": "schema", ".gql": "schema", ".proto": "schema", ".tf": "schema"
};

export const OTHER_SOURCE_EXTS: readonly string[] = Object.keys(LANGUAGE_BY_EXT);
/** Files whose imports are read here (JS, TS, SQL), and text, settings, schemas and media that import nothing. */
const IMPORTS_KNOWN =
  /^(\.([cm]?[jt]sx?|sql|json[c5l]?|ndjson|geojson|ipynb|mdx?|txt|rst|adoc|ya?ml|toml|ini|cfg|conf|properties|env|lock|sum|mod|csv|tsv|xml|html?|css|s[ac]ss|less|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|pdf|zip|gz|map|snap|log|patch|diff|pem|crt|bak|orig|old|out|err|db|sqlite3?|sqlite-(shm|wal)|db-(shm|wal)|canvas|drawio|docx?|xlsx?|pptx?|bat|cmd|example|sample|template|sh|bash|ps1|prisma|graphql|gql|proto|tf|webmanifest))?$/;
/** Code whose use of other files is not known here. What is not on the list may be a language, and counts as one. */
export const hasUnknownImports = (rel: string): boolean => !IMPORTS_KNOWN.test(path.posix.extname(rel).toLowerCase());
/** Languages whose comments start with `#`. */
export const HASH_COMMENT_EXTS: readonly string[] = [".sh", ".bash", ".py", ".rb", ".yml", ".yaml", ".toml", ".ps1", ".ex", ".exs", ".tf", ".graphql", ".gql"];

const NOT_NAMES = new Set(["if", "for", "while", "switch", "return", "else", "catch", "do", "sizeof", "main"]);

/** Declared names of a non-JS source file, in order of appearance. */
export function extractDeclaredNames(relPath: string, content: string): string[] {
  const language = LANGUAGE_BY_EXT[path.posix.extname(relPath).toLowerCase()];
  if (!language) return [];
  const names = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    if (line.length > 500) continue;
    for (const re of PATTERNS[language]!) {
      const name = re.exec(line)?.[1];
      if (name && !NOT_NAMES.has(name) && !name.startsWith("__")) {
        names.add(name);
        break;
      }
    }
  }
  return [...names];
}

/** Text files a person might expect in the map but that are left out, by extension (for the notice `index` prints). */
const EXPECTED_BUT_SKIPPED = new Set([".md", ".mdx", ".yml", ".yaml", ".toml", ".html", ".css", ".scss", ".lua", ".r", ".jl", ".pl", ".clj", ".erl", ".hs", ".ml", ".fs", ".vb", ".zig", ".nim", ".sol", ".ipynb", ".groovy", ".coffee"]);
export function skippedByExtension(files: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const f of files) {
    const ext = path.posix.extname(f).toLowerCase();
    if (EXPECTED_BUT_SKIPPED.has(ext)) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}
