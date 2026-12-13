/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { deepStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'mocha';
import {
    internalConfigurationProperties,
    removeInternalConfigurationProperties,
    restoreInternalConfigurationProperties
} from '../../src/LanguageServer/internalConfigurationProperties';

describe('c_cpp_properties.json internal properties', () => {
    it('are not written and are restored afterwards', () => {
        const configuration = {
            name: 'Win32',
            compilerPath: 'cl.exe',
            compilerPathInCppPropertiesJson: 'cl.exe',
            compileCommandsInCppPropertiesJson: ['build/compile_commands.json'],
            configurationProviderInCppPropertiesJson: 'ms-vscode.cmake-tools'
        };

        const saved = removeInternalConfigurationProperties(configuration);
        const written: string = JSON.stringify(configuration);
        for (const key of internalConfigurationProperties) {
            strictEqual(written.includes(key), false, `${key} must not be written to c_cpp_properties.json`);
        }
        strictEqual(written, JSON.stringify({ name: 'Win32', compilerPath: 'cl.exe' }));

        restoreInternalConfigurationProperties(configuration, saved);
        deepStrictEqual(configuration, {
            name: 'Win32',
            compilerPath: 'cl.exe',
            compilerPathInCppPropertiesJson: 'cl.exe',
            compileCommandsInCppPropertiesJson: ['build/compile_commands.json'],
            configurationProviderInCppPropertiesJson: 'ms-vscode.cmake-tools'
        });
    });

    it('does not add properties that were absent', () => {
        const configuration = { name: 'Linux', compilerPath: '/usr/bin/g++' };
        const saved = removeInternalConfigurationProperties(configuration);
        restoreInternalConfigurationProperties(configuration, saved);
        deepStrictEqual(configuration, { name: 'Linux', compilerPath: '/usr/bin/g++' });
    });

    it('keeps unrelated properties', () => {
        const configuration: Record<string, unknown> = {
            name: 'Mac',
            compilerPathInCppPropertiesJson: null,
            includePath: ['${workspaceFolder}/**']
        };
        removeInternalConfigurationProperties(configuration);
        deepStrictEqual(configuration, { name: 'Mac', includePath: ['${workspaceFolder}/**'] });
    });
});
