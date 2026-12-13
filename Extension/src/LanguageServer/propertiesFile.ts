/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as fs from 'fs';
import * as path from 'path';

/**
 * Return the path of c_cpp_properties.json when it exists in the configuration folder.
 * A file watcher can miss a create event, so the in-memory path is not always reliable.
 */
export function findExistingPropertiesFile(configFolder: string): string | undefined {
    const propertiesFile: string = path.join(configFolder, 'c_cpp_properties.json');
    return fs.existsSync(propertiesFile) ? propertiesFile : undefined;
}
