/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { afterEach, beforeEach, describe, it } from 'mocha';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Uri } from 'vscode';
import type { Configuration, CppProperties as CppPropertiesType } from '../../src/LanguageServer/configurations';
import proxyquire = require('proxyquire');

class VSCodeEventEmitter<T> {
    private readonly emitter = new EventEmitter();
    public readonly event = (listener: (e: T) => unknown) => {
        this.emitter.on('event', listener);
        return { dispose: () => this.emitter.off('event', listener) };
    };
    public fire(e: T): void { this.emitter.emit('event', e); }
    public dispose(): void { this.emitter.removeAllListeners(); }
}

const disposable = { dispose: () => { } };
const vscode = {
    Disposable: { from: () => disposable },
    EventEmitter: VSCodeEventEmitter,
    extensions: { getExtension: () => ({ packageJSON: {} }) },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    languages: { createDiagnosticCollection: () => ({ ...disposable, clear: () => { } }) },
    window: { showErrorMessage: () => { }, showWarningMessage: () => { } },
    workspace: { textDocuments: [] }
};

// Stands in for the webview. Like the real panel, it edits a copy of the configuration it was given.
class SettingsPanel {
    public selectedConfigIndex = 0;
    public values: Configuration = { name: '' };
    public getLastValuesFromConfigUI(): Configuration { return this.values; }
    public updateConfigUI(_names: string[], configuration: Configuration): void {
        this.values = JSON.parse(JSON.stringify(configuration));
    }
    public updateErrors(): void { }
}

class CppSettings {
    public readonly defaultCompilerPath = null;
    public readonly defaultCStandard = '';
    public readonly defaultCppStandard = '';
    public readonly defaultIntelliSenseMode = '';
    public readonly defaultRecursiveIncludesPriority = '';
    public readonly defaultRecursiveIncludesOrder = '';
}

const load = proxyquire.noCallThru();
const common: typeof import('../../src/common') = load('../../src/common', {
    vscode,
    'vscode-languageclient': {},
    'vscode-tas-client': {},
    './logger': {},
    './platform': {},
    './telemetry': {}
});
const { CppProperties }: typeof import('../../src/LanguageServer/configurations') = load('../../src/LanguageServer/configurations', {
    vscode,
    '../common': common,
    '../logger': { getOutputChannelLogger: () => ({ appendLineAtLevel: () => { } }) },
    '../telemetry': {},
    './client': {},
    './customProviders': { getCustomConfigProviders: () => ({ checkId: (id?: string) => id, size: 0 }) },
    './persistentState': {},
    './settings': { CppSettings },
    './settingsPanel': { SettingsPanel },
    './ui': { ConfigurationType: {}, getUI: () => ({ ShowConfigureIntelliSenseButton: async () => { } }) },
    './utils': { Deferral: class { public cancel(): void { } } }
});

describe('c_cpp_properties.json', () => {
    let folder: string;
    let file: string;

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), 'cpptools-configurations-'));
        mkdirSync(join(folder, '.vscode'));
        file = join(folder, '.vscode', 'c_cpp_properties.json');
    });

    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('does not write internal fields when a configuration is edited in the settings UI', async () => {
        const original = (name: string) => ({
            name,
            compilerPath: join(folder, 'gcc'),
            compileCommands: [join(folder, 'compile_commands.json')],
            configurationProvider: 'ms-vscode.cmake-tools'
        });
        writeFileSync(file, JSON.stringify({ configurations: [original('First'), original('Second')], version: 4 }));

        const client: any = { addTrustedCompiler: async () => { } };
        const properties: CppPropertiesType = new CppProperties(client, { fsPath: folder } as Uri);
        const internals = properties as any;
        const changed = new EventEmitter();
        properties.ConfigurationsChanged(() => changed.emit('changed'));
        const panel: SettingsPanel = internals.settingsPanel = new SettingsPanel();
        internals.propertiesFile = { fsPath: file };

        try {
            let processed = once(changed, 'changed');
            properties.handleConfigurationChange();
            await processed;

            // Select a configuration that has already been processed, and then edit it.
            panel.selectedConfigIndex = 1;
            await internals.onConfigSelectionChanged();
            ok(panel.values.compilerPathInCppPropertiesJson, 'The panel should hold a processed configuration');
            panel.values.compilerArgs = ['xx'];

            processed = once(changed, 'changed');
            await internals.saveConfigurationUI();
            await processed;

            const written = JSON.parse(readFileSync(file, 'utf8')).configurations;
            strictEqual(written.length, 2);
            for (const configuration of written) {
                deepStrictEqual(Object.keys(configuration).filter(key => /InCppPropertiesJson$|IsExplicit$/.test(key)), []);
            }
            deepStrictEqual(written[1].compilerArgs, ['xx'], 'The edit should be written');
            for (const [key, value] of Object.entries(original('Second'))) {
                deepStrictEqual(written[1][key], value, `${key} should be kept`);
            }

            // The language client still reads these from memory.
            const inMemory: Configuration[] = JSON.parse(JSON.stringify(properties.Configurations));
            strictEqual(inMemory.length, 2);
            for (const configuration of inMemory) {
                strictEqual(configuration.compilerPathInCppPropertiesJson, join(folder, 'gcc'));
                deepStrictEqual(configuration.compileCommandsInCppPropertiesJson, [join(folder, 'compile_commands.json')]);
                strictEqual(configuration.configurationProviderInCppPropertiesJson, 'ms-vscode.cmake-tools');
            }
        } finally {
            properties.dispose();
        }
    });
});
