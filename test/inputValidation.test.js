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

/** Makes one fs method fail with the given code for the listed paths only. */
function failFor(t, method, code, blockedPaths) {
  const original = fs[method];
  t.mock.method(fs, method, async (value, ...args) => {
    if (blockedPaths.includes(value)) {
      throw Object.assign(new Error(`${code}: simulated ${method} failure`), { code });
    }
    return original.call(fs, value, ...args);
  });
}

async function writeReadabilityTarget(targetRoot) {
  for (const name of ['src/ok.js', 'src/sub/nested.js', 'src/locked.js', 'extra/other.js']) {
    const filePath = path.join(targetRoot, name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'export const value = 1;\n', 'utf8');
  }
}

test('collectSourceFiles warns for directories that exist but cannot be listed', async (t) => {
  await withTempDir('agentdocmap-readdir-', async (targetRoot) => {
    await writeReadabilityTarget(targetRoot);
    failFor(t, 'readdir', 'EPERM', [path.join(targetRoot, 'extra'), path.join(targetRoot, 'src', 'sub')]);

    const warnings = [];
    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: { source: { include: ['extra', 'src'] } },
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(files.map((file) => file.relativePath), ['src/locked.js', 'src/ok.js']);
    assert.deepEqual(warnings, [
      'Source directory could not be read (EPERM): extra',
      'Source directory could not be read (EPERM): src/sub',
    ]);
  });
});

test('collectSourceFiles warns for a default include that exists but cannot be read', async (t) => {
  await withTempDir('agentdocmap-stat-', async (targetRoot) => {
    await writeReadabilityTarget(targetRoot);
    failFor(t, 'stat', 'EACCES', [path.join(targetRoot, 'src')]);

    const warnings = [];
    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: null,
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(files, []);
    assert.deepEqual(warnings, ['Source include could not be read (EACCES): src']);
  });
});

test('collectSourceFiles skips unreadable files with a warning', async (t) => {
  await withTempDir('agentdocmap-open-', async (targetRoot) => {
    await writeReadabilityTarget(targetRoot);
    failFor(t, 'open', 'EPERM', [path.join(targetRoot, 'extra', 'other.js'), path.join(targetRoot, 'src', 'locked.js')]);

    const warnings = [];
    const files = await collectSourceFiles({
      targetRoot,
      jsdocConfig: { source: { include: ['extra/other.js', 'src'] } },
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(files.map((file) => file.relativePath), ['src/ok.js', 'src/sub/nested.js']);
    assert.deepEqual(warnings, [
      'Source file could not be read (EPERM): extra/other.js',
      'Source file could not be read (EPERM): src/locked.js',
    ]);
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
