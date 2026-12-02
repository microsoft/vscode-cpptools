/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { deepStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'mocha';
import { getModuleSearchPathServerEnv, moduleSearchPathEnvVar, resolveModuleSearchPath } from '../../src/LanguageServer/moduleSearchPath';

describe('module search path env', () => {
    it('undefined setting yields undefined env', () => {
        strictEqual(getModuleSearchPathServerEnv(undefined, "/project"), undefined);
        strictEqual(getModuleSearchPathServerEnv(undefined, undefined), undefined);
    });

    it('empty and blank values yield undefined env', () => {
        strictEqual(getModuleSearchPathServerEnv("", "/project"), undefined);
        strictEqual(getModuleSearchPathServerEnv("   ", "/project"), undefined);
    });

    it('absolute path is passed through unchanged', () => {
        const env: NodeJS.ProcessEnv | undefined = getModuleSearchPathServerEnv("/modules/ifc", "/project");
        deepStrictEqual(env, { [moduleSearchPathEnvVar]: "/modules/ifc" });
    });

    it('workspaceFolder variable is resolved', () => {
        strictEqual(resolveModuleSearchPath("${workspaceFolder}/build/ifc", "/project"), "/project/build/ifc");
        strictEqual(resolveModuleSearchPath("prefix ${workspaceFolder} middle ${workspaceFolder}", "/project"), "prefix /project middle /project");
    });

    it('workspaceFolder variable is kept when no folder is given', () => {
        strictEqual(resolveModuleSearchPath("${workspaceFolder}/build/ifc", undefined), "${workspaceFolder}/build/ifc");
    });

    it('value is trimmed before use', () => {
        const env: NodeJS.ProcessEnv | undefined = getModuleSearchPathServerEnv("  /modules/ifc  ", "/project");
        deepStrictEqual(env, { [moduleSearchPathEnvVar]: "/modules/ifc" });
    });

    it('env var name is EDG_MODULES_PATH', () => {
        strictEqual(moduleSearchPathEnvVar, "EDG_MODULES_PATH");
    });
});
