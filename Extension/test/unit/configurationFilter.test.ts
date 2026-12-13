/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { isConfigurationForType } from '../../src/Debugger/configurationFilter';

const cppdbgLaunch = { name: 'cppdbg launch', type: 'cppdbg', request: 'launch' };
const cppvsdbgLaunch = { name: 'cppvsdbg launch', type: 'cppvsdbg', request: 'launch' };
const cppdbgAttach = { name: 'cppdbg attach', type: 'cppdbg', request: 'attach' };
const cppvsdbgAttach = { name: 'cppvsdbg attach', type: 'cppvsdbg', request: 'attach' };
const configurations = [cppdbgLaunch, cppvsdbgLaunch, cppdbgAttach, cppvsdbgAttach];

describe('Debug configuration type filter', () => {
    it('keeps attach configurations of the requested type', () => {
        deepStrictEqual(configurations.filter(config => isConfigurationForType(config, 'cppdbg')),
            [cppdbgLaunch, cppdbgAttach]);
        deepStrictEqual(configurations.filter(config => isConfigurationForType(config, 'cppvsdbg')),
            [cppvsdbgLaunch, cppvsdbgAttach]);
    });

    it('does not return attach configurations of the other type', () => {
        strictEqual(isConfigurationForType(cppvsdbgAttach, 'cppdbg'), false);
        strictEqual(isConfigurationForType(cppdbgAttach, 'cppvsdbg'), false);
    });

    it('keeps every named configuration when no type is requested', () => {
        deepStrictEqual(configurations.filter(config => isConfigurationForType(config)), configurations);
    });

    it('drops configurations without a name', () => {
        strictEqual(isConfigurationForType({ type: 'cppdbg' }, 'cppdbg'), false);
        strictEqual(isConfigurationForType({ name: '', type: 'cppdbg' }, 'cppdbg'), false);
    });
});
