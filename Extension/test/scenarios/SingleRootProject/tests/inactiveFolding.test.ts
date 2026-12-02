/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

/* eslint-disable @typescript-eslint/triple-slash-reference */
/// <reference path="../../../../vscode.d.ts" />

import * as assert from 'assert';
import { suite } from 'mocha';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as api from 'vscode-cpptools';
import * as apit from 'vscode-cpptools/out/testApi';
import { DefaultClient, openFileVersions } from '../../../../src/LanguageServer/client';
import * as extension from '../../../../src/LanguageServer/extension';
import { InactiveRegion, InactiveRegionStore } from '../../../../src/LanguageServer/inactiveRegions';
import * as testHelpers from '../../../common/testHelpers';

suite("Inactive region folding", function (): void {
    let testHook: apit.CppToolsTestHook;
    let workspaceFolder: vscode.WorkspaceFolder;

    suiteSetup(async function (): Promise<void> {
        await testHelpers.activateCppExtension();
        const cpptools: apit.CppToolsTestApi = await apit.getCppToolsTestApi(api.Version.latest)
            ?? assert.fail("Could not get CppToolsTestApi");
        testHook = cpptools.getTestHook();
        workspaceFolder = vscode.workspace.workspaceFolders?.[0]
            ?? assert.fail("No workspace folder available");
    });

    suiteTeardown(function (): void {
        testHook.dispose();
    });

    test("waits for IntelliSense when the document is already open", async () => {
        let editor: vscode.TextEditor | undefined;
        try {
            editor = await openFileAndWaitForIntelliSense();
            const reopened: vscode.TextEditor = await openFileAndWaitForIntelliSense();
            assert.strictEqual(reopened.document, editor.document);
        } finally {
            if (editor) {
                await closeEditor(editor);
            }
        }
    });

    test("preserves other tabs when IntelliSense setup fails", async () => {
        const sentinel: vscode.TextDocument = await vscode.workspace.openTextDocument({ language: "plaintext" });
        const target: vscode.TextDocument = await vscode.workspace.openTextDocument(
            vscode.Uri.file(path.join(workspaceFolder.uri.fsPath, "code_folding.cpp")));
        await vscode.window.showTextDocument(sentinel, { preview: false });
        const failure = new Error("IntelliSense restart failed");
        let restart: sinon.SinonStub | undefined;
        try {
            restart = sinon.stub(extension.clients.getClientFor(target.uri), 'restartIntelliSenseForFile').rejects(failure);
            await assert.rejects(withIntelliSenseEditor(async () => {
                assert.fail("The test body must not run when setup fails.");
            }), error => error === failure);
            assert.strictEqual(restart.callCount, 1);
            assert.strictEqual(tabsFor(target.uri).length, 0, "The failed setup must close its test tab.");
            assert.strictEqual(tabsFor(sentinel.uri).length, 1, "The unrelated tab must remain open.");
        } finally {
            restart?.restore();
            await vscode.window.tabGroups.close([...tabsFor(target.uri), ...tabsFor(sentinel.uri)]);
        }
    });

    test("closes the test tab when another tab is active after a test failure", async () => {
        const sentinel: vscode.TextDocument = await vscode.workspace.openTextDocument({ language: "plaintext" });
        const target: vscode.Uri = vscode.Uri.file(path.join(workspaceFolder.uri.fsPath, "code_folding.cpp"));
        const failure = new Error("Test body failed");
        try {
            await assert.rejects(withIntelliSenseEditor(async editor => {
                assert.strictEqual(editor.document.uri.toString(), target.toString());
                await vscode.window.showTextDocument(sentinel, { preview: false });
                throw failure;
            }), error => error === failure);
            assert.strictEqual(tabsFor(target).length, 0, "The test tab must be closed.");
            assert.strictEqual(tabsFor(sentinel.uri).length, 1, "The unrelated tab must remain open.");
        } finally {
            await vscode.window.tabGroups.close([...tabsFor(target), ...tabsFor(sentinel.uri)]);
        }
    });

    test("folds an inactive preprocessor branch instead of its nested function", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousValue: boolean | undefined = configuration.inspect<boolean>("dimInactiveRegions")?.globalValue;
        await configuration.update("dimInactiveRegions", false, vscode.ConfigurationTarget.Global);
        try {
            await withIntelliSenseEditor(async editor => {
                await vscode.commands.executeCommand("editor.unfoldAll");
                await vscode.commands.executeCommand("C_Cpp.FoldAllInactiveRegions");

                await assertInactiveBranchIsFolded(editor);
            });
        } finally {
            await configuration.update("dimInactiveRegions", previousValue, vscode.ConfigurationTarget.Global);
        }
    });

    test("automatically folds inactive regions when enabled", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        await configuration.update("autoFoldInactiveRegions", true, vscode.ConfigurationTarget.Global);
        try {
            await withIntelliSenseEditor(async editor => {
                await testHelpers.delay(100);

                await assertInactiveBranchIsFolded(editor);
            });
        } finally {
            await configuration.update("autoFoldInactiveRegions", previousValue, vscode.ConfigurationTarget.Global);
        }
    });

    test("manual folding does not suppress later automatic folding", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousAutoFoldValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        const previousCodeFoldingValue: string | undefined = configuration.inspect<string>("codeFolding")?.globalValue;
        await configuration.update("autoFoldInactiveRegions", false, vscode.ConfigurationTarget.Global);
        await configuration.update("codeFolding", "enabled", vscode.ConfigurationTarget.Global);
        try {
            await withIntelliSenseEditor(async editor => {
                await vscode.commands.executeCommand("editor.unfoldAll");
                await vscode.commands.executeCommand("C_Cpp.FoldAllInactiveRegions");
                await assertInactiveBranchIsFolded(editor);

                await vscode.commands.executeCommand("editor.unfoldAll");
                await assertInactiveBranchIsUnfolded(editor);
                await configuration.update("autoFoldInactiveRegions", true, vscode.ConfigurationTarget.Global);

                await assertInactiveBranchIsFolded(editor);
            });
        } finally {
            await configuration.update("autoFoldInactiveRegions", previousAutoFoldValue, vscode.ConfigurationTarget.Global);
            await configuration.update("codeFolding", previousCodeFoldingValue, vscode.ConfigurationTarget.Global);
        }
    });

    test("unfolds all inactive regions", async () => {
        let editor: vscode.TextEditor | undefined;
        try {
            editor = await openFileAndWaitForIntelliSense();
            await vscode.commands.executeCommand("C_Cpp.FoldAllInactiveRegions");
            await assertInactiveBranchIsFolded(editor);

            await vscode.commands.executeCommand("C_Cpp.UnfoldAllInactiveRegions");
            await assertInactiveBranchIsUnfolded(editor);
        } finally {
            if (editor) {
                await closeEditor(editor);
            }
        }
    });

    test("applies a fold command queued before IntelliSense is ready", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp");
        const previousUpdateDelay: number | undefined = configuration.inspect<number>("intelliSenseUpdateDelay")?.globalValue;
        let editor: vscode.TextEditor | undefined;
        try {
            await configuration.update("intelliSenseUpdateDelay", 3000, vscode.ConfigurationTarget.Global);
            editor = await openFileAndWaitForIntelliSense();
            await vscode.commands.executeCommand("editor.unfoldAll");
            let intelliSenseReady: boolean = false;
            const ready = waitForIntelliSenseReady(path.basename(editor.document.fileName));
            const readyPromise: Promise<void> = ready.promise
                .then(() => {
                    intelliSenseReady = true;
                });
            try {
                const editApplied: boolean = await editor.edit(editBuilder =>
                    editBuilder.insert(new vscode.Position(0, 0), " "));
                assert.strictEqual(editApplied, true);
                assert.strictEqual(intelliSenseReady, false);

                await vscode.commands.executeCommand("C_Cpp.FoldAllInactiveRegions");
                await readyPromise;
                assert.ok((await waitForInactiveRegions(editor.document)).length > 0);
                await assertInactiveBranchIsFolded(editor);
            } finally {
                ready.dispose();
            }
        } finally {
            try {
                if (editor?.document.isDirty) {
                    await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
                    await vscode.commands.executeCommand("undo");
                }
                if (editor) {
                    await closeEditor(editor);
                }
            } finally {
                await configuration.update("intelliSenseUpdateDelay", previousUpdateDelay, vscode.ConfigurationTarget.Global);
            }
        }
    });

    test("applies a queued fold only to the editor that requested it", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp");
        const previousAutoFoldValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        const previousCodeFoldingValue: string | undefined = configuration.inspect<string>("codeFolding")?.globalValue;
        const previousUpdateDelay: number | undefined = configuration.inspect<number>("intelliSenseUpdateDelay")?.globalValue;
        let firstEditor: vscode.TextEditor | undefined;
        let secondEditor: vscode.TextEditor | undefined;
        try {
            await configuration.update("autoFoldInactiveRegions", false, vscode.ConfigurationTarget.Global);
            await configuration.update("codeFolding", "enabled", vscode.ConfigurationTarget.Global);
            await configuration.update("intelliSenseUpdateDelay", 3000, vscode.ConfigurationTarget.Global);
            firstEditor = await openFileAndWaitForIntelliSense();
            secondEditor = await vscode.window.showTextDocument(firstEditor.document, {
                viewColumn: vscode.ViewColumn.Beside,
                preserveFocus: false,
                preview: false
            });
            await vscode.window.showTextDocument(firstEditor.document, firstEditor.viewColumn, false);
            await vscode.commands.executeCommand("editor.unfoldAll");
            firstEditor.selection = new vscode.Selection(24, 0, 24, 0);
            firstEditor.revealRange(new vscode.Range(24, 0, 24, 0), vscode.TextEditorRevealType.InCenter);
            await vscode.window.showTextDocument(secondEditor.document, secondEditor.viewColumn, false);
            await vscode.commands.executeCommand("editor.unfoldAll");
            secondEditor.selection = new vscode.Selection(24, 0, 24, 0);
            secondEditor.revealRange(new vscode.Range(24, 0, 24, 0), vscode.TextEditorRevealType.InCenter);
            await assertLineVisibility(firstEditor, 25, true);
            await assertLineVisibility(secondEditor, 25, true);
            await vscode.window.showTextDocument(firstEditor.document, firstEditor.viewColumn, false);

            const ready = waitForIntelliSenseReady(path.basename(firstEditor.document.fileName));
            let intelliSenseReady: boolean = false;
            const readyPromise: Promise<void> = ready.promise.then(() => {
                intelliSenseReady = true;
            });
            try {
                const editApplied: boolean = await firstEditor.edit(editBuilder =>
                    editBuilder.insert(new vscode.Position(0, 0), " "));
                assert.strictEqual(editApplied, true);
                assert.strictEqual(intelliSenseReady, false);
                await vscode.commands.executeCommand("C_Cpp.FoldAllInactiveRegions");
                await vscode.window.showTextDocument(secondEditor.document, secondEditor.viewColumn, false);

                await readyPromise;
                assert.ok((await waitForInactiveRegions(firstEditor.document)).length > 0);
                await assertLineVisibility(secondEditor, 25, true);
                await vscode.window.showTextDocument(firstEditor.document, firstEditor.viewColumn, false);
                await assertLineVisibility(firstEditor, 25, false);
                await assertLineVisibility(secondEditor, 25, true);
            } finally {
                ready.dispose();
            }
        } finally {
            try {
                if (firstEditor?.document.isDirty) {
                    await vscode.window.showTextDocument(firstEditor.document, firstEditor.viewColumn, false);
                    await vscode.commands.executeCommand("undo");
                }
                if (firstEditor) {
                    await closeEditor(firstEditor);
                }
                if (secondEditor) {
                    await closeEditor(secondEditor);
                }
                await testHelpers.delay(150);
            } finally {
                await configuration.update("autoFoldInactiveRegions", previousAutoFoldValue, vscode.ConfigurationTarget.Global);
                await configuration.update("codeFolding", previousCodeFoldingValue, vscode.ConfigurationTarget.Global);
                await configuration.update("intelliSenseUpdateDelay", previousUpdateDelay, vscode.ConfigurationTarget.Global);
            }
        }
    });

    test("does not automatically refold an editor after client recovery", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousAutoFoldValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        const previousCodeFoldingValue: string | undefined = configuration.inspect<string>("codeFolding")?.globalValue;
        let editor: vscode.TextEditor | undefined;
        try {
            await configuration.update("autoFoldInactiveRegions", true, vscode.ConfigurationTarget.Global);
            await configuration.update("codeFolding", "enabled", vscode.ConfigurationTarget.Global);
            editor = await openFileAndWaitForIntelliSense();
            await assertInactiveBranchIsFolded(editor);
            await vscode.commands.executeCommand("editor.unfoldAll");
            await assertInactiveBranchIsUnfolded(editor);

            const ready = waitForIntelliSenseReady(path.basename(editor.document.fileName));
            try {
                await extension.clients.recreateClients();
                await ready.promise;
                assert.ok((await waitForInactiveRegions(editor.document)).length > 0);
            } finally {
                ready.dispose();
            }

            await assertInactiveBranchIsUnfolded(editor);
        } finally {
            try {
                if (editor) {
                    await closeEditor(editor);
                }
            } finally {
                await configuration.update("autoFoldInactiveRegions", previousAutoFoldValue, vscode.ConfigurationTarget.Global);
                await configuration.update("codeFolding", previousCodeFoldingValue, vscode.ConfigurationTarget.Global);
            }
        }
    });

    test("does not automatically fold regions introduced after an empty initial result", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousAutoFoldValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        const previousCodeFoldingValue: string | undefined = configuration.inspect<string>("codeFolding")?.globalValue;
        let editor: vscode.TextEditor | undefined;
        try {
            await configuration.update("autoFoldInactiveRegions", true, vscode.ConfigurationTarget.Global);
            await configuration.update("codeFolding", "enabled", vscode.ConfigurationTarget.Global);
            editor = await openFileAndWaitForIntelliSense("main.cpp");
            assert.strictEqual((await waitForInactiveRegions(editor.document)).length, 0,
                "Expected an empty initial inactive-region result.");
            const lastLine: number = editor.document.lineCount - 1;
            editor.selection = new vscode.Selection(lastLine, 0, lastLine, 0);
            const ready = waitForIntelliSenseReady(path.basename(editor.document.fileName));
            try {
                const editApplied: boolean = await editor.edit(editBuilder => editBuilder.insert(
                    new vscode.Position(0, 0),
                    "#if 0\nint inactive()\n{\n    return 0;\n}\n#endif\n\n"));
                assert.strictEqual(editApplied, true);
                await ready.promise;
                const regions: readonly InactiveRegion[] = await waitForInactiveRegions(editor.document);
                assert.ok(regions.some(region => region.startLine <= 1 && region.endLine >= 4),
                    `Expected the newly introduced inactive region, received ${JSON.stringify(regions)}.`);
                await testHelpers.delay(100);
            } finally {
                ready.dispose();
            }

            const activeEditor: vscode.TextEditor = await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
            activeEditor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.InCenter);
            await assertLineVisibility(activeEditor, 1, true);
            activeEditor.selection = new vscode.Selection(0, 0, 0, 0);
            await vscode.commands.executeCommand("cursorMove", { to: "down", by: "wrappedLine", value: 1 });
            assert.strictEqual(activeEditor.selection.active.line, 1);
        } finally {
            try {
                if (editor?.document.isDirty) {
                    await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
                    await vscode.commands.executeCommand("undo");
                }
                if (editor) {
                    await closeEditor(editor);
                }
            } finally {
                await configuration.update("autoFoldInactiveRegions", previousAutoFoldValue, vscode.ConfigurationTarget.Global);
                await configuration.update("codeFolding", previousCodeFoldingValue, vscode.ConfigurationTarget.Global);
            }
        }
    });

    test("automatically folds when code folding is enabled later", async () => {
        const configuration: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("C_Cpp", workspaceFolder.uri);
        const previousAutoFoldValue: boolean | undefined = configuration.inspect<boolean>("autoFoldInactiveRegions")?.globalValue;
        const previousCodeFoldingValue: string | undefined = configuration.inspect<string>("codeFolding")?.globalValue;
        await configuration.update("autoFoldInactiveRegions", true, vscode.ConfigurationTarget.Global);
        await configuration.update("codeFolding", "disabled", vscode.ConfigurationTarget.Global);
        try {
            await withIntelliSenseEditor(async editor => {
                await vscode.commands.executeCommand("editor.unfoldAll");
                await testHelpers.delay(100);

                await assertInactiveBranchIsUnfolded(editor);
                await configuration.update("codeFolding", "enabled", vscode.ConfigurationTarget.Global);
                await assertInactiveBranchIsFolded(editor);
            });
        } finally {
            await testHelpers.delay(150);
            await configuration.update("autoFoldInactiveRegions", previousAutoFoldValue, vscode.ConfigurationTarget.Global);
            await configuration.update("codeFolding", previousCodeFoldingValue, vscode.ConfigurationTarget.Global);
        }
    });

    async function assertInactiveBranchIsFolded(editor: vscode.TextEditor): Promise<void> {
        const activeEditor: vscode.TextEditor = await prepareFoldingObservation(editor);
        await assertLineVisibility(activeEditor, 25, false);
        assert.strictEqual(await moveCursorDown(activeEditor), 28);
    }

    async function assertInactiveBranchIsUnfolded(editor: vscode.TextEditor): Promise<void> {
        const activeEditor: vscode.TextEditor = await prepareFoldingObservation(editor);
        await assertLineVisibility(activeEditor, 25, true);
        try {
            assert.strictEqual(await moveCursorDown(activeEditor), 25);
        } finally {
            activeEditor.selection = new vscode.Selection(24, 0, 24, 0);
        }
    }

    async function prepareFoldingObservation(editor: vscode.TextEditor): Promise<vscode.TextEditor> {
        const activeEditor: vscode.TextEditor = await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
        await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
        // A cursor inside a region can cause a folding-model refresh to unfold it.
        activeEditor.selection = new vscode.Selection(24, 0, 24, 0);
        activeEditor.revealRange(new vscode.Range(24, 0, 24, 0), vscode.TextEditorRevealType.InCenter);
        return activeEditor;
    }

    async function moveCursorDown(editor: vscode.TextEditor): Promise<number> {
        editor.selection = new vscode.Selection(24, 0, 24, 0);
        await vscode.commands.executeCommand("cursorMove", { to: "down", by: "wrappedLine", value: 1 });
        return editor.selection.active.line;
    }

    async function assertLineVisibility(editor: vscode.TextEditor, line: number, expected: boolean): Promise<void> {
        const isVisible = (lineNumber: number): boolean =>
            editor.visibleRanges.some(range => range.contains(new vscode.Position(lineNumber, 0)));
        const deadline: number = Date.now() + 10000;
        while (Date.now() < deadline) {
            const visible: boolean = isVisible(line);
            // A line outside the viewport is not evidence that it is folded.
            if (visible === expected && (expected || (isVisible(24) && isVisible(28)))) {
                return;
            }
            await testHelpers.delay(50);
        }
        assert.fail(`Expected line ${line} to be ${expected ? "visible" : "folded"}; visible ranges: ${editor.visibleRanges.map(range => `${range.start.line}-${range.end.line}`).join(", ")}`);
    }

    async function closeEditor(editor: vscode.TextEditor): Promise<void> {
        await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    }

    function tabsFor(uri: vscode.Uri): vscode.Tab[] {
        return vscode.window.tabGroups.all.flatMap(group => group.tabs)
            .filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
    }

    async function withIntelliSenseEditor(action: (editor: vscode.TextEditor) => Promise<void>): Promise<void> {
        let editor: vscode.TextEditor | undefined;
        try {
            editor = await openFileAndWaitForIntelliSense();
            await action(editor);
        } finally {
            if (editor) {
                await closeEditor(editor);
            }
        }
    }

    async function waitForInactiveRegions(document: vscode.TextDocument): Promise<readonly InactiveRegion[]> {
        const uri: string = document.uri.toString();
        const version: number = document.version;
        const deadline: number = Date.now() + testHelpers.defaultTimeout;
        while (Date.now() < deadline) {
            assert.strictEqual(document.isClosed, false, "Document closed while waiting for inactive regions.");
            assert.strictEqual(document.version, version, "Document changed while waiting for inactive regions.");
            const client = extension.clients.getClientFor(document.uri);
            assert.ok(client instanceof DefaultClient);
            // The status hook has no document version; inspect the store consumed by folding.
            const store = (client as unknown as { inactiveRegions: InactiveRegionStore }).inactiveRegions;
            if (openFileVersions.get(uri) === version) {
                const regions: readonly InactiveRegion[] | undefined = store.getComplete(uri);
                if (regions !== undefined) {
                    return regions;
                }
            }
            await testHelpers.delay(50);
        }
        assert.fail(`Timed out waiting for complete inactive regions for ${document.fileName} version ${version}.`);
    }

    function waitForIntelliSenseReady(fileName: string): { promise: Promise<void>; dispose(): void } {
        let listener: vscode.Disposable | undefined;
        let timeout: NodeJS.Timeout | undefined;
        const dispose = (): void => {
            if (timeout) {
                clearTimeout(timeout);
                timeout = undefined;
            }
            listener?.dispose();
            listener = undefined;
        };
        const promise = new Promise<void>((resolve, reject) => {
            listener = testHook.IntelliSenseStatusChanged(result => {
                if (result.filename === fileName && result.status === apit.Status.IntelliSenseReady) {
                    dispose();
                    resolve();
                }
            });
            timeout = setTimeout(() => {
                dispose();
                reject(new Error(`Timed out waiting for IntelliSense for ${fileName}`));
            }, testHelpers.defaultTimeout);
        });
        return { promise, dispose };
    }

    async function openFileAndWaitForIntelliSense(fileName: string = "code_folding.cpp"): Promise<vscode.TextEditor> {
        const uri: vscode.Uri = vscode.Uri.file(path.join(workspaceFolder.uri.fsPath, fileName));
        const alreadyOpen: boolean = vscode.workspace.textDocuments.some(document =>
            !document.isClosed && document.uri.toString() === uri.toString());
        const ready = waitForIntelliSenseReady(fileName);
        let editor: vscode.TextEditor | undefined;
        let abandoned: boolean = false;
        try {
            const opening = (async (): Promise<vscode.TextEditor> => {
                const document: vscode.TextDocument = await vscode.workspace.openTextDocument(uri);
                const opened: vscode.TextEditor = await vscode.window.showTextDocument(document);
                if (abandoned) {
                    await closeEditor(opened);
                    return opened;
                }
                editor = opened;
                if (alreadyOpen) {
                    // Reopening a tracked document need not produce another ready status.
                    await extension.clients.getClientFor(uri).restartIntelliSenseForFile(document);
                }
                return editor;
            })();
            const [opened] = await Promise.all([opening, ready.promise]);
            await waitForInactiveRegions(opened.document);
            return opened;
        } catch (error) {
            abandoned = true;
            if (editor) {
                await closeEditor(editor);
            }
            throw error;
        } finally {
            ready.dispose();
        }
    }
});
