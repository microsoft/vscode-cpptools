/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { strictEqual } from 'node:assert';
import { resetMemento } from '../../src/LanguageServer/persistentStateReset';

class FakeMemento {
    public readonly data = new Map<string, unknown>([
        ['telemetry.enabled', true],
        ['intelliSenseCacheSize', 5120],
        ['workspace.folder', '/tmp/project']
    ]);

    public keys(): readonly string[] {
        return [...this.data.keys()];
    }

    public async update(key: string, value: unknown): Promise<void> {
        if (value === undefined) {
            this.data.delete(key);
        } else {
            this.data.set(key, value);
        }
    }
}

describe('Reset persistent state', () => {
    it('clears every key in the memento', async () => {
        const memento = new FakeMemento();
        await resetMemento(memento);
        strictEqual(memento.data.size, 0);
    });

    it('handles an already empty memento', async () => {
        const memento = new FakeMemento();
        await resetMemento(memento);
        await resetMemento(memento);
        strictEqual(memento.data.size, 0);
    });
});
