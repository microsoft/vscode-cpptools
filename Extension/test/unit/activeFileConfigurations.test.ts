/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { it } from 'mocha';
import { deepStrictEqual } from 'node:assert';
import type { TextEditor } from 'vscode';
import type { ConfigMenu, DebuggerType } from '../../src/Debugger/configurations';
import proxyquire = require('proxyquire');

function setup(inspect: () => object, showQuickPick: (items: ConfigMenu[]) => ConfigMenu | undefined) {
    const load = proxyquire.noCallThru();
    const configurations: typeof import('../../src/Debugger/configurations') = load('../../src/Debugger/configurations', {
        vscode: {}, '../LanguageServer/extension': {}
    });
    const { ConfigSource, DebuggerType } = configurations;
    const editor = { document: { languageId: 'cpp' } } as TextEditor;
    const { DebugConfigurationProvider }: typeof import('../../src/Debugger/configurationProvider') = load('../../src/Debugger/configurationProvider', {
        os: { platform: () => 'win32' },
        vscode: {
            workspace: { getWorkspaceFolder: () => ({}), getConfiguration: () => ({ inspect }) },
            window: { activeTextEditor: editor, showQuickPick }
        },
        './configurations': configurations,
        '../common': { isCppOrCFile: () => true, isHeaderFile: () => false, isCppFile: () => true, isCFile: () => false },
        '../platform': { PlatformInformation: { GetPlatformInformation: async () => ({}) } },
        '../LanguageServer/cppBuildTaskProvider': { cppBuildTaskProvider: { getJsonTasks: async () => [], getTasks: async () => [] } },
        '../telemetry': { logDebuggerEvent: () => undefined },
        '../constants': {}, '../expand': {}, '../LanguageServer/devcmd': {}, '../LanguageServer/extension': {},
        '../LanguageServer/settings': {}, '../logger': {}, '../SSH/commands': {}, './attachQuickPick': {},
        './attachToProcess': {}, './nativeAttach': {}, './ParsedEnvironmentFile': {}, './utils': {}
    });
    const createProvider = (debuggerType: DebuggerType) => new DebugConfigurationProvider({
        getInitialConfigurations: type => [{ type, request: 'launch', name: type === DebuggerType.cppdbg ? '(gdb) Launch' : '(Windows) Launch' }],
        getConfigurationSnippets: () => []
    }, debuggerType);
    return { createProvider, editor, ConfigSource, DebuggerType };
}

it('returns the saved attachment selected in Run and Debug for each debugger', async () => {
    const attach = { name: 'Attach', type: 'cppdbg', request: 'attach' };
    const menus: string[][] = [];
    const { createProvider, ConfigSource, DebuggerType } = setup(() => ({
        workspaceFolderValue: [{ ...attach }],
        workspaceValue: [{ ...attach, name: 'Attach workspace' }],
        globalValue: [{ ...attach, type: 'cppvsdbg' }]
    }), items => {
        const attachments = items.filter(item => item.configuration.request === 'attach');
        menus.push(attachments.map(item => `${item.configuration.type}:${item.label}`));
        return attachments[0];
    });

    for (const type of [DebuggerType.cppdbg, DebuggerType.cppvsdbg]) {
        const selected = await createProvider(type).provideDebugConfigurations();
        const source = type === DebuggerType.cppdbg ? ConfigSource.workspaceFolder : ConfigSource.global;
        deepStrictEqual(selected.map(config => [config.type, config.request, config.name, config.configSource]),
            [[type, 'attach', 'Attach', source]]);
    }
    deepStrictEqual(menus, [['cppdbg:Attach', 'cppdbg:Attach workspace'], ['cppvsdbg:Attach']]);
});

it('offers only matching launches in the active file pickers with both Windows debuggers', async () => {
    const attach = { name: 'Attach', type: 'cppdbg', request: 'attach' };
    const launch = { name: 'Build', type: 'cppdbg', request: 'launch' };
    const menus: string[][] = [];
    const { createProvider, editor, DebuggerType } = setup(() => ({
        workspaceFolderValue: [{ ...attach }, { ...launch }, { ...launch, type: 'cppvsdbg' }],
        workspaceValue: [{ ...attach }, { ...launch, name: 'Workspace' }],
        globalValue: [{ ...launch, name: 'User' }, { ...attach, type: 'cppvsdbg' }]
    }), items => {
        menus.push(items.map(item => `${item.configuration.type}:${item.label}`));
        return undefined;
    });
    const provider = createProvider(DebuggerType.cppdbg);
    await provider.addDebugConfiguration(editor);
    await provider.buildAndDebug(editor);
    deepStrictEqual(menus, [
        ['cppdbg:Build', 'cppvsdbg:Build'],
        ['cppdbg:Build', 'cppdbg:Workspace', 'cppdbg:User', 'cppvsdbg:Build']
    ]);
});

it('keeps both Windows launch templates in the active file pickers when only attachments are saved', async () => {
    const menus: string[][] = [];
    const { createProvider, editor, DebuggerType } = setup(() => ({
        workspaceFolderValue: [
            { name: 'Attach with GDB', type: DebuggerType.cppdbg, request: 'attach' },
            { name: 'Attach with Windows debugger', type: DebuggerType.cppvsdbg, request: 'attach' }
        ]
    }), items => {
        menus.push(items.map(({ configuration }) => `${configuration.type}:${configuration.request}:${configuration.name}`));
        return undefined;
    });
    const provider = createProvider(DebuggerType.cppdbg);
    await provider.addDebugConfiguration(editor);
    await provider.buildAndDebug(editor);

    const templates = ['cppdbg:launch:(gdb) Launch', 'cppvsdbg:launch:(Windows) Launch'];
    deepStrictEqual(menus, [templates, templates]);
});
