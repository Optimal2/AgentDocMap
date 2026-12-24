import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { analyzeSources } from '../src/lib/sourceAnalyzer.js';
import { buildAgentMap } from '../src/lib/mapBuilder.js';
import { withTempDir } from './testUtils.js';

test('analyzeSources reports recovered Babel syntax errors and continues analysis', async () => {
  await withTempDir('agentdocmap-parser-', async (targetRoot) => {
    const absolutePath = path.join(targetRoot, 'src', 'broken.js');
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(
      absolutePath,
      'export const duplicate = 1;\nexport const duplicate = 2;\nexport const after = 3;\n',
      'utf8',
    );

    const { files } = await analyzeSources({
      targetRoot,
      sourceFiles: [{ absolutePath, relativePath: 'src/broken.js' }],
    });

    assert.equal(files.length, 1);
    assert.equal(typeof files[0].parseError, 'string');
    assert.ok(files[0].parseError.length > 0);
    assert.equal(files[0].exports.some((item) => item.name === 'after'), true);
  });
});
async function writeBarrelTarget(targetRoot) {
  const files = {
    'src/a.js': 'export const a = 1;\n',
    'src/b.js': 'export const b = 1;\n',
    'src/c.js': 'export const c = 1;\n',
    'src/index.js':
      "export { a } from './a.js';\nexport * from './b.js';\nexport * as ns from './c.js';\nexport const x = 1, y = 2;\n",
  };
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(targetRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, 'utf8');
  }
}

function barrelSourceFiles(targetRoot) {
  return ['src/index.js', 'src/a.js', 'src/b.js', 'src/c.js'].map((relativePath) => ({
    absolutePath: path.join(targetRoot, relativePath),
    relativePath,
  }));
}

test('analyzeSources records re-exports as imports and registers every exported declarator', async () => {
  await withTempDir('agentdocmap-reexport-', async (targetRoot) => {
    await writeBarrelTarget(targetRoot);

    const { files } = await analyzeSources({ targetRoot, sourceFiles: barrelSourceFiles(targetRoot) });

    const index = files.find((file) => file.path === 'src/index.js');
    assert.deepEqual(
      index.imports.map((item) => item.source).sort(),
      ['./a.js', './b.js', './c.js'],
    );
    assert.ok(index.imports.every((item) => item.kind === 'static'));
    const exportNames = index.exports.map((item) => item.name).sort();
    assert.ok(exportNames.includes('a'), 'expected the re-exported name a');
    assert.ok(exportNames.includes('*'), 'expected the export-all marker *');
    assert.ok(exportNames.includes('ns'), 'expected the export-all namespace ns');
    assert.ok(exportNames.includes('x') && exportNames.includes('y'), 'expected every declarator of export const x = 1, y = 2');
  });
});

test('analyzeSources names exports written as string literals', async () => {
  await withTempDir('agentdocmap-string-export-', async (targetRoot) => {
    const absolutePath = path.join(targetRoot, 'src', 'index.js');
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(
      absolutePath,
      "export { 'str' } from './x.js';\nexport { y as 'renamed' } from './y.js';\nexport * as 'space name' from './z.js';\nexport { 'raw' as plain } from './w.js';\n",
      'utf8',
    );

    const { files } = await analyzeSources({
      targetRoot,
      sourceFiles: [{ absolutePath, relativePath: 'src/index.js' }],
    });

    const expected = ['str', 'renamed', 'space name', 'plain'];
    assert.equal(files[0].parseError, null);
    assert.deepEqual(files[0].exports.map((item) => item.name), expected);
    assert.deepEqual(files[0].imports.flatMap((item) => item.specifiers), expected);
  });
});

test('buildAgentMap counts barrel re-exports as incoming local imports', async () => {
  await withTempDir('agentdocmap-barrel-', async (targetRoot) => {
    await writeBarrelTarget(targetRoot);
    const { files } = await analyzeSources({ targetRoot, sourceFiles: barrelSourceFiles(targetRoot) });

    const map = buildAgentMap({
      projectName: 'BarrelProject',
      targetRoot,
      generatedBy: 'AgentDocMap',
      sourceMetadata: 'none',
      generatedAtUtc: 'example',
      git: { commit: null, commitDate: null, branch: null, dirty: null },
      packageJson: null,
      sourceAnalysis: { files },
      doclets: [],
    });

    for (const name of ['src/a.js', 'src/b.js', 'src/c.js']) {
      const file = map.files.find((item) => item.path === name);
      assert.equal(file.incomingLocalImports, 1, 'expected one incoming import for ' + name);
    }
    const index = map.files.find((item) => item.path === 'src/index.js');
    assert.ok(index.importanceScore > 0);
  });
});
