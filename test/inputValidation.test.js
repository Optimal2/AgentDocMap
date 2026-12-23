import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateAgentDocs } from '../src/index.js';
import { collectSourceFiles } from '../src/lib/fileInventory.js';
import { withTempDir } from './testUtils.js';

async function pathIsMissing(value) {
  try {
    await fs.access(value);
    return false;
  } catch {
    return true;
  }
}

test('generateAgentDocs requires --target and --out', async () => {
  await assert.rejects(generateAgentDocs({ out: 'x' }), /Missing required option: --target/);
  await assert.rejects(generateAgentDocs({ target: 'x' }), /Missing required option: --out/);
});

test('generateAgentDocs rejects a missing target without writing output', async () => {
  await withTempDir('agentdocmap-target-', async (sandbox) => {
    const out = path.join(sandbox, 'missing-target-agent-docs');
    await assert.rejects(
      generateAgentDocs({
        target: path.join(sandbox, 'does-not-exist'),
        out,
        projectName: 'Missing',
      }),
      /Target directory is missing or unreadable/,
    );
    assert.equal(await pathIsMissing(out), true);
  });
});

test('generateAgentDocs rejects a target that is not a directory', async () => {
  await withTempDir('agentdocmap-target-', async (sandbox) => {
    const targetFile = path.join(sandbox, 'file.txt');
    await fs.writeFile(targetFile, 'x', 'utf8');
    const out = path.join(sandbox, 'file-target-agent-docs');
    await assert.rejects(
      generateAgentDocs({ target: targetFile, out, projectName: 'File' }),
      /Target is not a directory/,
    );
    assert.equal(await pathIsMissing(out), true);
  });
});

test('collectSourceFiles reads a single file include', async () => {
  await withTempDir('agentdocmap-file-', async (sandbox) => {
    const targetRoot = path.join(sandbox, 'target');
    await fs.mkdir(path.join(targetRoot, 'src'), { recursive: true });
    await fs.writeFile(path.join(targetRoot, 'src', 'only.js'), 'export const only = 1;\n', 'utf8');
    await fs.writeFile(path.join(targetRoot, 'src', 'other.js'), 'export const other = 1;\n', 'utf8');

    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: { source: { include: ['src/only.js'] } },
    });

    assert.deepEqual(
      files.map((file) => file.relativePath),
      ['src/only.js'],
    );
  });
});

test('collectSourceFiles warns for a missing explicit include instead of skipping silently', async () => {
  await withTempDir('agentdocmap-warn-', async (sandbox) => {
    const targetRoot = path.join(sandbox, 'target');
    await fs.mkdir(path.join(targetRoot, 'src'), { recursive: true });
    await fs.writeFile(path.join(targetRoot, 'src', 'ok.js'), 'export const ok = 1;\n', 'utf8');

    const warnings = [];
    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: { source: { include: ['src', 'missing-dir'] } },
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(
      files.map((file) => file.relativePath),
      ['src/ok.js'],
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /missing-dir/);
  });
});

test('generateAgentDocs refuses to replace output with an empty packet', async () => {
  await withTempDir('agentdocmap-empty-', async (sandbox) => {
    const targetRoot = path.join(sandbox, 'target');
    await fs.mkdir(targetRoot, { recursive: true });
    const out = path.join(sandbox, 'empty-agent-docs');

    const warnings = [];
    await assert.rejects(
      generateAgentDocs({
        target: targetRoot,
        out,
        projectName: 'Empty',
        onWarning: (message) => warnings.push(message),
      }),
      /No source files found/,
    );

    assert.equal(await pathIsMissing(out), true);
    assert.deepEqual(warnings, [], 'default includes must stay silent');
  });
});
test('collectSourceFiles warns when an explicit file include matches no scanned file', async () => {
  await withTempDir('agentdocmap-filter-', async (sandbox) => {
    const targetRoot = path.join(sandbox, 'target');
    await fs.mkdir(path.join(targetRoot, 'src'), { recursive: true });
    await fs.writeFile(path.join(targetRoot, 'src', 'data.json'), '{}\n', 'utf8');

    const warnings = [];
    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: { source: { include: ['src/data.json'] } },
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(files, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /data\.json/);
  });
});
