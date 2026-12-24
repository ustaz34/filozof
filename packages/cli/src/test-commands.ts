import fs from "node:fs";
import path from "node:path";

/** Test command of a directory that is not a JavaScript package, and the files it covers. */
export interface OtherTests {
  id: string;
  command: string;
  sources: string[];
  /** Dependency and build files: a change to one can break everything. */
  manifests: string[];
  /** Its command also runs the parts below that are built with the same tool. */
  runsParts: boolean;
}

/** Stands in for a missing test command. It fails: work that nothing checks must not land as tested. */
export const NO_TEST_COMMAND =
  "node -e \"console.error('trunkmates: no test command for this project. Set lanes[].testCommand in .agent-brain.json'); process.exit(1)\"";

/** One of these in a folder can mean tests; without one there is nothing to look at. */
const MANIFEST = /^(package\.json|pyproject\.toml|setup\.(py|cfg)|requirements\.txt|(uv|poetry|pdm)\.lock|Pipfile(\.lock)?|pytest\.ini|tox\.ini|manage\.py|go\.mod|Cargo\.toml|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.properties|.*\.(slnx?|csproj|fsproj|vbproj)|Gemfile|composer\.json|mix\.exs|Package\.swift|pubspec\.yaml|deno\.jsonc?|Makefile)$/i;
export const hasManifest = (names: string[]): boolean => names.some((n) => MANIFEST.test(n));

/** A Python file in this folder or the two levels below. */
function holdsPython(dir: string, depth = 2): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? depth > 0 && holdsPython(path.join(dir, e.name), depth - 1) : e.name.endsWith(".py")));
  } catch {
    return false;
  }
}

/** Every one that is there: a root can hold two languages, and testing one says nothing about the other. */
export function detectOtherTests(dir: string): OtherTests[] {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  if (!hasManifest(names)) return [];
  const found: OtherTests[] = [];
  const add = (id: string, command: string, sources: string[], manifests: string[], runsParts = false): void => {
    found.push({ id, command, sources, manifests: manifests.filter(has), runsParts });
  };

  const pyFiles = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "uv.lock", "poetry.lock", "pdm.lock", "Pipfile.lock", "Pipfile", "pytest.ini", "tox.ini"];
  if (pyFiles.some(has) || has("manage.py")) {
    const runner = has("uv.lock") ? "uv run " : has("poetry.lock") ? "poetry run " : has("pdm.lock") ? "pdm run " : has("Pipfile.lock") ? "pipenv run " : "";
    const pytest =
      has("pytest.ini") || has("conftest.py") || pyFiles.some((f) => /\bpytest\b/.test(read(f))) || (!has("manage.py") && ["tests", "test"].some((d) => holdsPython(path.join(dir, d)))) || names.some((n) => /^test_.*\.py$/.test(n));
    const command = pytest ? `${runner}pytest` : has("manage.py") ? `${runner}python manage.py test` : null;
    if (command) add("python", command, ["**/*.py"], pyFiles);
  }
  if (has("go.mod")) add("go", "go vet ./... && go test ./...", ["**/*.go"], ["go.mod", "go.sum"]);
  if (has("Cargo.toml")) {
    const workspace = /^\s*\[workspace\]/m.test(read("Cargo.toml"));
    add("rust", workspace ? "cargo test --workspace" : "cargo test", ["**/*.rs"], ["Cargo.toml", "Cargo.lock"], workspace);
  }
  // Written the same on every system; runShellCommand gives it the name it has here.
  const wrapper = (unix: string, tool: string) => (has(unix) ? `./${unix}` : tool);
  const jvm = ["**/*.java", "**/*.kt", "**/*.scala", "**/*.groovy", "**/src/**/resources/**"];
  const gradle = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties"];
  if (has("pom.xml")) add("java", `${wrapper("mvnw", "mvn")} -B test`, jvm, ["pom.xml"], /<modules>/.test(read("pom.xml")));
  else if (gradle.some(has)) add("java", `${wrapper("gradlew", "gradle")} test`, jvm, gradle, has("settings.gradle") || has("settings.gradle.kts"));
  const dotnet = names.filter((n) => /\.(slnx?|csproj|fsproj|vbproj)$/i.test(n));
  if (dotnet.length > 0) add("dotnet", "dotnet test", ["**/*.cs", "**/*.fs", "**/*.vb", "**/*.razor", "**/*.cshtml", "**/*.csproj", "**/*.fsproj", "**/*.vbproj"], dotnet, dotnet.some((n) => /\.slnx?$/i.test(n)));
  if (has("Gemfile")) {
    const command = has("spec") ? "bundle exec rspec" : has("test") ? (has("bin/rails") ? "bundle exec rails test" : "bundle exec rake test") : null;
    if (command) add("ruby", command, ["**/*.rb", "**/*.erb"], ["Gemfile", "Gemfile.lock"]);
  }
  if (has("composer.json")) {
    const command = /"scripts"\s*:\s*\{[^}]*"test"\s*:/s.test(read("composer.json")) ? "composer test" : has("phpunit.xml") || has("phpunit.xml.dist") ? "php vendor/bin/phpunit" : null;
    if (command) add("php", command, ["**/*.php"], ["composer.json", "composer.lock"]);
  }
  if (has("mix.exs")) add("elixir", "mix test", ["**/*.ex", "**/*.exs"], ["mix.exs", "mix.lock"], /apps_path/.test(read("mix.exs")));
  if (has("Package.swift")) add("swift", "swift test", ["**/*.swift"], ["Package.swift", "Package.resolved"]);
  if (has("pubspec.yaml")) {
    add("dart", /^\s*flutter\s*:/m.test(read("pubspec.yaml")) ? "flutter test" : "dart test", ["**/*.dart"], ["pubspec.yaml", "pubspec.lock"]);
  }
  if (!has("package.json") && (has("deno.json") || has("deno.jsonc"))) add("deno", "deno test", ["**/*.ts", "**/*.tsx", "**/*.js"], ["deno.json", "deno.jsonc", "deno.lock"]);
  // A Makefile beside one of these only calls it.
  if (found.length === 0 && /^test\s*:/m.test(read("Makefile"))) add("make", "make test", ["src/**", "lib/**", "include/**"], ["Makefile"]);
  return found;
}
