/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as assert from 'assert';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { suite } from 'mocha';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as extension from '../../../../src/LanguageServer/extension';
import { getUI } from '../../../../src/LanguageServer/ui';
import * as testHelpers from '../../../common/testHelpers';

const settingName: string = "alwaysShowConfigurationInStatusBar";

suite("C_Cpp.alwaysShowConfigurationInStatusBar", () => {
    let firstFolder: vscode.WorkspaceFolder;
    let secondFolder: vscode.WorkspaceFolder;
    let workspaceContents: Buffer | undefined;
    let sandbox: sinon.SinonSandbox;
    let configurationVisible: boolean | undefined;
    const directories: string[] = [];

    suiteSetup(async () => {
        await testHelpers.activateCppExtension();
        firstFolder = vscode.workspace.workspaceFolders?.[0] ?? assert.fail("First workspace folder is unavailable");
        secondFolder = vscode.workspace.workspaceFolders?.[1] ?? assert.fail("Second workspace folder is unavailable");
        const workspaceFile: vscode.Uri = vscode.workspace.workspaceFile ?? assert.fail("Workspace file is unavailable");
        workspaceContents = await readFile(workspaceFile.fsPath);
    });

    setup(async () => {
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
        await setAlwaysShow(undefined);
        sandbox = sinon.createSandbox();
        configurationVisible = undefined;
        const item: vscode.StatusBarItem = (getUI() as unknown as { configurationStatusBarItem: vscode.StatusBarItem }).configurationStatusBarItem;
        const show = item.show.bind(item);
        const hide = item.hide.bind(item);
        sandbox.stub(item, "show").callsFake(() => { configurationVisible = true; show(); });
        sandbox.stub(item, "hide").callsFake(() => { configurationVisible = false; hide(); });
    });

    teardown(async () => {
        sandbox.restore();
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
        await setAlwaysShow(undefined);
        for (const directory of directories.splice(0)) {
            await rm(directory, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    suiteTeardown(async () => {
        if (workspaceContents && vscode.workspace.workspaceFile) {
            await writeFile(vscode.workspace.workspaceFile.fsPath, workspaceContents);
        }
    });

    async function setAlwaysShow(value: boolean | undefined): Promise<void> {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp");
        if (configuration.inspect<boolean>(settingName)?.workspaceValue !== value) {
            await configuration.update(settingName, value, vscode.ConfigurationTarget.Workspace);
        }
    }

    async function openNonCppDocument(folder: vscode.WorkspaceFolder): Promise<vscode.TextEditor> {
        const directory: string = await mkdtemp(path.join(folder.uri.fsPath, 'always-show-config-'));
        directories.push(directory);
        const file: string = path.join(directory, 'README.md');
        await writeFile(file, '# Not a C/C++ file\n');
        const document: vscode.TextDocument = await vscode.workspace.openTextDocument(file);
        return vscode.window.showTextDocument(document, { preview: false });
    }

    async function waitFor(condition: () => boolean, message: string): Promise<void> {
        for (let i: number = 0; i < 50 && !condition(); ++i) {
            await testHelpers.delay(100);
        }
        assert.ok(condition(), message);
    }

    test("is off by default and keeps the configuration hidden for non-C/C++ editors", async () => {
        assert.strictEqual(vscode.workspace.getConfiguration("C_Cpp").get<boolean>(settingName), false);
        await openNonCppDocument(secondFolder);
        await waitFor(() => configurationVisible === false, "The configuration should be hidden for a non-C/C++ editor");
    });

    test("shows and hides the configuration when the setting changes with a non-C/C++ editor active", async () => {
        await openNonCppDocument(secondFolder);
        await setAlwaysShow(true);
        await waitFor(() => configurationVisible === true, "The configuration should be shown after enabling the setting");
        await setAlwaysShow(false);
        await waitFor(() => configurationVisible === false, "The configuration should be hidden after disabling the setting");
    });

    test("shows and hides the configuration when the setting changes with no active editor", async () => {
        await waitFor(() => vscode.window.activeTextEditor === undefined, "No editor should be active");
        await setAlwaysShow(true);
        await waitFor(() => configurationVisible === true, "The configuration should be shown after enabling the setting");
        await setAlwaysShow(false);
        await waitFor(() => configurationVisible === false, "The configuration should be hidden after disabling the setting");
    });

    test("selects the client for the workspace folder of the active non-C/C++ editor", async () => {
        const firstClient = extension.clients.getClientForFolder(firstFolder);
        const secondClient = extension.clients.getClientForFolder(secondFolder);
        assert.notStrictEqual(firstClient, secondClient);

        await setAlwaysShow(true);
        await openNonCppDocument(secondFolder);
        await waitFor(() => extension.clients.ActiveClient === secondClient,
            "The second folder's client should be active for a non-C/C++ editor in that folder");
        assert.strictEqual(configurationVisible, true);

        await openNonCppDocument(firstFolder);
        await waitFor(() => extension.clients.ActiveClient === firstClient,
            "The first folder's client should be active for a non-C/C++ editor in that folder");
    });

    test("does not change the active client for non-C/C++ editors when the setting is off", async () => {
        await openNonCppDocument(firstFolder);
        await setAlwaysShow(true);
        const firstClient = extension.clients.getClientForFolder(firstFolder);
        await waitFor(() => extension.clients.ActiveClient === firstClient, "The first folder's client should be active");
        await setAlwaysShow(false);

        await openNonCppDocument(secondFolder);
        await testHelpers.delay(500);
        assert.strictEqual(extension.clients.ActiveClient, firstClient);
    });
});
