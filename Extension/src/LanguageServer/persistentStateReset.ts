/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

export interface MementoLike {
    keys(): readonly string[];
    update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * Removes every value stored in the given memento.
 */
export async function resetMemento(memento: MementoLike): Promise<void> {
    for (const key of memento.keys()) {
        await memento.update(key, undefined);
    }
}
