/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

/**
 * Properties that the extension adds to a configuration for its own use.
 * They must be removed before c_cpp_properties.json is written.
 */
export const internalConfigurationProperties = [
    'compilerPathInCppPropertiesJson',
    'compileCommandsInCppPropertiesJson',
    'configurationProviderInCppPropertiesJson'
] as const;

export type InternalConfigurationProperties = Partial<Record<typeof internalConfigurationProperties[number], unknown>>;

/**
 * Remove internal properties from a configuration and return the removed values.
 * Restore them with restoreInternalConfigurationProperties after the configuration is written.
 */
export function removeInternalConfigurationProperties(configuration: object): InternalConfigurationProperties {
    const saved: InternalConfigurationProperties = {};
    const record: Record<string, unknown> = configuration as Record<string, unknown>;
    for (const key of internalConfigurationProperties) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            saved[key] = record[key];
            delete record[key];
        }
    }
    return saved;
}

export function restoreInternalConfigurationProperties(configuration: object, saved: InternalConfigurationProperties): void {
    const record: Record<string, unknown> = configuration as Record<string, unknown>;
    for (const key of internalConfigurationProperties) {
        if (Object.prototype.hasOwnProperty.call(saved, key)) {
            record[key] = saved[key];
        }
    }
}
