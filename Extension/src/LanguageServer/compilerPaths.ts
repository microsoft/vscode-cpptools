/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

function normalizeCompilerPath(compilerPath: string): string {
    return compilerPath.replace(/\\/g, '/').toLowerCase();
}

/**
 * Return true when the compiler path is already in the list.
 * Windows paths compare without regard to case or slash direction.
 */
export function isCompilerPathInList(paths: readonly string[], compilerPath: string): boolean {
    const target: string = normalizeCompilerPath(compilerPath);
    return paths.some(item => normalizeCompilerPath(item) === target);
}
