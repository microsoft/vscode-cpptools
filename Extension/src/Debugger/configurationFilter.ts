/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

export interface DebugConfigurationIdentity {
    name?: string;
    type?: string;
}

/**
 * Returns true when a named debug configuration belongs to the requested debugger type.
 * A missing type keeps every named configuration.
 */
export function isConfigurationForType(config: DebugConfigurationIdentity, type?: string): boolean {
    return !!config.name && (!type || config.type === type);
}
