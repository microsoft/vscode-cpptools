/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { strictEqual } from 'node:assert';
import { isMissingDebugContext } from '../../src/Debugger/debugContext';

describe('Debug context without a folder', () => {
    it('reports a missing context when there is no folder, no workspace folder and no C/C++ editor', () => {
        strictEqual(isMissingDebugContext(false, false, false), true);
    });

    it('allows single-file debugging when a C/C++ editor is active', () => {
        strictEqual(isMissingDebugContext(false, false, true), false);
    });

    it('allows configurations from the workspace or user level when folder settings exist', () => {
        strictEqual(isMissingDebugContext(false, true, false), false);
        strictEqual(isMissingDebugContext(true, false, false), false);
    });
});
