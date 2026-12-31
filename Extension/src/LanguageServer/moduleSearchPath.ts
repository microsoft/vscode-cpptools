/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { getCacheStoragePath } from '../common';
import { moduleSearchPathEnvVar } from './moduleInterfaceCompiler';

/**
 * Module interface file search path support.
 *
 * The IntelliSense engine resolves `import` directives by searching for module
 * interface files for the imported modules. In addition to the mappings and
 * search directories passed through module related compiler arguments (for
 * example, /reference and /ifcSearchDir in MSVC mode), the engine also searches
 * the directory named by the EDG_MODULES_PATH environment variable. That
 * variable is read when each translation unit is compiled, so setting it in
 * the environment of the language server process (which inherits the extension
 * host environment) makes the module files in that directory available for
 * import resolution in every IntelliSense mode, including the gcc and clang
 * modes whose module file formats cannot be produced by the project's own
 * toolchain.
 *
 * The module interface files themselves can be produced with the open-source
 * EDG front end (https://github.com/edgcpp/compiler) using
 * "--module_interface"; see moduleInterfaceCompiler.ts for the extension-side
 * orchestration of that.
 *
 * See https://github.com/microsoft/vscode-cpptools/issues/6302.
 */

/** The environment variable read by the IntelliSense engine. */
export { moduleSearchPathEnvVar };

/**
 * Replace the ${workspaceFolder} variable in the given setting value with the
 * path of the workspace folder.
 */
export function expandWorkspaceFolder(value: string | undefined, workspaceFolderPath: string | undefined): string {
    if (!value) {
        return "";
    }
    // The replacement is inserted through a callback so that it is taken
    // literally: the replacement value would otherwise interpret dollar
    // sequences (e.g. a workspace directory named "$&").
    return workspaceFolderPath ? value.replace(/\$\{workspaceFolder\}/g, () => workspaceFolderPath) : value;
}

/**
 * Resolve the value of the "C_Cpp.intelliSenseModuleSearchPath" setting to an
 * absolute path: the ${workspaceFolder} variable is replaced with
 * workspaceFolderPath and a relative path is resolved against that folder (so
 * that the same directory is used for generation and by the language server,
 * which starts in a different working directory). Returns undefined for a
 * missing, empty, or blank value.
 */
export function resolveModuleSearchPath(moduleSearchPath: string | undefined, workspaceFolderPath: string | undefined): string | undefined {
    if (!moduleSearchPath) {
        return undefined;
    }
    let resolved: string = expandWorkspaceFolder(moduleSearchPath, workspaceFolderPath).trim();
    if (!resolved) {
        return undefined;
    }
    if (!path.isAbsolute(resolved) && workspaceFolderPath) {
        resolved = path.resolve(workspaceFolderPath, resolved);
    }
    return resolved;
}

/**
 * Build the additional environment for the language server process from the
 * "C_Cpp.intelliSenseModuleSearchPath" setting. Returns undefined when the
 * setting is not set, so that the child environment is inherited unchanged.
 */
export function getModuleSearchPathServerEnv(moduleSearchPath: string | undefined, workspaceFolderPath: string | undefined): NodeJS.ProcessEnv | undefined {
    const resolved: string | undefined = resolveModuleSearchPath(moduleSearchPath, workspaceFolderPath);
    if (!resolved) {
        return undefined;
    }
    return { [moduleSearchPathEnvVar]: resolved };
}

/**
 * The root directory of the extension's caches: the cache storage location
 * the extension resolves for itself (getCacheStoragePath in common.ts), so
 * that the generated module interface files follow the platform's
 * conventions and the user's configuration like every other cache of the
 * extension does -- %LocalAppData% on Windows, ~/Library/Caches on macOS,
 * $XDG_CACHE_HOME (or ~/.cache) on Linux -- instead of landing in a
 * directory of their own under the home directory, which may not be
 * writable where the configured cache location is. Falls back to a
 * directory under the home directory when no cache location is configured.
 */
export function getDefaultCacheRoot(): string {
    const cacheStoragePath: string = getCacheStoragePath();
    return cacheStoragePath || path.join(os.homedir(), ".vscode-cpptools");
}

/**
 * A stable per-workspace directory name, so that module interface files
 * generated for different workspaces never collide (module interface files
 * are named after the module, not after the source file).
 */
export function workspaceCacheSubdirName(workspaceFolderPath: string | undefined): string {
    if (!workspaceFolderPath) {
        return "workspace";
    }
    const normalized: string = workspaceFolderPath.replace(/[\\/]+$/, "");
    return crypto.createHash("md5").update(normalized).digest("hex").substring(0, 16);
}

/**
 * The directory in which module interface files for the given workspace are
 * searched (and, when a module interface compiler is configured, generated):
 * the "C_Cpp.intelliSenseModuleSearchPath" setting when set, otherwise a
 * managed subdirectory of the extension's default cache root. Returns
 * undefined when neither is available (no workspace folder and no setting).
 */
export function getModuleFilesTargetDir(moduleSearchPath: string | undefined, workspaceFolderPath: string | undefined): string | undefined {
    const resolved: string | undefined = resolveModuleSearchPath(moduleSearchPath, workspaceFolderPath);
    if (resolved) {
        return resolved;
    }
    if (!workspaceFolderPath) {
        return undefined;
    }
    return path.join(getDefaultCacheRoot(), "moduleFiles", workspaceCacheSubdirName(workspaceFolderPath));
}
