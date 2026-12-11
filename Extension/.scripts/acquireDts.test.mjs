import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';
import { acquireDts } from './acquireDts.mjs';

const stable = 'vscode.d.ts';
const terminal = 'vscode.proposed.terminalDataWriteEvent.d.ts';
const chat = 'vscode.proposed.chatParticipantAdditions.d.ts';

async function fixture(t, config = {}, proposals = ['terminalDataWriteEvent', 'chatParticipantAdditions']) {
    const parent = await realpath(tmpdir());
    const scratch = await mkdtemp(path.join(parent, 'cpptools-dts-test-'));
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
    const cliPath = path.join(scratch, 'fake-dts.cjs');
    const callsPath = path.join(scratch, 'calls.json');
    await mkdir(path.join(root, '.scripts'), { recursive: true });
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'keep'), 'do not remove');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ enabledApiProposals: proposals }));
    await writeFile(cliPath, `
const fs = require('node:fs');
const path = require('node:path');
const config = ${JSON.stringify(config)};
const callsPath = ${JSON.stringify(callsPath)};
if (config.expectedProxy && process.env.HTTPS_PROXY !== config.expectedProxy) {
    throw new Error('Proxy environment was not inherited');
}
const command = process.argv[2];
const calls = fs.existsSync(callsPath) ? JSON.parse(fs.readFileSync(callsPath, 'utf8')) : [];
calls.push(command);
fs.writeFileSync(callsPath, JSON.stringify(calls));
const attempt = calls.filter(value => value === command).length;
const mode = (config[command] || [])[attempt - 1] || 'success';
if (mode === 'hang') {
    setTimeout(() => {}, 60000);
} else if (mode === 'wait-for-interruption') {
    fs.writeFileSync('vscode.d.ts', 'interrupted declaration');
    process.stdout.write('downloader ready\\n');
    process.stdin.resume();
} else if (command === 'main') {
    if (mode === 'empty') {
        fs.writeFileSync('vscode.d.ts', '');
    } else if (mode !== 'missing') {
        fs.writeFileSync('vscode.d.ts', 'new stable declarations');
    }
    if (mode === 'exit-after-write' || mode === 'exit-no-file') {
        console.error('Controlled downloader error');
        process.exitCode = 1;
    }
} else if (command === 'dev') {
    const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    for (const proposal of manifest.enabledApiProposals) {
        const index = proposal.lastIndexOf('@');
        const name = index < 0 ? proposal : proposal.slice(0, index);
        if (name === 'chatParticipantAdditions' && config.optionalHang) {
            setTimeout(() => {}, 60000);
        } else if (name === 'terminalDataWriteEvent' && (mode === 'missing' || mode === 'exit-no-file')) {
            console.error('Failed to get required terminal declaration');
        } else if (name === 'terminalDataWriteEvent' && mode === 'empty') {
            fs.writeFileSync('vscode.proposed.' + name + '.d.ts', '');
        } else if (name !== config.missingProposal) {
            fs.writeFileSync('vscode.proposed.' + name + '.d.ts', 'new ' + name + ' declarations');
        }
    }
    if (mode === 'exit-after-write' || mode === 'exit-no-file') {
        console.error('Controlled downloader error');
        process.exitCode = 1;
    }
} else {
    throw new Error('Unexpected command: ' + command);
}
`);
    const waits = [];
    const warnings = [];
    return {
        root,
        cliPath,
        waits,
        warnings,
        run: (extra = {}) => acquireDts({
            root,
            cliPath,
            delay: async milliseconds => { waits.push(milliseconds); },
            warn: message => { warnings.push(message); },
            ...extra
        }),
        calls: async () => {
            try {
                return JSON.parse(await readFile(callsPath, 'utf8'));
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return [];
                }
                throw error;
            }
        },
        assertNoStaging: async () => {
            assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.vscode-dts-')), []);
            assert.deepEqual((await readdir(path.join(root, '.scripts'))).filter(name => name.startsWith('_vscode-dts-')), []);
        }
    };
}

test('valid cached declarations need no downloader and remove the unused chat proposal', async t => {
    const f = await fixture(t);
    await writeFile(path.join(f.root, stable), 'cached stable');
    await writeFile(path.join(f.root, terminal), 'cached terminal');
    await writeFile(path.join(f.root, chat), 'unused chat');

    await f.run({ cliPath: path.join(f.root, 'does-not-exist') });

    assert.deepEqual(await f.calls(), []);
    assert.equal(await readFile(path.join(f.root, stable), 'utf8'), 'cached stable');
    await assert.rejects(stat(path.join(f.root, chat)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('an unused chat download cannot block successful required declarations', async t => {
    const f = await fixture(t, { optionalHang: true });

    await f.run({ timeoutMs: 1000 });

    assert.deepEqual(await f.calls(), ['main', 'dev']);
    assert.deepEqual(f.waits, []);
    assert.equal(await readFile(path.join(f.root, stable), 'utf8'), 'new stable declarations');
    assert.equal(await readFile(path.join(f.root, terminal), 'utf8'), 'new terminalDataWriteEvent declarations');
    await assert.rejects(stat(path.join(f.root, chat)), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(f.root, 'node_modules', 'keep'), 'utf8'), 'do not remove');
    await f.assertNoStaging();
});

test('the CLI uses the local downloader and preserves its diagnostics and proxy environment', async t => {
    const proxy = 'http://proxy.example.invalid:8080';
    const f = await fixture(t, { dev: ['missing', 'success'], expectedProxy: proxy });
    const cliDirectory = path.join(f.root, 'node_modules', '@vscode', 'dts');
    const script = path.join(f.root, '.scripts', 'acquireDts.mjs');
    await mkdir(cliDirectory, { recursive: true });
    await copyFile(f.cliPath, path.join(cliDirectory, 'index.cjs'));
    await writeFile(path.join(cliDirectory, 'package.json'), JSON.stringify({ main: 'index.cjs' }));
    await copyFile(new URL('./acquireDts.mjs', import.meta.url), script);

    const result = spawnSync(process.execPath, [script], {
        cwd: f.root,
        env: { ...process.env, HTTPS_PROXY: proxy },
        encoding: 'utf8',
        timeout: 15000
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Failed to get required terminal declaration/);
    assert.deepEqual(await f.calls(), ['main', 'dev', 'dev']);
    assert.equal(await readFile(path.join(f.root, terminal), 'utf8'), 'new terminalDataWriteEvent declarations');
    await f.assertNoStaging();
});

test('empty cached declarations trigger acquisition', async t => {
    const f = await fixture(t);
    await writeFile(path.join(f.root, stable), 'cached stable');
    await writeFile(path.join(f.root, terminal), '');

    await f.run();

    assert.deepEqual(await f.calls(), ['main', 'dev']);
    assert.equal(await readFile(path.join(f.root, terminal), 'utf8'), 'new terminalDataWriteEvent declarations');
    await f.assertNoStaging();
});

test('retries a swallowed required-download failure without discarding existing output', async t => {
    const f = await fixture(t, { dev: ['missing', 'success'] });
    await writeFile(path.join(f.root, stable), 'previous stable');

    await f.run();

    assert.deepEqual(await f.calls(), ['main', 'dev', 'dev']);
    assert.deepEqual(f.waits, [1000]);
    assert.match(f.warnings[0], /terminalDataWriteEvent.*attempt 1\/3/i);
    assert.equal(await readFile(path.join(f.root, stable), 'utf8'), 'new stable declarations');
    assert.equal(await readFile(path.join(f.root, terminal), 'utf8'), 'new terminalDataWriteEvent declarations');
    await f.assertNoStaging();
});

test('fails after bounded retries when a required declaration stays missing', async t => {
    const f = await fixture(t, { dev: ['missing', 'empty', 'missing'] });
    await writeFile(path.join(f.root, stable), 'previous stable');
    await writeFile(path.join(f.root, chat), 'unused chat');

    await assert.rejects(f.run(), /terminalDataWriteEvent.*after 3 attempts/i);

    assert.deepEqual(await f.calls(), ['main', 'dev', 'dev', 'dev']);
    assert.deepEqual(f.waits, [1000, 2000]);
    assert.equal(await readFile(path.join(f.root, stable), 'utf8'), 'previous stable');
    await assert.rejects(stat(path.join(f.root, terminal)), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(f.root, chat)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('does not accept an output left by a failed earlier attempt', async t => {
    const f = await fixture(t, { dev: ['exit-after-write', 'missing', 'missing'] });

    await assert.rejects(f.run(), /terminalDataWriteEvent.*after 3 attempts/i);

    assert.deepEqual(await f.calls(), ['main', 'dev', 'dev', 'dev']);
    await assert.rejects(stat(path.join(f.root, stable)), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(f.root, terminal)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('reports a persistent downloader exit instead of proceeding to proposals', async t => {
    const f = await fixture(t, { main: ['exit-after-write', 'exit-after-write', 'exit-after-write'] });

    await assert.rejects(f.run(), /main.*exit.*1.*after 3 attempts/i);

    assert.deepEqual(await f.calls(), ['main', 'main', 'main']);
    assert.deepEqual(f.waits, [1000, 2000]);
    await assert.rejects(stat(path.join(f.root, stable)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('times out a hung downloader and retries only after it has exited', async t => {
    const f = await fixture(t, { main: ['hang', 'success'] });

    await f.run({ timeoutMs: 1000 });

    assert.deepEqual(await f.calls(), ['main', 'main', 'dev']);
    assert.deepEqual(f.waits, [1000]);
    assert.match(f.warnings[0], /timed out.*attempt 1\/3/i);
    await f.assertNoStaging();
});

test('active and interrupted staging survives another acquisition outside scripts', async t => {
    const f = await fixture(t, { main: ['wait-for-interruption'] });
    const moduleUrl = new URL('./acquireDts.mjs', import.meta.url).href;
    const code = `import { acquireDts } from ${JSON.stringify(moduleUrl)}; await acquireDts(${JSON.stringify({ root: f.root, cliPath: f.cliPath })});`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', code], {
        cwd: f.root,
        stdio: ['pipe', 'pipe', 'pipe']
    });
    const finished = once(child, 'close');
    try {
        const [output] = await Promise.race([
            once(child.stdout, 'data', { signal: globalThis.AbortSignal.timeout(10000) }),
            once(child, 'exit').then(([code, signal]) => { throw new Error(`Acquisition exited before the downloader was ready: ${code ?? signal}`); })
        ]);
        assert.match(output.toString(), /downloader ready/);
        const staging = (await readdir(f.root)).filter(name => name.startsWith('.vscode-dts-'));
        assert.equal(staging.length, 1);
        const active = path.join(f.root, staging[0], stable);
        await f.run();
        assert.equal(await readFile(active, 'utf8'), 'interrupted declaration');
        assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('.vscode-dts-')), staging);

        assert.ok(child.kill('SIGKILL'));
        child.stdin.end();
        const [code, signal] = await finished;
        assert.ok(signal === 'SIGKILL' || code !== 0);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
        }
        child.stdin.end();
        await finished;
    }

    const staging = (await readdir(f.root)).filter(name => name.startsWith('.vscode-dts-'));
    assert.equal(staging.length, 1);
    assert.deepEqual((await readdir(path.join(f.root, '.scripts'))).filter(name => name.startsWith('_vscode-dts-')), []);
    const interrupted = path.join(f.root, staging[0], stable);
    assert.equal(await readFile(interrupted, 'utf8'), 'interrupted declaration');

    await rm(path.join(f.root, stable));
    await f.run();

    assert.equal(await readFile(interrupted, 'utf8'), 'interrupted declaration');
    assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('.vscode-dts-')), staging);
    assert.equal(await readFile(path.join(f.root, stable), 'utf8'), 'new stable declarations');
});

test('uses proposal names without version suffixes and omits the unused chat declaration', async t => {
    const proposals = ['terminalDataWriteEvent@1', 'chatParticipantAdditions@2', 'anotherProposal@3'];
    const f = await fixture(t, { optionalHang: true }, proposals);

    await f.run({ timeoutMs: 1000 });

    assert.deepEqual(await f.calls(), ['main', 'dev']);
    assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'package.json'), 'utf8')).enabledApiProposals, proposals);
    assert.equal(await readFile(path.join(f.root, 'vscode.proposed.anotherProposal.d.ts'), 'utf8'), 'new anotherProposal declarations');
    await assert.rejects(stat(path.join(f.root, chat)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('also requires other enabled proposals, including versioned names', async t => {
    const f = await fixture(t, { missingProposal: 'anotherProposal' }, [
        'terminalDataWriteEvent@1', 'chatParticipantAdditions@2', 'anotherProposal'
    ]);

    await assert.rejects(f.run(), /anotherProposal.*after 3 attempts/i);

    assert.deepEqual(await f.calls(), ['main', 'dev', 'dev', 'dev']);
    await assert.rejects(stat(path.join(f.root, stable)), { code: 'ENOENT' });
    await f.assertNoStaging();
});

test('a publishing error cannot turn an incomplete destination into a valid set', async t => {
    const f = await fixture(t);
    await writeFile(path.join(f.root, stable), 'previous stable');
    await mkdir(path.join(f.root, terminal));

    await assert.rejects(f.run());

    assert.equal((await stat(path.join(f.root, terminal))).isDirectory(), true);
    await f.assertNoStaging();
});
