import fs from 'node:fs/promises';
import path from 'node:path';
import { compareText, normalizeRelativePath } from './fsUtils.js';

const DEFAULT_INCLUDE = ['src', 'server'];
const DEFAULT_INCLUDE_PATTERN = /\.(js|jsx|mjs|cjs)$/i;
const DEFAULT_EXCLUDE_PATTERN = /(node_modules|dist|docs|coverage|\.git|\.agentdocmap)\//i;

const SENSITIVE_NAME_PATTERNS = [
  /^\.env/i,
  /\.(key|pem|p12|pfx|crt|cer|der|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^(\.npmrc|\.yarnrc|\.pypirc|\.netrc|_netrc|\.htpasswd)$/i,
  /^(secret|secrets|credential|credentials|password|passwords|token|tokens)\./i,
  /\.secret\./i,
  /\.local\.(json|js|mjs|cjs|yaml|yml|toml)$/i,
  /^\.localrc$/i,
];

const SENSITIVE_DIRECTORY_NAMES = new Set([
  '.env',
  '.aws',
  'secrets',
  'secret',
  'credentials',
  'credential',
  'passwords',
  'password',
  'tokens',
  'token',
]);

/**
 * True when a target-relative posix path points at a sensitive file or
 * inside a sensitive directory. Doclets carry their directory in
 * `meta.path`, so filtering on the file name alone is not enough: a file
 * with an ordinary name under `secrets/` must be treated as sensitive too.
 */
export function isSensitiveRelativePath(relativePath) {
  const segments = String(relativePath || '').split('/');
  const fileName = segments[segments.length - 1] || '';
  if (isSensitiveFileName(fileName)) {
    return true;
  }

  return segments.slice(0, -1).some((segment) => isSensitiveDirectoryName(segment));
}

export function isSensitiveFileName(fileName) {
  return SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(fileName));
}

function isSensitiveDirectoryName(directoryName) {
  const lower = directoryName.toLowerCase();
  return SENSITIVE_DIRECTORY_NAMES.has(lower) || isSensitiveFileName(directoryName);
}

export async function collectSourceFiles({ targetRoot, jsdocConfig, onWarning }) {
  const warn = typeof onWarning === 'function' ? onWarning : defaultWarn;
  const configuredIncludes = jsdocConfig?.source?.include;
  const includes = normalizeIncludes(configuredIncludes);
  // Only explicitly configured entries warn when they are missing. The
  // built-in defaults (`src`, `server`) legitimately miss in many targets.
  // An entry that exists but cannot be read always warns.
  const explicitIncludes = Array.isArray(configuredIncludes) && configuredIncludes.length > 0;
  const includePattern = toRegex(jsdocConfig?.source?.includePattern, DEFAULT_INCLUDE_PATTERN);
  const excludePattern = toRegex(jsdocConfig?.source?.excludePattern, DEFAULT_EXCLUDE_PATTERN);
  const files = [];

  for (const include of includes) {
    const absolute = path.resolve(targetRoot, include);
    const relativeInclude = path.relative(targetRoot, absolute);
    if (relativeInclude === '..' || relativeInclude.startsWith(`..${path.sep}`) || path.isAbsolute(relativeInclude)) {
      throw new Error(`Source include is outside the target root: ${include}`);
    }
    const { stats, error: statError } = await statPath(absolute);
    if (!stats) {
      if (!isMissingPathError(statError)) {
        warn(`Source include could not be read (${errorLabel(statError)}): ${include}`);
      } else if (explicitIncludes) {
        warn(`Source include not found or unreadable: ${include}`);
      }
      continue;
    }
    if (stats.isFile()) {
      await collectFile({ targetRoot, absolute, include, includePattern, excludePattern, explicitIncludes, warn, files });
      continue;
    }
    if (!stats.isDirectory()) {
      if (explicitIncludes) {
        warn(`Source include is not a file or directory: ${include}`);
      }
      continue;
    }
    await walk(absolute, async (filePath) => {
      const relative = normalizeRelativePath(targetRoot, filePath);
      if (includePattern.test(filePath) && !excludePattern.test(`${relative}/`) && !isSensitiveRelativePath(relative)) {
        await addReadableFile({ absolutePath: filePath, relativePath: relative, warn, files });
      }
    }, (directoryPath, error) => {
      const relative = normalizeRelativePath(targetRoot, directoryPath) || '.';
      warn(`Source directory could not be read (${errorLabel(error)}): ${relative}`);
    });
  }

  return files.sort((left, right) => compareText(left.relativePath, right.relativePath));
}

function defaultWarn(message) {
  console.warn(`AgentDocMap warning: ${message}`);
}

async function statPath(filePath) {
  try {
    return { stats: await fs.stat(filePath), error: null };
  } catch (error) {
    return { stats: null, error };
  }
}

function isMissingPathError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function errorLabel(error) {
  return error?.code || 'unknown error';
}

/**
 * Adds a file only when it can be opened, so that one unreadable file gives a
 * warning here instead of aborting the later source analysis. The file is
 * opened because an access check does not cover Windows permissions.
 */
async function addReadableFile({ absolutePath, relativePath, warn, files }) {
  let handle;
  try {
    handle = await fs.open(absolutePath, 'r');
  } catch (error) {
    warn(`Source file could not be read (${errorLabel(error)}): ${relativePath}`);
    return;
  }

  await handle.close();
  files.push({ absolutePath, relativePath });
}

async function collectFile({ targetRoot, absolute, include, includePattern, excludePattern, explicitIncludes, warn, files }) {
  const relative = normalizeRelativePath(targetRoot, absolute);
  if (!includePattern.test(absolute) || excludePattern.test(`${relative}/`) || isSensitiveRelativePath(relative)) {
    if (explicitIncludes) {
      warn(`Source include matches no scanned file (pattern, exclude or sensitivity filter): ${include}`);
    }
    return;
  }

  await addReadableFile({ absolutePath: absolute, relativePath: relative, warn, files });
}

function normalizeIncludes(value) {
  if (Array.isArray(value) && value.length > 0) {
    return value;
  }

  return DEFAULT_INCLUDE;
}

function toRegex(value, fallback) {
  if (!value) {
    return fallback;
  }

  return new RegExp(value);
}

async function walk(startPath, onFile, onUnreadableDirectory) {
  let entries;
  try {
    entries = await fs.readdir(startPath, { withFileTypes: true });
  } catch (error) {
    onUnreadableDirectory(startPath, error);
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(startPath, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', 'docs', 'coverage', '.git', '.agentdocmap'].includes(entry.name) && !isSensitiveDirectoryName(entry.name)) {
        await walk(fullPath, onFile, onUnreadableDirectory);
      }
    } else if (entry.isFile()) {
      await onFile(fullPath);
    }
  }
}
