/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

/**
 * Return true when there is no folder and no C/C++ file to build or debug.
 * In that case, F5 must report an error instead of asking VS Code to open settings.json.
 */
export function isMissingDebugContext(hasFolder: boolean, hasWorkspaceFolders: boolean, hasCppEditor: boolean): boolean {
    return !hasFolder && !hasWorkspaceFolders && !hasCppEditor;
}
