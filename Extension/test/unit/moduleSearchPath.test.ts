/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { deepStrictEqual, strictEqual } from 'node:assert';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'mocha';
import proxyquire = require('proxyquire');

// The extension's cache storage location, as common.ts resolves it for the
// platform: the module under test takes its default cache root from there.
let cacheStoragePath: string = "";

const load = proxyquire.noCallThru();
const {
    expandWorkspaceFolder,
    getDefaultCacheRoot,
    getModuleFilesTargetDir,
    getModuleSearchPathServerEnv,
    moduleSearchPathEnvVar,
    resolveModuleSearchPath,
    workspaceCacheSubdirName
}: typeof import('../../src/LanguageServer/moduleSearchPath') = load('../../src/LanguageServer/moduleSearchPath', {
    '../common': { getCacheStoragePath: (): string => cacheStoragePath }
});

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
        strictEqual(expandWorkspaceFolder("prefix ${workspaceFolder} middle ${workspaceFolder}", "/project"), "prefix /project middle /project");
    });

    it('workspace folder paths with dollar sequences are inserted literally', () => {
        // A replacement value would otherwise be interpreted for dollar
        // sequences (e.g. "$&"), leaving the variable unexpanded.
        strictEqual(expandWorkspaceFolder("${workspaceFolder}/include", "/tmp/$&"), "/tmp/$&/include");
        strictEqual(expandWorkspaceFolder("${workspaceFolder}", "$`$'$1"), "$`$'$1");
    });

    it('workspaceFolder variable is kept when no folder is given', () => {
        strictEqual(expandWorkspaceFolder("${workspaceFolder}/build/ifc", undefined), "${workspaceFolder}/build/ifc");
    });

    it('value is trimmed before use', () => {
        const env: NodeJS.ProcessEnv | undefined = getModuleSearchPathServerEnv("  /modules/ifc  ", "/project");
        deepStrictEqual(env, { [moduleSearchPathEnvVar]: "/modules/ifc" });
    });

    it('relative paths are resolved against the workspace folder', () => {
        const resolved: string | undefined = resolveModuleSearchPath("build/ifc", "/project");
        strictEqual(path.isAbsolute(resolved ?? ""), true);
        strictEqual((resolved ?? "").replace(/\\/g, "/").endsWith("project/build/ifc"), true);
        if (process.platform === "win32") {
            // The Windows path separator resolution only applies on Windows.
            const windowsStyle: string | undefined = resolveModuleSearchPath(".\\ifc", "C:\\project");
            strictEqual((windowsStyle ?? "").replace(/\\/g, "/"), "C:/project/ifc");
        }
    });

    it('relative path without a workspace folder stays relative', () => {
        strictEqual(resolveModuleSearchPath("build/ifc", undefined), "build/ifc");
    });

    it('env var name is EDG_MODULES_PATH', () => {
        strictEqual(moduleSearchPathEnvVar, "EDG_MODULES_PATH");
    });
});

describe('module files target directory', () => {
    it('the search path setting takes precedence', () => {
        strictEqual(getModuleFilesTargetDir("/modules/ifc", "/project"), "/modules/ifc");
    });

    it('the search path setting resolves the workspaceFolder variable', () => {
        strictEqual(getModuleFilesTargetDir("${workspaceFolder}/build/ifc", "/project"), "/project/build/ifc");
    });

    it('a relative search path setting resolves against the workspace folder', () => {
        const targetDir: string | undefined = getModuleFilesTargetDir("build/ifc", "/project");
        strictEqual(path.isAbsolute(targetDir ?? ""), true);
        strictEqual((targetDir ?? "").replace(/\\/g, "/").endsWith("project/build/ifc"), true);
    });

    it('without the setting, a per-workspace cache directory is used', () => {
        cacheStoragePath = path.join(path.parse(process.cwd()).root, "cache", "vscode-cpptools");
        const targetDir: string | undefined = getModuleFilesTargetDir(undefined, "/project");
        if (targetDir) { // undefined only without a workspace folder
            strictEqual(targetDir, path.join(cacheStoragePath, "moduleFiles", workspaceCacheSubdirName("/project")));
        } else {
            throw new Error("expected a target directory");
        }
    });

    it('without a setting and without a workspace folder there is no target directory', () => {
        strictEqual(getModuleFilesTargetDir(undefined, undefined), undefined);
    });

    it('workspace cache subdirectory names are stable and distinct', () => {
        strictEqual(workspaceCacheSubdirName("/project"), workspaceCacheSubdirName("/project/"));
        if (workspaceCacheSubdirName("/project") !== workspaceCacheSubdirName("/other")) {
            // Distinct folders must map to distinct directories.
        } else {
            throw new Error("expected distinct cache subdirectory names");
        }
    });

    it('the default cache root is the extension\'s cache storage location', () => {
        // The platform's conventions and the user's configuration apply to
        // the generated module interface files as to every other cache of
        // the extension ($XDG_CACHE_HOME on Linux, ~/Library/Caches on
        // macOS, %LocalAppData% on Windows), not a directory of their own
        // under the home directory.
        cacheStoragePath = path.join(path.parse(process.cwd()).root, "cache", "vscode-cpptools");
        strictEqual(getDefaultCacheRoot(), cacheStoragePath);
    });

    it('without a configured cache location, the default cache root lies in the home directory', () => {
        cacheStoragePath = "";
        strictEqual(getDefaultCacheRoot(), path.join(os.homedir(), ".vscode-cpptools"));
    });

    it('the default cache root ends with the extension cache directory', () => {
        cacheStoragePath = path.join(path.parse(process.cwd()).root, "cache", "vscode-cpptools");
        strictEqual(getDefaultCacheRoot().endsWith("vscode-cpptools"), true);
        cacheStoragePath = "";
        strictEqual(getDefaultCacheRoot().endsWith("vscode-cpptools"), true);
    });
});
