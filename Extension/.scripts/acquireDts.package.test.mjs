import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import vsce from '@vscode/vsce';

test('legacy declaration staging is excluded from lint', async () => {
    const { ESLint } = await import('eslint');
    const root = fileURLToPath(new URL('../', import.meta.url));
    const eslint = new ESLint({ cwd: root });
    assert.equal(await eslint.isPathIgnored(path.join(root, '.scripts', '_vscode-dts-interrupted', 'vscode.d.ts')), true);
    assert.equal(await eslint.isPathIgnored(path.join(root, '.scripts', 'acquireDts.mjs')), false);
});

test('temporary declaration staging is excluded from Git and VSIX files', async t => {
    const parent = await realpath(tmpdir());
    const scratch = await mkdtemp(path.join(parent, 'cpptools-dts-package-test-'));
    const identity = await lstat(scratch);
    t.after(async () => {
        const current = await lstat(scratch);
        assert.equal(await realpath(scratch), scratch);
        assert.equal(path.dirname(scratch), parent);
        assert.equal(current.dev, identity.dev);
        assert.equal(current.ino, identity.ino);
        assert.ok(current.isDirectory() && !current.isSymbolicLink());
        await rm(scratch, { recursive: true });
    });

    const root = path.join(scratch, 'Extension');
    const staging = path.join(root, '.vscode-dts-interrupted');
    const template = path.join(scratch, 'git-template');
    await mkdir(path.join(staging, 'nested'), { recursive: true });
    await mkdir(path.join(root, 'node_modules'));
    await mkdir(template);
    await copyFile(new URL('../.gitignore', import.meta.url), path.join(root, '.gitignore'));
    await copyFile(new URL('../.vscodeignore', import.meta.url), path.join(root, '.vscodeignore'));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'declaration-staging-test',
        version: '0.0.1',
        publisher: 'example',
        engines: { vscode: '^1.85.0' }
    }));
    await writeFile(path.join(root, 'ordinary.txt'), 'included');
    await writeFile(path.join(staging, 'package.json'), '{}');
    await writeFile(path.join(staging, 'nested', 'generated.txt'), 'excluded');
    await symlink(path.join(root, 'node_modules'), path.join(staging, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(scratch, 'gitconfig') };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_COMMON_DIR;
    const init = spawnSync('git', ['init', '-q', `--template=${template}`, root], { env, encoding: 'utf8' });
    assert.ifError(init.error);
    assert.equal(init.status, 0, init.stderr);
    const paths = ['.vscode-dts-interrupted/package.json', '.vscode-dts-interrupted/nested/generated.txt'];
    const ignored = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '--', ...paths], { env, encoding: 'utf8' });
    assert.ifError(ignored.error);
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.deepEqual(ignored.stdout.trim().split(/\r?\n/).sort(), paths.sort());

    const files = await vsce.listFiles({ cwd: root, packageManager: vsce.PackageManager.None });
    assert.ok(files.includes('package.json'));
    assert.ok(files.includes('ordinary.txt'));
    assert.equal(files.some(file => file.startsWith('.vscode-dts-interrupted/')), false);
});
