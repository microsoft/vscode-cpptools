/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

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
 * See https://github.com/microsoft/vscode-cpptools/issues/6302.
 */

/** The environment variable read by the IntelliSense engine. */
export const moduleSearchPathEnvVar: string = "EDG_MODULES_PATH";

/**
 * Resolve the value of the "C_Cpp.intelliSenseModuleSearchPath" setting. The
 * ${workspaceFolder} variable is replaced with workspaceFolderPath. Returns
 * undefined for a missing, empty, or blank value.
 */
export function resolveModuleSearchPath(moduleSearchPath: string | undefined, workspaceFolderPath: string | undefined): string | undefined {
    if (!moduleSearchPath) {
        return undefined;
    }
    let resolved: string = moduleSearchPath;
    if (workspaceFolderPath) {
        resolved = resolved.replace(/\$\{workspaceFolder\}/g, workspaceFolderPath);
    }
    resolved = resolved.trim();
    return resolved ? resolved : undefined;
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
