import path from 'node:path';
import { compareText, firstSentence, normalizeRelativePath, toPosixPath, truncateText } from './fsUtils.js';
import { isSensitiveFileName, isSensitiveRelativePath } from './fileInventory.js';
import { ENTRYPOINT_NAMES } from './projectSignals.js';

/**
 * Key stems that mark a `KEY=value` assignment in a package script as sensitive.
 * `AUTH` must end the word so that `AUTHORITY=` and `AUTH0_CLIENT_ID=` are not
 * treated as secrets.
 */
const SECRET_KEY_STEMS = 'TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|AUTH(?![A-Za-z0-9])|CREDENTIAL|PRIVATE[_-]?KEY';

/**
 * Trailing key segments (`_<SUFFIX>=`) that turn a sensitive-looking key into
 * non-secret metadata. Each entry documents the false positive it prevents.
 */
const NON_SECRET_KEY_SUFFIXES = [
  'EXPIRY', // TOKEN_EXPIRY=3600: a lifetime, not the token itself.
  'DAYS', // TOKEN_EXPIRY_DAYS=30: a lifetime expressed in days.
  'NAME', // SECRET_NAME=db-password: a reference to a secret, not its value.
  'PATH', // PRIVATE_KEY_PATH=./key.pem: a file location, not key material.
  'ID', // API_KEY_ID=main: an identifier that is safe to show.
  'SANTA', // SECRET_SANTA=group: "secret" used as an ordinary word.
];

/**
 * Matches (and captures, including the `=`) a sensitive assignment key such as
 * `DEPLOY_TOKEN=`; the value patterns below decide how the value is masked.
 */
const SECRET_ASSIGNMENT_KEY = `[A-Za-z_]*(?:${SECRET_KEY_STEMS})[A-Za-z_0-9]*(?<!_(?:${NON_SECRET_KEY_SUFFIXES.join('|')}))=`;

/** Unquoted assignment value that is a known-safe idiom (`PASS=through`). */
const SAFE_UNQUOTED_VALUE = 'through';

const SENSITIVE_SCRIPT_REPLACEMENTS = [
  {
    // Unquoted value: KEY=value -> KEY=***
    pattern: new RegExp(`(${SECRET_ASSIGNMENT_KEY})(?!${SAFE_UNQUOTED_VALUE}(?=[\\s;]|$))([^\\s;\`'"]+)`, 'gi'),
    replacement: '$1***',
  },
  {
    // Quoted value: KEY="value" -> KEY="***" (quote style preserved)
    pattern: new RegExp(`(${SECRET_ASSIGNMENT_KEY})(["'\`])(.*?)\\2`, 'gi'),
    replacement: '$1$2***$2',
  },
  {
    pattern: /((?:^|[^A-Za-z0-9_-])(?:Authorization|Auth)[\s]*[:=][\s]*(?:Bearer|Basic|Token)?[\s]*)([^\s'"]+)/gi,
    replacement: '$1***',
  },
  {
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:/@]+)@/gi,
    replacement: '$1***@',
  },
  {
    // A password with an unencoded @ is masked up to the last @ before the host.
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:/@]+):([^@]+(?:@[^\s@/]+)*)@/gi,
    replacement: '$1***:***@',
  },
  {
    // Empty user name: redis://:value@host -> redis://:***@host. Whitespace ends
    // the match so that a port-only address (http://:3000) followed by a later
    // `package@version` argument stays readable.
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/):([^\s@]+(?:@[^\s@/]+)*)@/gi,
    replacement: '$1:***@',
  },
  {
    pattern: /(\/\/[^/\s]+\/:_authToken=)([^\s]+)/gi,
    replacement: '$1***',
  },
];

export function redactScript(script) {
  if (typeof script !== 'string') {
    return script;
  }

  return SENSITIVE_SCRIPT_REPLACEMENTS.reduce(
    (value, { pattern, replacement }) => value.replace(pattern, replacement),
    script,
  );
}

function redactPackageScripts(scripts) {
  if (!scripts || typeof scripts !== 'object') {
    return {};
  }

  const result = {};
  for (const [name, command] of Object.entries(scripts)) {
    result[name] = typeof command === 'string' ? redactScript(command) : command;
  }
  return result;
}

function redactDependencyVersions(dependencies) {
  return Object.fromEntries(
    Object.entries(dependencies || {}).map(([name, version]) => [name, redactScript(version)]),
  );
}

export function buildAgentMap({
  projectName,
  targetRoot,
  generatedBy,
  sourceMetadata,
  generatedAtUtc,
  git,
  packageJson,
  sourceAnalysis,
  doclets,
}) {
  const fileMap = new Map(sourceAnalysis.files.map((file) => [file.path, { ...file, doclets: [] }]));
  const normalizedDoclets = normalizeDoclets({ targetRoot, doclets });

  for (const doclet of normalizedDoclets) {
    if (!doclet.file) {
      continue;
    }

    if (!fileMap.has(doclet.file)) {
      fileMap.set(doclet.file, createVirtualFile(doclet.file));
    }

    fileMap.get(doclet.file).doclets.push(doclet);
  }

  const files = [...fileMap.values()].map((file) => {
    const summary = summarizeFile(file);
    return {
      ...file,
      moduleKey: moduleKeyForPath(file.path),
      localImports: [],
      packageImports: [],
      incomingLocalImports: 0,
      importanceScore: 0,
      summary: summary.text,
      summaryConfidence: summary.confidence,
      summarySource: summary.source,
    };
  });

  const filesByPath = new Map(files.map((file) => [file.path, file]));
  for (const file of files) {
    for (const importItem of file.imports || []) {
      if (isLocalImport(importItem.source)) {
        const resolved = resolveLocalImport(file.path, importItem.source, filesByPath);
        file.localImports.push({ ...importItem, resolved });
        if (resolved && filesByPath.has(resolved)) {
          filesByPath.get(resolved).incomingLocalImports += 1;
        }
      } else {
        file.packageImports.push(importItem);
      }
    }
  }

  for (const file of files) {
    file.importanceScore = scoreFile(file);
  }

  const packageUsage = countPackageUsage(files);
  files.sort((left, right) => compareText(left.path, right.path));
  const importantFiles = [...files]
    .sort((left, right) => right.importanceScore - left.importanceScore || compareText(left.path, right.path))
    .slice(0, 20)
    .map(toFilePointer);

  const modules = buildModules(files);
  const crossCutting = buildCrossCutting(files);
  const symbols = normalizedDoclets
    .filter((doclet) => doclet.name && doclet.file)
    .sort((left, right) => compareText(left.file, right.file) || compareText(left.name, right.name));
  const sourceLineCount = files.reduce((sum, file) => sum + (file.lines || 0), 0);

  return {
    schemaVersion: 1,
    project: {
      name: projectName,
      packageName: packageJson?.name || null,
      packageVersion: packageJson?.version || null,
      description: packageJson?.description || null,
      packageScripts: redactPackageScripts(packageJson?.scripts),
      dependencies: redactDependencyVersions(packageJson?.dependencies),
      devDependencies: redactDependencyVersions(packageJson?.devDependencies),
    },
    generated: {
      by: generatedBy,
      atUtc: generatedAtUtc,
      sourceMetadata,
      sourceCommit: git.commit,
      sourceBranch: git.branch,
      sourceDirty: git.dirty,
    },
    stats: {
      fileCount: files.length,
      sourceLineCount,
      docletCount: symbols.length,
      documentedFileCount: files.filter((file) => file.doclets.length > 0).length,
      lowConfidenceSummaryCount: files.filter((file) => file.summaryConfidence === 'low').length,
      parseErrorCount: files.filter((file) => file.parseError).length,
      packageDependencyCount: Object.keys(packageJson?.dependencies || {}).length,
      devDependencyCount: Object.keys(packageJson?.devDependencies || {}).length,
      estimatedSourceTokens: estimateTokenCount(files.map((file) => `${file.path}\n${file.summary}`).join('\n')),
    },
    recommendations: buildRecommendations(files, symbols),
    packageUsage,
    importantFiles,
    crossCutting,
    modules,
    files,
    symbols,
  };
}

function countPackageUsage(files) {
  const usage = new Map();
  for (const file of files) {
    for (const item of file.packageImports || []) {
      const packageName = packageNameFromImport(item.source);
      if (!packageName) {
        continue;
      }

      if (!usage.has(packageName)) {
        usage.set(packageName, { packageName, importCount: 0, dynamicImportCount: 0, files: new Set() });
      }

      const entry = usage.get(packageName);
      entry.importCount += 1;
      if (item.kind === 'dynamic') {
        entry.dynamicImportCount += 1;
      }
      entry.files.add(file.path);
    }
  }

  return [...usage.values()]
    .map((entry) => ({
      packageName: entry.packageName,
      importCount: entry.importCount,
      dynamicImportCount: entry.dynamicImportCount,
      files: [...entry.files].sort(),
    }))
    .sort((left, right) => right.importCount - left.importCount || compareText(left.packageName, right.packageName));
}

/**
 * Derives the package name from an import specifier. The result is an untrusted
 * string (an import of `constructor/x` or `__proto__/x` yields `constructor` or
 * `__proto__`); it is stored in a Map here, and every plain-object lookup keyed
 * by it downstream (renderDependencies) goes through hasOwn() from fsUtils.js.
 */
function packageNameFromImport(value) {
  if (!value || value.startsWith('node:')) {
    return null;
  }

  if (value.startsWith('@')) {
    const parts = value.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : value;
  }

  return value.split('/')[0];
}

function createVirtualFile(filePath) {
  return {
    path: filePath,
    lines: null,
    extension: path.extname(filePath),
    jsdocBlockCount: 0,
    imports: [],
    exports: [],
    declarations: [],
    parseError: null,
    doclets: [],
    sourceSummary: null,
  };
}

function normalizeDoclets({ targetRoot, doclets }) {
  return doclets
    .filter((doclet) => doclet.kind !== 'package')
    .filter((doclet) => !isSensitiveFileName(doclet.meta?.filename || ''))
    .filter((doclet) => !isSensitiveDocletPath(targetRoot, doclet))
    .filter(isAgentUsefulDoclet)
    .map((doclet) => {
      const file = normalizeDocletFile(targetRoot, doclet);
      const description = plainText(doclet.description || doclet.classdesc || doclet.summary || '');
      return {
        id: doclet.longname || doclet.name || null,
        name: doclet.name || doclet.longname || null,
        longname: doclet.longname || null,
        kind: doclet.kind || null,
        scope: doclet.scope || null,
        file,
        line: doclet.meta?.lineno || null,
        description: firstSentence(description),
        params: (doclet.params || []).map((param) => ({
          name: param.name,
          type: typeNames(param.type),
          optional: Boolean(param.optional),
          description: truncateText(plainText(param.description || ''), 140),
        })),
        returns: (doclet.returns || []).map((item) => ({
          type: typeNames(item.type),
          description: truncateText(plainText(item.description || ''), 140),
        })),
        examples: (doclet.examples || []).length,
      };
    });
}

function isSensitiveDocletPath(targetRoot, doclet) {
  const file = normalizeDocletFile(targetRoot, doclet);
  return file !== null && isSensitiveRelativePath(file);
}

function isAgentUsefulDoclet(doclet) {
  if (doclet.undocumented) {
    return false;
  }

  const hasText = Boolean(String(doclet.description || doclet.classdesc || doclet.summary || '').trim());
  const hasApiShape = (doclet.params || []).length > 0 || (doclet.returns || []).length > 0 || (doclet.examples || []).length > 0;
  const structuralKind = ['module', 'class', 'function', 'typedef', 'event', 'callback'].includes(doclet.kind);
  return hasText || hasApiShape || structuralKind;
}

function plainText(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDocletFile(targetRoot, doclet) {
  const meta = doclet.meta;
  if (!meta?.filename) {
    return null;
  }

  const absolutePath = meta.path ? path.resolve(meta.path, meta.filename) : path.resolve(targetRoot, meta.filename);
  const relative = normalizeRelativePath(targetRoot, absolutePath);
  return relative.startsWith('..') ? toPosixPath(meta.filename) : relative;
}

function typeNames(type) {
  return (type?.names || []).join('|') || null;
}

function isLocalImport(value) {
  return typeof value === 'string' && (value.startsWith('./') || value.startsWith('../'));
}

function resolveLocalImport(fromFile, source, filesByPath) {
  const fromDir = path.posix.dirname(fromFile);
  const base = path.posix.normalize(path.posix.join(fromDir, source));
  const candidates = [
    base,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.posix.join(base, 'index.js'),
    path.posix.join(base, 'index.jsx'),
  ];

  return candidates.find((candidate) => filesByPath.has(candidate)) || null;
}

function summarizeFile(file) {
  const exportedNames = new Set((file.exports || []).map((item) => item.name).filter(Boolean));
  const declarationNames = new Set((file.declarations || []).map((item) => item.name).filter(Boolean));
  const fileStem = path.posix.basename(file.path, path.posix.extname(file.path));
  const moduleDoclet = (file.doclets || []).find((doclet) => doclet.kind === 'module' && doclet.description);
  if (moduleDoclet) {
    return {
      text: moduleDoclet.description,
      confidence: 'high',
      source: 'module-doclet',
    };
  }

  if (file.sourceSummary) {
    return {
      text: file.sourceSummary,
      confidence: 'high',
      source: 'leading-jsdoc',
    };
  }

  const candidates = (file.doclets || [])
    .filter((doclet) => doclet.description)
    .map((doclet) => ({
      doclet,
      score: scoreSummaryDoclet({ doclet, exportedNames, declarationNames, fileStem }),
    }))
    .sort((left, right) => right.score - left.score);
  const primaryDoclet = candidates[0]?.doclet;

  if (primaryDoclet?.description) {
    return {
      text: primaryDoclet.description,
      confidence: candidates[0].score >= 80 ? 'high' : 'medium',
      source: 'doclet',
    };
  }

  const exportedList = [...exportedNames];
  if (exportedList.length > 0) {
    if (exportedList.length === 1 && exportedList[0] === 'default') {
      const declarationList = [...declarationNames];
      if (declarationList.length > 0) {
        return {
          text: `Default export for ${declarationList[0]}.`,
          confidence: 'medium',
          source: 'source-export',
        };
      }

      return {
        text: `Default export for ${fileStem}.`,
        confidence: 'low',
        source: 'source-export',
      };
    }

    return {
      text: `Exports ${exportedList.slice(0, 5).join(', ')}.`,
      confidence: 'medium',
      source: 'source-export',
    };
  }

  const declarations = [...declarationNames];
  if (declarations.length > 0) {
    return {
      text: `Defines ${declarations.slice(0, 5).join(', ')}.`,
      confidence: 'low',
      source: 'source-declaration',
    };
  }

  return {
    text: 'No summary available from JSDoc or exports.',
    confidence: 'low',
    source: 'none',
  };
}

function scoreSummaryDoclet({ doclet, exportedNames, declarationNames, fileStem }) {
  let score = 0;
  if (doclet.kind === 'module') {
    score += 100;
  }

  if (exportedNames.has(doclet.name) || exportedNames.has(doclet.longname)) {
    score += 80;
  }

  if (declarationNames.has(doclet.name) || declarationNames.has(doclet.longname)) {
    score += 60;
  }

  if (doclet.name === fileStem || doclet.longname === fileStem || doclet.longname?.endsWith(`.${fileStem}`)) {
    score += 50;
  }

  if (['class', 'function', 'component'].includes(doclet.kind)) {
    score += 25;
  } else if (doclet.kind === 'typedef') {
    score += 10;
  }

  return score;
}

function scoreFile(file) {
  let score = 0;
  const name = path.posix.basename(file.path);
  if (ENTRYPOINT_NAMES.has(name)) {
    score += 80;
  }

  if (file.path.startsWith('server/')) {
    score += 20;
  }

  score += Math.min(60, file.incomingLocalImports * 8);
  score += Math.min(30, (file.exports || []).length * 5);
  score += Math.min(24, file.doclets.length * 3);
  score += Math.min(20, Math.floor((file.lines || 0) / 120));
  return score;
}

function toFilePointer(file) {
  return {
    path: file.path,
    score: file.importanceScore,
    lines: file.lines,
    incomingLocalImports: file.incomingLocalImports,
    doclets: file.doclets.length,
    summary: file.summary,
    summaryConfidence: file.summaryConfidence,
  };
}

function buildModules(files) {
  const modules = new Map();
  for (const file of files) {
    const key = file.moduleKey;
    if (!modules.has(key)) {
      modules.set(key, {
        name: key,
        fileCount: 0,
        lineCount: 0,
        docletCount: 0,
        importantFiles: [],
      });
    }

    const module = modules.get(key);
    module.fileCount += 1;
    module.lineCount += file.lines || 0;
    module.docletCount += file.doclets.length;
    module.importantFiles.push(toFilePointer(file));
  }

  return [...modules.values()]
    .map((module) => ({
      ...module,
      importantFiles: module.importantFiles
        .sort((left, right) => right.score - left.score || compareText(left.path, right.path))
        .slice(0, 8),
    }))
    .sort((left, right) => compareText(left.name, right.name));
}

function moduleKeyForPath(filePath) {
  const parts = filePath.split('/');
  if (parts[0] === 'server') {
    return 'server';
  }

  if (parts[0] !== 'src') {
    return parts[0] || '.';
  }

  if (parts[1] === 'components') {
    if (parts[2] && !path.posix.extname(parts[2])) {
      return `src/components/${parts[2]}`;
    }

    return 'src/components';
  }

  if (parts[1]) {
    return `src/${parts[1]}`;
  }

  return 'src/root';
}

function buildCrossCutting(files) {
  const roles = new Map();
  const riskPatterns = new Map();

  for (const file of files) {
    for (const role of file.signals?.roles || []) {
      if (!roles.has(role)) {
        roles.set(role, []);
      }

      roles.get(role).push(toCrossCuttingFile(file));
    }

    for (const pattern of file.signals?.riskPatterns || []) {
      if (!riskPatterns.has(pattern.key)) {
        riskPatterns.set(pattern.key, {
          key: pattern.key,
          description: pattern.description,
          files: [],
        });
      }

      riskPatterns.get(pattern.key).files.push({
        path: file.path,
        lines: pattern.lines,
        summary: file.summary,
      });
    }
  }

  return {
    roles: [...roles.entries()]
      .map(([role, roleFiles]) => ({
        role,
        files: roleFiles.sort((left, right) => right.score - left.score || compareText(left.path, right.path)),
      }))
      .sort((left, right) => compareText(left.role, right.role)),
    riskPatterns: [...riskPatterns.values()]
      .map((pattern) => ({
        ...pattern,
        files: pattern.files.sort((left, right) => compareText(left.path, right.path)),
      }))
      .sort((left, right) => compareText(left.key, right.key)),
  };
}

function toCrossCuttingFile(file) {
  return {
    path: file.path,
    score: file.importanceScore,
    lines: file.lines,
    summary: file.summary,
  };
}

function buildRecommendations(files, symbols) {
  const undocumentedFiles = files.filter((file) => file.doclets.length === 0).length;
  const parseErrors = files.filter((file) => file.parseError).length;
  const lowConfidenceSummaries = files.filter((file) => file.summaryConfidence === 'low').length;
  const recommendations = [];

  if (undocumentedFiles > 0) {
    recommendations.push(`${undocumentedFiles} files have no JSDoc doclets; AgentDocMap uses source-derived summaries for them.`);
  }

  if (parseErrors > 0) {
    recommendations.push(`${parseErrors} files have parse errors; check REPORT.md for details.`);
  }

  if (lowConfidenceSummaries > 0) {
    recommendations.push(`${lowConfidenceSummaries} files have low-confidence summaries; inspect REPORT.md before relying on them for task planning.`);
  }

  if (symbols.length > 250) {
    recommendations.push('Use AGENT_CONTEXT.md first, then SYMBOL_INDEX.md by file path to avoid loading the whole symbol JSON.');
  }

  return recommendations;
}

function estimateTokenCount(value) {
  return Math.ceil(String(value || '').length / 4);
}
