import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const stableDeclaration = 'vscode.d.ts';
const terminalDeclaration = 'vscode.proposed.terminalDataWriteEvent.d.ts';
const unusedChatProposal = 'chatParticipantAdditions';
const unusedChatDeclaration = `vscode.proposed.${unusedChatProposal}.d.ts`;
const maxAttempts = 3;

function proposalName(proposal) {
    const versionIndex = proposal.lastIndexOf('@');
    return versionIndex < 0 ? proposal : proposal.slice(0, versionIndex);
}

function requiredDeclarations(manifest) {
    const proposals = new Set([terminalDeclaration]);
    const enabledProposals = manifest.enabledApiProposals ?? [];
    if (!Array.isArray(enabledProposals)) {
        throw new Error('enabledApiProposals must be an array');
    }
    for (const proposal of enabledProposals) {
        if (typeof proposal !== 'string') {
            throw new Error('enabledApiProposals must contain proposal names');
        }
        const name = proposalName(proposal);
        if (!/^[A-Za-z0-9_-]+$/.test(name)) {
            throw new Error(`Invalid VS Code API proposal name: ${name}`);
        }
        const declaration = `vscode.proposed.${name}.d.ts`;
        if (declaration !== unusedChatDeclaration) {
            proposals.add(declaration);
        }
    }
    return [stableDeclaration, ...proposals];
}

async function missingDeclarations(root, declarations) {
    const missing = [];
    for (const declaration of declarations) {
        try {
            const info = await stat(path.join(root, declaration));
            if (!info.isFile() || info.size === 0) {
                missing.push(declaration);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
            missing.push(declaration);
        }
    }
    return missing;
}

async function download(command, declarations, staging, cliPath, timeoutMs, delay, warn) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        for (const declaration of declarations) {
            await rm(path.join(staging, declaration), { force: true });
        }

        const result = spawnSync(process.execPath, [cliPath, command], {
            cwd: staging,
            stdio: 'inherit',
            timeout: timeoutMs
        });
        if (result.error && result.error.code !== 'ETIMEDOUT') {
            throw new Error(`Could not start the VS Code ${command} declaration downloader: ${result.error.message}`, { cause: result.error });
        }
        const missing = await missingDeclarations(staging, declarations);
        if (!result.error && result.status === 0 && missing.length === 0) {
            return;
        }

        const details = [];
        if (result.error?.code === 'ETIMEDOUT') {
            details.push(`timed out after ${timeoutMs} ms`);
        } else if (result.signal) {
            details.push(`terminated by ${result.signal}`);
        } else if (result.status !== 0) {
            details.push(`exit ${result.status}`);
        }
        if (missing.length > 0) {
            details.push(`missing or empty: ${missing.join(', ')}`);
        }
        const description = `VS Code ${command} declaration acquisition failed: ${details.join('; ')}`;
        if (attempt === maxAttempts) {
            throw new Error(`${description} after ${attempt} attempts`);
        }
        const delayMs = 1000 * 2 ** (attempt - 1);
        warn(`${description} (attempt ${attempt}/${maxAttempts}). Retrying in ${delayMs} ms.`);
        await delay(delayMs);
    }
}

export async function acquireDts({ root, cliPath, timeoutMs = 60000, delay = sleep, warn = console.warn }) {
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const declarations = requiredDeclarations(manifest);
    await rm(path.join(root, unusedChatDeclaration), { force: true });
    const missing = await missingDeclarations(root, declarations);
    if (missing.length === 0) {
        return;
    }

    if (!cliPath) {
        try {
            cliPath = require.resolve('@vscode/dts');
        } catch (error) {
            throw new Error('The local @vscode/dts package is missing; install the locked dependencies before preparing declarations.', { cause: error });
        }
    }

    const staging = await mkdtemp(path.join(root, '.scripts', '_vscode-dts-'));
    let failure;
    let cleanupError;
    try {
        // The chat proposal is enabled at runtime but its downloaded declaration is deliberately unused.
        manifest.enabledApiProposals = (manifest.enabledApiProposals ?? []).filter(proposal => proposalName(proposal) !== unusedChatProposal);
        await writeFile(path.join(staging, 'package.json'), JSON.stringify(manifest));
        await symlink(path.join(root, 'node_modules'), path.join(staging, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
        await download('main', [stableDeclaration], staging, cliPath, timeoutMs, delay, warn);
        await download('dev', declarations.slice(1), staging, cliPath, timeoutMs, delay, warn);

        // Publish an initially missing declaration last, so an interrupted copy cannot look complete.
        const last = missing[missing.length - 1];
        for (const declaration of [...declarations.filter(value => value !== last), last]) {
            await rename(path.join(staging, declaration), path.join(root, declaration));
        }
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        try {
            await rm(staging, { recursive: true, force: true });
        } catch (error) {
            if (!failure) {
                cleanupError = error;
            } else {
                warn(`Could not remove declaration staging directory ${staging}: ${error.message}`);
            }
        }
    }
    if (cleanupError) {
        throw cleanupError;
    }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    acquireDts({ root }).catch(error => {
        console.error(`VS Code API declaration preparation failed: ${error.message}`);
        process.exitCode = 1;
    });
}
