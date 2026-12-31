#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Load TypeScript compiler API from server or web node_modules for AST-accurate TS checks.
const requireFromRoot = createRequire(path.join(ROOT_DIR, 'package.json'));
let ts;
for (const candidate of [
  path.join(ROOT_DIR, 'server/node_modules/typescript'),
  path.join(ROOT_DIR, 'web/node_modules/typescript'),
  'typescript',
]) {
  try {
    ts = requireFromRoot(candidate);
    break;
  } catch {
    // Try next location
  }
}

if (!ts) {
  console.error('ERROR: Could not load TypeScript compiler API from server/ or web/ node_modules.');
  process.exit(1);
}

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.angular',
  '.git',
  'data',
  'coverage',
  'tmp',
]);

function walkFiles(relDir, predicate, out = []) {
  const absDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const relPath = path.posix.join(relDir.replaceAll('\\', '/'), entry.name);
    const absPath = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(relPath, predicate, out);
    } else if (predicate(relPath)) {
      out.push(relPath);
    }
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseTsSource(relPath, text) {
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

// ---------------------------------------------------------------------------
// SC-01: Never run recursive chown -R on media mounts
// ---------------------------------------------------------------------------
const SC01_ALLOWED_CHOWN_TARGETS = new Set([
  '"$CONFIG_DIR"',
  '$CONFIG_DIR',
  '"${CONFIG_DIR}"',
  '${CONFIG_DIR}',
  '"$incomplete_dir"',
  '$incomplete_dir',
  '"${incomplete_dir}"',
  '${incomplete_dir}',
]);

function checkSc01Text(relPath, text) {
  const hits = [];
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    // Strip shell comment starting with # outside quotes (conservative: leading # or space-#)
    const stripped = rawLine.replace(/(^|\s)#.*$/, '').trim();
    if (!stripped) continue;

    // Match chown with recursive flag (-R, -Rh, -rR, --recursive)
    const match = stripped.match(/\bchown\b([^;&|]*)/);
    if (!match) continue;
    const argsPart = match[1].trim();
    if (!/(?:^|\s)(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)(?:\s|$)/.test(` ${argsPart} `)) {
      continue;
    }

    // Tokenize arguments after chown, skipping flags and owner:group spec, inspect target paths
    const tokens = argsPart
      .replace(/2>\/dev\/null/g, '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const positional = [];
    for (const tok of tokens) {
      if (tok.startsWith('-')) continue;
      if (tok === '||' || tok === 'true') break;
      positional.push(tok);
    }
    // positional[0] is owner:group; positional[1..] are target paths
    const targets = positional.slice(1);
    const disallowed = targets.filter((t) => !SC01_ALLOWED_CHOWN_TARGETS.has(t));
    if (targets.length === 0 || disallowed.length > 0) {
      hits.push({
        file: relPath,
        line: idx + 1,
        message: `Recursive chown targets disallowed path (${disallowed.join(', ') || 'unknown'}). Only $CONFIG_DIR and $incomplete_dir may be recursively chowned.`,
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// SC-02: Confine direct file moves/copies to audited staging modules
// ---------------------------------------------------------------------------
const SC02_ALLOWED_FILES = new Set([
  'server/src/services/filesystem.ts',
  'server/src/services/subtitles/staging.ts',
  'server/src/services/subtitles/external.ts',
]);
const SC02_FORBIDDEN_CALLS = new Set(['renameSync', 'rename', 'copyFileSync', 'copyFile']);

function checkSc02Text(relPath, text) {
  if (SC02_ALLOWED_FILES.has(relPath)) return [];
  const sf = parseTsSource(relPath, text);
  const hits = [];

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = getCalleeName(node.expression);
      if (name && SC02_FORBIDDEN_CALLS.has(name)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({
          file: relPath,
          line,
          message: `Direct ${name}() call outside audited staging modules. Route media/subtitle moves through filesystem.ts or subtitles staging helpers.`,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// SC-03: Route all SQLite write transactions through withImmediateTx(...)
// ---------------------------------------------------------------------------
const SC03_ALLOWED_FILES = new Set(['server/src/db.ts']);
const SC03_RAW_BEGIN_RE = /\bBEGIN(?:\s+(?:IMMEDIATE|DEFERRED|EXCLUSIVE|TRANSACTION))?\b/i;

function checkSc03Text(relPath, text) {
  if (SC03_ALLOWED_FILES.has(relPath)) return [];
  const sf = parseTsSource(relPath, text);
  const hits = [];

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const name = getCalleeName(expr);

      // Flag db.transaction(...)
      if (name === 'transaction' && ts.isPropertyAccessExpression(expr)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({
          file: relPath,
          line,
          message: 'Direct db.transaction() call outside server/src/db.ts. Use withImmediateTx(db, ...) instead.',
        });
      }

      // Flag db.run('BEGIN ...') / db.exec('BEGIN ...') / db.query('BEGIN ...')
      if (
        (name === 'run' || name === 'exec' || name === 'query' || name === 'prepare') &&
        node.arguments.length > 0
      ) {
        const firstArg = node.arguments[0];
        let sqlText = null;
        if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
          sqlText = firstArg.text;
        } else if (ts.isTemplateExpression(firstArg)) {
          sqlText = firstArg.head.text;
        }
        if (sqlText && SC03_RAW_BEGIN_RE.test(sqlText.trim())) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({
            file: relPath,
            line,
            message: 'Raw SQL BEGIN transaction outside server/src/db.ts. Use withImmediateTx(db, ...) instead.',
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// SC-04: Keep deployment single-container (no external DB/broker deps or compose sidecars)
// ---------------------------------------------------------------------------
const SC04_FORBIDDEN_PACKAGES = new Set([
  'redis',
  'ioredis',
  'pg',
  'postgres',
  'mysql',
  'mysql2',
  'mariadb',
  'bull',
  'bullmq',
  'amqplib',
  'kafkajs',
  'mongoose',
  'mongodb',
  'prisma',
  '@prisma/client',
  'typeorm',
]);

function checkSc04PackageJson(relPath, text) {
  const hits = [];
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (err) {
    return [{ file: relPath, line: 1, message: `Invalid JSON: ${err.message}` }];
  }
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = pkg[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const depName of Object.keys(deps)) {
      if (SC04_FORBIDDEN_PACKAGES.has(depName)) {
        const idx = text.indexOf(`"${depName}"`);
        hits.push({
          file: relPath,
          line: idx >= 0 ? lineNumberAt(text, idx) : 1,
          message: `Forbidden external database/broker package "${depName}" in ${section}. Keep bro-watch single-container with embedded SQLite.`,
        });
      }
    }
  }
  return hits;
}

function checkSc04Compose(relPath, text) {
  const hits = [];
  const lines = text.split('\n');
  let inServices = false;
  let serviceIndent = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^\s*#/.test(line) || line.trim() === '') continue;

    if (/^services\s*:\s*$/.test(line)) {
      inServices = true;
      serviceIndent = null;
      continue;
    }

    if (inServices) {
      if (/^[^\s]/.test(line)) {
        // Exited top-level services block
        inServices = false;
        continue;
      }
      const m = line.match(/^(\s+)([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/);
      if (!m) continue;
      const indent = m[1].length;
      const serviceName = m[2];
      if (serviceIndent === null) serviceIndent = indent;
      if (indent === serviceIndent && serviceName !== 'bro-watch') {
        hits.push({
          file: relPath,
          line: idx + 1,
          message: `Extra docker-compose service "${serviceName}" violates single-container design (only "bro-watch" is allowed).`,
        });
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// SC-05: Never store auth tokens, passwords, or secrets in browser storage
// ---------------------------------------------------------------------------
const SC05_SENSITIVE_KEY_RE = /(?:auth|token|secret|password|passwd|apikey|api_key|session|cookie|jwt|bearer|credential)/i;

function checkSc05Text(relPath, text) {
  const sf = parseTsSource(relPath, text);
  const hits = [];

  function isBrowserStorage(expr) {
    if (ts.isIdentifier(expr)) {
      return expr.text === 'localStorage' || expr.text === 'sessionStorage';
    }
    if (ts.isPropertyAccessExpression(expr)) {
      return expr.name.text === 'localStorage' || expr.name.text === 'sessionStorage';
    }
    return false;
  }

  function extractKeyString(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    if (ts.isIdentifier(node)) {
      return node.text;
    }
    if (ts.isTemplateExpression(node)) {
      return node.getText(sf);
    }
    return null;
  }

  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      const receiver = node.expression.expression;
      if (methodName === 'setItem' && isBrowserStorage(receiver) && node.arguments.length >= 1) {
        const keyText = extractKeyString(node.arguments[0]);
        const valueText = node.arguments[1] ? node.arguments[1].getText(sf) : '';
        if (
          (keyText && SC05_SENSITIVE_KEY_RE.test(keyText)) ||
          SC05_SENSITIVE_KEY_RE.test(valueText)
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({
            file: relPath,
            line,
            message: `Sensitive key/value written to browser storage (${receiver.getText(sf)}.setItem). Keep Web auth cookie-backed and never persist secrets in localStorage/sessionStorage.`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// SC-06: Require explicit return types on named function declarations
// ---------------------------------------------------------------------------
function checkSc06Text(relPath, text) {
  const sf = parseTsSource(relPath, text);
  const hits = [];

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body && !node.type) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push({
        file: relPath,
        line,
        message: `Named function "${node.name.text}" is missing an explicit return type annotation.`,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// SC-07: Block skipped or focused tests without an explicit tracked reason
// ---------------------------------------------------------------------------
const SC07_TEST_CALL_ROOTS = new Set(['test', 'it', 'describe', 'suite']);
const SC07_FORBIDDEN_TEST_MODIFIERS = new Set(['skip', 'only', 'todo']);
const SC07_FORBIDDEN_TEST_FUNCTIONS = new Set([
  'xit',
  'fit',
  'xdescribe',
  'fdescribe',
  'xtest',
  'ftest',
]);
const SC07_TRACKED_SKIP_RE = /\/\/\s*tracked-skip:\s*\S/;

function checkSc07Text(relPath, text) {
  const sf = parseTsSource(relPath, text);
  const rawLines = text.split('\n');
  const hits = [];

  function hasTrackedSkipComment(lineOneIndexed) {
    const curr = rawLines[lineOneIndexed - 1] ?? '';
    const prev = lineOneIndexed > 1 ? rawLines[lineOneIndexed - 2] : '';
    return SC07_TRACKED_SKIP_RE.test(curr) || SC07_TRACKED_SKIP_RE.test(prev);
  }

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

      if (ts.isIdentifier(expr) && SC07_FORBIDDEN_TEST_FUNCTIONS.has(expr.text)) {
        if (!hasTrackedSkipComment(line)) {
          hits.push({
            file: relPath,
            line,
            message: `Skipped/focused test call "${expr.text}(...)" is forbidden without "// tracked-skip: <reason>".`,
          });
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const mod = expr.name.text;
        const root = ts.isIdentifier(expr.expression)
          ? expr.expression.text
          : ts.isPropertyAccessExpression(expr.expression) &&
              ts.isIdentifier(expr.expression.expression)
            ? expr.expression.expression.text
            : null;
        if (
          root &&
          SC07_TEST_CALL_ROOTS.has(root) &&
          SC07_FORBIDDEN_TEST_MODIFIERS.has(mod) &&
          !hasTrackedSkipComment(line)
        ) {
          hits.push({
            file: relPath,
            line,
            message: `Skipped/focused test modifier "${root}.${mod}(...)" is forbidden without "// tracked-skip: <reason>".`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// SC-08: Block module/method mocking (mock.module, vi.mock, jest.mock, spyOn)
// ---------------------------------------------------------------------------
const SC08_FORBIDDEN_MOCK_RECEIVERS = new Map([
  ['mock', new Set(['module'])],
  ['vi', new Set(['mock', 'doMock', 'spyOn'])],
  ['jest', new Set(['mock', 'doMock', 'spyOn'])],
]);

function checkSc08Text(relPath, text) {
  const sf = parseTsSource(relPath, text);
  const hits = [];

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

      if (ts.isIdentifier(expr) && expr.text === 'spyOn') {
        hits.push({
          file: relPath,
          line,
          message:
            'spyOn(...) is forbidden in tests. Run real app/service logic against temp SQLite and leaf adapters (FetchLike / DownloaderAdapter).',
        });
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        const allowedMethods = SC08_FORBIDDEN_MOCK_RECEIVERS.get(expr.expression.text);
        if (allowedMethods?.has(expr.name.text)) {
          hits.push({
            file: relPath,
            line,
            message: `${expr.expression.text}.${expr.name.text}(...) is forbidden in tests. Run real app/service logic against temp SQLite and leaf adapters.`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// ---------------------------------------------------------------------------
// Rule registry with built-in negative + positive self-tests
// ---------------------------------------------------------------------------
const RULES = [
  {
    id: 'SC-01',
    title: 'Never run recursive chown -R on media mounts',
    scan() {
      const targets = ['docker-entrypoint.sh', 'Dockerfile'].filter((f) =>
        fs.existsSync(path.join(ROOT_DIR, f)),
      );
      return targets.flatMap((rel) =>
        checkSc01Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = checkSc01Text(
        'docker-entrypoint.sh',
        'chown -R "${PUID}:${PGID}" "$root"\n',
      );
      const good = checkSc01Text(
        'docker-entrypoint.sh',
        '# Never run chown -R on /media\nchown -R "${PUID}:${PGID}" "$CONFIG_DIR"\nchown -R "${PUID}:${PGID}" "$incomplete_dir" 2>/dev/null || true\n',
      );
      return { bad, good };
    },
  },
  {
    id: 'SC-02',
    title: 'Confine direct file moves/copies to audited staging modules',
    scan() {
      const files = walkFiles('server/src', (rel) => rel.endsWith('.ts'));
      return files.flatMap((rel) =>
        checkSc02Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = checkSc02Text(
        'server/src/services/downloader.ts',
        'import { renameSync } from "node:fs";\nexport function move(): void { renameSync("/a", "/b"); }\n',
      );
      const goodInAllowlist = checkSc02Text(
        'server/src/services/filesystem.ts',
        'import { renameSync } from "node:fs";\nexport function moveStagedFileSafely(): void { renameSync("/a", "/b"); }\n',
      );
      const goodOutside = checkSc02Text(
        'server/src/services/downloader.ts',
        '// renameSync("/a", "/b") in comment must not trigger\nexport function move(): void { moveStagedFileSafely({ sourcePath: "/a" }); }\n',
      );
      return { bad, good: [...goodInAllowlist, ...goodOutside] };
    },
  },
  {
    id: 'SC-03',
    title: 'Require withImmediateTx(...) for all SQLite write transactions',
    scan() {
      const files = walkFiles('server/src', (rel) => rel.endsWith('.ts'));
      return files.flatMap((rel) =>
        checkSc03Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = [
        ...checkSc03Text(
          'server/src/services/requests.ts',
          'export function save(db: Database): void { db.run("BEGIN DEFERRED"); }\n',
        ),
        ...checkSc03Text(
          'server/src/services/requests.ts',
          'export function save(db: Database): void { db.transaction(() => {})(); }\n',
        ),
      ];
      const goodInDb = checkSc03Text(
        'server/src/db.ts',
        'export function withImmediateTx(db: Database): void { db.run("BEGIN IMMEDIATE"); }\n',
      );
      const goodOutside = checkSc03Text(
        'server/src/services/requests.ts',
        '// BEGIN IMMEDIATE is handled by withImmediateTx\nexport function save(db: Database): void { withImmediateTx(db, () => {}); }\n',
      );
      return { bad: bad.length === 2 ? bad : [], good: [...goodInDb, ...goodOutside] };
    },
  },
  {
    id: 'SC-04',
    title: 'Keep deployment single-container with no external DB or broker sidecars',
    scan() {
      const hits = [];
      for (const rel of ['package.json', 'server/package.json', 'web/package.json']) {
        const abs = path.join(ROOT_DIR, rel);
        if (fs.existsSync(abs)) {
          hits.push(...checkSc04PackageJson(rel, fs.readFileSync(abs, 'utf8')));
        }
      }
      const composePath = path.join(ROOT_DIR, 'docker-compose.yml');
      if (fs.existsSync(composePath)) {
        hits.push(...checkSc04Compose('docker-compose.yml', fs.readFileSync(composePath, 'utf8')));
      }
      return hits;
    },
    selfTest() {
      const badPkg = checkSc04PackageJson(
        'server/package.json',
        JSON.stringify({ dependencies: { hono: '^4.0.0', ioredis: '^5.0.0' } }),
      );
      const badCompose = checkSc04Compose(
        'docker-compose.yml',
        'services:\n  bro-watch:\n    image: bro-watch:latest\n  redis:\n    image: redis:7\n',
      );
      const goodPkg = checkSc04PackageJson(
        'server/package.json',
        JSON.stringify({ dependencies: { hono: '^4.0.0', zod: '^3.25.0' } }),
      );
      const goodCompose = checkSc04Compose(
        'docker-compose.yml',
        'services:\n  bro-watch:\n    image: ghcr.io/lty526/bro-watch:latest\n    ports:\n      - "8080:8080"\n',
      );
      return {
        bad: badPkg.length > 0 && badCompose.length > 0 ? [...badPkg, ...badCompose] : [],
        good: [...goodPkg, ...goodCompose],
      };
    },
  },
  {
    id: 'SC-05',
    title: 'Never store auth tokens, passwords, or secrets in browser storage',
    scan() {
      const files = walkFiles(
        'web/src/app',
        (rel) => rel.endsWith('.ts') && !rel.endsWith('.spec.ts'),
      );
      return files.flatMap((rel) =>
        checkSc05Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = checkSc05Text(
        'web/src/app/core/auth.service.ts',
        'export function persist(token: string): void { globalThis.localStorage.setItem("authToken", token); }\n',
      );
      const good = checkSc05Text(
        'web/src/app/core/theme.service.ts',
        'export function saveTheme(mode: string): void { globalThis.localStorage?.setItem("bro-watch-theme", mode); }\n',
      );
      return { bad, good };
    },
  },
  {
    id: 'SC-06',
    title: 'Require explicit return types on named function declarations',
    scan() {
      const serverFiles = walkFiles('server/src', (rel) => rel.endsWith('.ts'));
      const webFiles = walkFiles(
        'web/src/app',
        (rel) => rel.endsWith('.ts') && !rel.endsWith('.spec.ts'),
      );
      return [...serverFiles, ...webFiles].flatMap((rel) =>
        checkSc06Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = checkSc06Text(
        'server/src/services/example.ts',
        'export function computeTotal(a: number, b: number) { return a + b; }\n',
      );
      const good = checkSc06Text(
        'server/src/services/example.ts',
        'export function computeTotal(a: number, b: number): number { return [a, b].reduce((acc, n) => acc + n, 0); }\n',
      );
      return { bad, good };
    },
  },
  {
    id: 'SC-07',
    title: 'Block skipped or focused tests without an explicit tracked reason',
    scan() {
      const serverTests = walkFiles('server/tests', (rel) => rel.endsWith('.ts'));
      const webSpecs = walkFiles('web/src', (rel) => rel.endsWith('.spec.ts'));
      return [...serverTests, ...webSpecs].flatMap((rel) =>
        checkSc07Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = [
        ...checkSc07Text(
          'server/tests/requests.test.ts',
          'test.skip("flaky", () => {});\ndescribe.only("focused", () => {});\n',
        ),
        ...checkSc07Text('web/src/app/core/auth.service.spec.ts', 'xit("disabled", () => {});\n'),
      ];
      const good = checkSc07Text(
        'server/tests/requests.test.ts',
        '// test.skip("in comment", () => {});\n// tracked-skip: #42 upstream bug\ntest.skip("tracked", () => {});\ntest("active", () => { expect(1).toBe(1); });\n',
      );
      return { bad: bad.length === 3 ? bad : [], good };
    },
  },
  {
    id: 'SC-08',
    title: 'Block module/method mocking (mock.module, vi.mock, jest.mock, spyOn) in tests',
    scan() {
      const serverTests = walkFiles('server/tests', (rel) => rel.endsWith('.ts'));
      const webSpecs = walkFiles('web/src', (rel) => rel.endsWith('.spec.ts'));
      return [...serverTests, ...webSpecs].flatMap((rel) =>
        checkSc08Text(rel, fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')),
      );
    },
    selfTest() {
      const bad = checkSc08Text(
        'server/tests/downloader.test.ts',
        'mock.module("../src/db", () => ({}));\nspyOn(svc, "run");\nvi.mock("./foo");\n',
      );
      const good = checkSc08Text(
        'server/tests/downloader.test.ts',
        '// mock.module("../src/db", () => ({}))\nconst fetchLike = async (): Promise<Response> => new Response("ok");\n',
      );
      return { bad: bad.length === 3 ? bad : [], good };
    },
  },
];

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------
if (process.argv.includes('--self-test')) {
  let failed = false;
  for (const rule of RULES) {
    const { bad, good } = rule.selfTest();
    if (bad.length === 0) {
      console.error(`SELF-TEST FAIL [${rule.id}]: did not catch badSample`);
      failed = true;
    }
    if (good.length > 0) {
      console.error(
        `SELF-TEST FAIL [${rule.id}]: falsely flagged goodSample (${good.map((h) => h.message).join('; ')})`,
      );
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log(`check-invariants self-test passed (${RULES.length} rules).`);
  process.exit(0);
}

let totalHits = 0;
for (const rule of RULES) {
  const hits = rule.scan();
  if (hits.length > 0) {
    totalHits += hits.length;
    console.error(`\n[${rule.id}] ${rule.title}`);
    for (const hit of hits) {
      console.error(`  ${hit.file}:${hit.line} — ${hit.message}`);
    }
  }
}

if (totalHits > 0) {
  console.error(`\ncheck-invariants failed with ${totalHits} violation(s).`);
  process.exit(1);
}

console.log(`check-invariants passed (${RULES.length} rules, 0 violations).`);
