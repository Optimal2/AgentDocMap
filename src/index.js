import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJsonIfExists } from './lib/fsUtils.js';
import { collectSourceFiles } from './lib/fileInventory.js';
import { analyzeSources } from './lib/sourceAnalyzer.js';
import { collectJsdocDoclets } from './lib/jsdocDoclets.js';
import { buildAgentMap } from './lib/mapBuilder.js';
import { writeAgentDocs } from './lib/writers.js';
import { getGitInfo } from './lib/gitInfo.js';

export async function generateAgentDocs(options) {
  if (!options?.target) {
    throw new Error('Missing required option: --target');
  }

  if (!options?.out) {
    throw new Error('Missing required option: --out');
  }

  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const targetRoot = path.resolve(options.target);
  const outDir = path.resolve(options.out);
  await assertTargetDirectory(targetRoot);
  const packageJson = await readJsonIfExists(path.join(targetRoot, 'package.json'));
  const projectName = options.projectName || packageJson?.name || path.basename(targetRoot);
  const jsdocConfigPath = path.join(targetRoot, 'jsdoc.json');
  const jsdocConfig = await readJsonIfExists(jsdocConfigPath);
  const sourceMetadata = options.sourceMetadata || 'git';
  const git = sourceMetadata === 'none'
    ? { commit: null, commitDate: null, branch: null, dirty: null }
    : await getGitInfo(targetRoot);

  const sourceFiles = await collectSourceFiles({ targetRoot, jsdocConfig, onWarning: options.onWarning });
  if (sourceFiles.length === 0) {
    throw new Error(
      `No source files found in target "${targetRoot}". Check the jsdoc.json source.include entries; refusing to write an empty packet.`,
    );
  }
  const sourceAnalysis = await analyzeSources({ targetRoot, sourceFiles });
  const doclets = await collectJsdocDoclets({ projectRoot, targetRoot, jsdocConfigPath });

  const map = buildAgentMap({
    projectName,
    targetRoot,
    generatedBy: 'AgentDocMap',
    sourceMetadata,
    generatedAtUtc: options.generatedAt || git.commitDate || new Date().toISOString(),
    git,
    packageJson,
    sourceAnalysis,
    doclets,
  });

  const outputFiles = await writeAgentDocs({
    outDir,
    map,
    clean: options.clean !== false,
    targetRoot,
  });

  return {
    outDir,
    outputFiles,
    stats: map.stats,
    fileUrl: pathToFileURL(outDir).href,
  };
}

async function assertTargetDirectory(targetRoot) {
  let stats;
  try {
    stats = await fs.stat(targetRoot);
  } catch {
    throw new Error(`Target directory is missing or unreadable: ${targetRoot}`);
  }

  if (!stats.isDirectory()) {
    throw new Error(`Target is not a directory: ${targetRoot}`);
  }
}
