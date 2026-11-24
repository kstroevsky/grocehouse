import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const skippedDirectories = new Set(["node_modules", ".git", ".build", "build", "dist", "coverage", "android", "ios", ".expo"]);

function slash(path) {
  return path.split(sep).join("/");
}

function repoPath(root, file) {
  return slash(relative(root, file));
}

function isTestOnlyPath(path) {
  return (
    path.includes("/__tests__/") ||
    /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/.test(path) ||
    path.startsWith("packages/testing/") ||
    /^apps\/[^/]+\/src\/testing\//.test(path)
  );
}

async function existsFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function collectSourceFiles(directory) {
  const files = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return files;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) files.push(...await collectSourceFiles(join(directory, entry.name)));
      continue;
    }
    if (entry.isFile() && sourceExtensions.has(extname(entry.name))) files.push(join(directory, entry.name));
  }
  return files;
}

function importedSpecifiers(file, source) {
  const kind = file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  const specifiers = [];

  function addLiteral(node) {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addLiteral(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addLiteral(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      addLiteral(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

async function readWorkspacePackages(root) {
  const packages = new Map();
  for (const group of ["apps", "packages"]) {
    let entries = [];
    try {
      entries = await readdir(join(root, group), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const packageRoot = join(root, group, entry.name);
      let manifest;
      try {
        manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
      } catch {
        continue;
      }
      if (typeof manifest.name !== "string") continue;
      const exportsEntry = typeof manifest.exports === "string"
        ? manifest.exports
        : typeof manifest.exports?.["."] === "string"
          ? manifest.exports["."]
          : undefined;
      packages.set(manifest.name, {
        root: packageRoot,
        entry: resolve(packageRoot, exportsEntry ?? manifest.main ?? "src/index.ts"),
      });
    }
  }
  return packages;
}

async function resolveSourcePath(candidate) {
  if (await existsFile(candidate)) return resolve(candidate);
  const extension = extname(candidate);
  const alternatives = [];
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(extension)) {
    const stem = candidate.slice(0, -extension.length);
    alternatives.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (!extension) {
    alternatives.push(...[...sourceExtensions].map((suffix) => `${candidate}${suffix}`));
    alternatives.push(...[...sourceExtensions].map((suffix) => join(candidate, `index${suffix}`)));
  }
  for (const path of alternatives) {
    if (await existsFile(path)) return resolve(path);
  }
  return undefined;
}

async function resolveImport(importer, specifier, workspaces) {
  if (specifier.startsWith(".")) return resolveSourcePath(resolve(dirname(importer), specifier));
  if (specifier.startsWith("/")) return resolveSourcePath(specifier);

  for (const [name, workspace] of workspaces) {
    if (specifier === name) return resolveSourcePath(workspace.entry);
    if (specifier.startsWith(`${name}/`)) {
      return resolveSourcePath(resolve(workspace.root, specifier.slice(name.length + 1)));
    }
  }
  return undefined;
}

async function buildGraph(root) {
  const workspaces = await readWorkspacePackages(root);
  const workspaceRoots = [...workspaces.values()].map(({ root: workspaceRoot }) => workspaceRoot);
  const files = [...new Set((await Promise.all(workspaceRoots.map(collectSourceFiles))).flat().map((file) => resolve(file)))].sort();
  const fileSet = new Set(files);
  const graph = new Map();

  for (const file of files) {
    const dependencies = [];
    const source = await readFile(file, "utf8");
    for (const specifier of importedSpecifiers(file, source)) {
      const dependency = await resolveImport(file, specifier, workspaces);
      if (dependency && fileSet.has(dependency)) dependencies.push(dependency);
    }
    graph.set(file, [...new Set(dependencies)].sort());
  }
  return { files, graph };
}

function firstReachablePath(graph, start, target) {
  const queue = [[start]];
  const visited = new Set([start]);
  while (queue.length > 0) {
    const path = queue.shift();
    const current = path[path.length - 1];
    if (current !== start && target(current)) return path;
    for (const dependency of graph.get(current) ?? []) {
      if (visited.has(dependency)) continue;
      visited.add(dependency);
      queue.push([...path, dependency]);
    }
  }
  return undefined;
}

function addReachabilityViolations({ root, files, graph }, violations, rule, starts, target) {
  for (const start of files.filter(starts)) {
    const path = firstReachablePath(graph, start, target);
    if (!path) continue;
    violations.push({
      rule,
      path: path.map((file) => repoPath(root, file)),
    });
  }
}

export async function checkRepositoryBoundaries(root = process.cwd()) {
  const absoluteRoot = resolve(root);
  const graphState = { root: absoluteRoot, ...await buildGraph(absoluteRoot) };
  const rel = (file) => repoPath(absoluteRoot, file);
  const testOnly = (file) => isTestOnlyPath(rel(file));
  const entry = (path) => graphState.files.find((file) => rel(file) === path);
  const apiEntry = entry("apps/api/src/server.ts");
  const mobileEntry = entry("apps/mobile/index.ts");
  const domainEntry = entry("packages/domain/src/index.ts");
  const contractsEntry = entry("packages/contracts/src/index.ts");
  const startsAt = (...entries) => {
    const starts = new Set(entries.filter(Boolean));
    return (file) => starts.has(file);
  };
  const violations = [];

  addReachabilityViolations(
    graphState,
    violations,
    "mobile code must not depend on API source",
    startsAt(mobileEntry),
    (file) => rel(file).startsWith("apps/api/"),
  );
  addReachabilityViolations(
    graphState,
    violations,
    "API code must not depend on mobile source",
    startsAt(apiEntry),
    (file) => rel(file).startsWith("apps/mobile/"),
  );
  addReachabilityViolations(
    graphState,
    violations,
    "production app code must not depend on test-only code",
    startsAt(apiEntry, mobileEntry),
    testOnly,
  );
  addReachabilityViolations(
    graphState,
    violations,
    "shared domain and contracts code must not depend on apps or testing helpers",
    startsAt(domainEntry, contractsEntry),
    (file) => rel(file).startsWith("apps/") || rel(file).startsWith("packages/testing/"),
  );

  return violations;
}

async function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const violations = await checkRepositoryBoundaries(root);
  if (violations.length === 0) {
    console.log("Repository dependency boundaries passed.");
    return;
  }
  console.error(`Repository dependency boundaries failed with ${violations.length} violation(s):`);
  for (const violation of violations) {
    console.error(`- ${violation.rule}: ${violation.path.join(" -> ")}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
