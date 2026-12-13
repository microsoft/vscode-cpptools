/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { strictEqual } from 'node:assert';
import { isCompilerPathInList } from '../../src/LanguageServer/compilerPaths';

describe('IntelliSense configuration compiler list', () => {
    it('finds an exact path', () => {
        strictEqual(isCompilerPathInList(['/usr/bin/g++', '/usr/bin/clang++'], '/usr/bin/g++'), true);
    });

    it('ignores slash direction and case on Windows paths', () => {
        strictEqual(isCompilerPathInList(['C:\\MinGW\\bin\\g++.exe'], 'c:/mingw/bin/g++.exe'), true);
    });

    it('returns false when the path is not in the list', () => {
        strictEqual(isCompilerPathInList(['/usr/bin/g++'], '/opt/toolchain/bin/g++'), false);
    });

    it('does not match a label or a different file name', () => {
        strictEqual(isCompilerPathInList(['compilers', '/usr/bin/gcc'], '/usr/bin/g++'), false);
    });
});
