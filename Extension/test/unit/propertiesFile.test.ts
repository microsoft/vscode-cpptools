/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { strictEqual } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'mocha';
import { findExistingPropertiesFile } from '../../src/LanguageServer/propertiesFile';

describe('c_cpp_properties.json discovery', () => {
    it('finds an existing file', () => {
        const folder: string = mkdtempSync(join(tmpdir(), 'cpptools-properties-'));
        try {
            const propertiesFile: string = join(folder, 'c_cpp_properties.json');
            writeFileSync(propertiesFile, '{"configurations":[],"version":4}');
            strictEqual(findExistingPropertiesFile(folder), propertiesFile);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it('returns undefined when the file is absent', () => {
        const folder: string = mkdtempSync(join(tmpdir(), 'cpptools-properties-'));
        try {
            strictEqual(findExistingPropertiesFile(folder), undefined);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});
