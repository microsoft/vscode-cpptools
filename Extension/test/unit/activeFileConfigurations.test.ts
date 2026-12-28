/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { it } from 'mocha';
import { deepStrictEqual } from 'node:assert';
import type { TextEditor } from 'vscode';
import type { ConfigMenu, DebuggerType } from '../../src/Debugger/configurations';
import proxyquire = require('proxyquire');

it('offers only matching launches in the active file pickers with both Windows debuggers', async () => {
    const load = proxyquire.noCallThru();
    const configurations: typeof import('../../src/Debugger/configurations') = load('../../src/Debugger/configurations', {
        vscode: {}, '../LanguageServer/extension': {}
    });
    const { ConfigSource, DebuggerType } = configurations;
    const attach = { name: 'Attach', type: 'cppdbg', request: 'attach' };
    const launch = { name: 'Build', type: 'cppdbg', request: 'launch' };
    const inspect = () => ({
        workspaceFolderValue: [{ ...attach }, { ...launch }, { ...launch, type: 'cppvsdbg' }],
        workspaceValue: [{ ...attach }, { ...launch, name: 'Workspace' }],
        globalValue: [{ ...launch, name: 'User' }, { ...attach, type: 'cppvsdbg' }]
    });
    const menus: string[][] = [];
    const { DebugConfigurationProvider }: typeof import('../../src/Debugger/configurationProvider') = load('../../src/Debugger/configurationProvider', {
        os: { platform: () => 'win32' },
        vscode: {
            workspace: { getWorkspaceFolder: () => ({}), getConfiguration: () => ({ inspect }) },
            window: {
                showQuickPick: (items: ConfigMenu[]) => {
                    menus.push(items.map(item => `${item.configuration.type}:${item.label}`));
                }
            }
        },
        './configurations': configurations,
        '../common': { isCppOrCFile: () => true },
        '../platform': { PlatformInformation: { GetPlatformInformation: async () => ({}) } },
        '../LanguageServer/cppBuildTaskProvider': { cppBuildTaskProvider: { getJsonTasks: async () => [] } },
        '../telemetry': { logDebuggerEvent: () => undefined },
        '../constants': {}, '../expand': {}, '../LanguageServer/devcmd': {}, '../LanguageServer/extension': {},
        '../LanguageServer/settings': {}, '../logger': {}, '../SSH/commands': {}, './attachQuickPick': {},
        './attachToProcess': {}, './nativeAttach': {}, './ParsedEnvironmentFile': {}, './utils': {}
    });
    const provider = new DebugConfigurationProvider({
        getInitialConfigurations: type => [{ type, request: 'launch', name: '(gdb) Launch' }],
        getConfigurationSnippets: () => []
    }, DebuggerType.cppdbg);

    // The Run and Debug picker should keep saved attachments for the selected debugger.
    const attachments = async (type: DebuggerType) => {
        const configs = await provider.provideDebugConfigurationsForType(type);
        return configs.filter(config => config.request === 'attach').map(config => config.configSource);
    };
    deepStrictEqual(await attachments(DebuggerType.cppdbg), [ConfigSource.workspaceFolder, ConfigSource.workspace]);
    deepStrictEqual(await attachments(DebuggerType.cppvsdbg), [ConfigSource.global]);

    const editor = { document: {} } as TextEditor;
    await provider.addDebugConfiguration(editor);
    await provider.buildAndDebug(editor);
    deepStrictEqual(menus, [
        ['cppdbg:Build', 'cppvsdbg:Build'],
        ['cppdbg:Build', 'cppdbg:Workspace', 'cppdbg:User', 'cppvsdbg:Build']
    ]);
});
