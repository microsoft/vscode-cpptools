/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { strictEqual } from 'node:assert';
import proxyquire = require('proxyquire');

interface FakeQuickPick {
    selectedItems: { id?: string; label: string }[];
    onDidAccept(handler: () => void): void;
    onDidHide(handler: () => void): void;
    onDidTriggerButton(): void;
    dispose(): void;
    show(): void;
}

function createHarness(): { quickPick: FakeQuickPick; hide(): void; accept(): void } {
    let onHide: (() => void) | undefined;
    let onAccept: (() => void) | undefined;
    const quickPick: FakeQuickPick = {
        selectedItems: [],
        onDidAccept: handler => { onAccept = handler; },
        onDidHide: handler => { onHide = handler; },
        onDidTriggerButton: () => undefined,
        dispose: () => undefined,
        show: () => undefined
    };
    return {
        quickPick,
        hide: () => onHide?.(),
        accept: () => onAccept?.()
    };
}

function loadShowQuickPick(quickPick: FakeQuickPick): typeof import('../../src/Debugger/attachQuickPick')['showQuickPick'] {
    const attachQuickPick: typeof import('../../src/Debugger/attachQuickPick') = proxyquire.noCallThru()(
        '../../src/Debugger/attachQuickPick', {
            vscode: { window: { createQuickPick: () => quickPick } },
            'vscode-nls': {
                MessageFormat: { bundle: 1 },
                BundleFormat: { standalone: 2 },
                config: () => () => undefined,
                loadMessageBundle: () => (_key: string, message: string) => message
            },
            '../common': {}
        });
    return attachQuickPick.showQuickPick;
}

async function startPick(): Promise<{ harness: ReturnType<typeof createHarness>; result: Promise<string | undefined> }> {
    const harness = createHarness();
    const result: Promise<string | undefined> = loadShowQuickPick(harness.quickPick)(async () => [{ id: '1', label: 'app' }]);
    // Let the process list load and the quick pick handlers register.
    await new Promise(resolve => setTimeout(resolve, 0));
    return { harness, result };
}

describe('Attach process picker cancel', () => {
    it('resolves undefined when the user dismisses the picker', async () => {
        const pick = await startPick();
        pick.harness.hide();
        strictEqual(await pick.result, undefined);
    });

    it('resolves the selected process id', async () => {
        const pick = await startPick();
        pick.harness.quickPick.selectedItems = [{ id: '42', label: 'app' }];
        pick.harness.accept();
        strictEqual(await pick.result, '42');
    });

    it('resolves undefined when accepted without a selection', async () => {
        const pick = await startPick();
        pick.harness.accept();
        strictEqual(await pick.result, undefined);
    });
});
