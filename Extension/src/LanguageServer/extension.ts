/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as fs from 'fs';
// Node.js 18 fetch isn't available until VS 1.82.
import fetch from 'node-fetch';
import * as StreamZip from 'node-stream-zip';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CancellationToken, Range } from 'vscode-languageclient';
import * as nls from 'vscode-nls';
import { TargetPopulation } from 'vscode-tas-client';
import * as which from 'which';
import { logAndReturn } from '../Utility/Async/returns';
import * as util from '../common';
import { isWindows } from '../constants';
import { instrument } from '../instrumentation';
import { getCrashCallStacksChannel } from '../logger';
import { PlatformInformation } from '../platform';
import * as telemetry from '../telemetry';
import { CopilotHoverProvider } from './Providers/CopilotHoverProvider';
import { sendFindAllReferencesRequest } from './Providers/findAllReferencesProvider';
import { sendCallHierarchyCallsFromRequest, sendCallHierarchyCallsToRequest, sendPrepareCallHierarchyRequest } from './callHierarchy';
import { sendGoToDefinitionRequest } from './goToDefinition';
import { Client, DefaultClient, DoxygenCodeActionCommandArguments, openFileVersions } from './client';
import { ClientCollection } from './clientCollection';
import { CodeActionDiagnosticInfo, CodeAnalysisDiagnosticIdentifiersAndUri, codeAnalysisAllFixes, codeAnalysisCodeToFixes, codeAnalysisFileToCodeActions } from './codeAnalysis';
import { registerRelatedFilesProvider } from './copilotProviders';
import { CppBuildTaskProvider } from './cppBuildTaskProvider';
import { getCustomConfigProviders } from './customProviders';
import { errorOperationCancelled, setEnvironment } from './devcmd';
import { getLanguageConfig } from './languageConfig';
import { CppConfigurationLanguageModelTool } from './lmTool';
import { getLocaleId } from './localization';
import { PersistentState } from './persistentState';
import { resetMemento } from './persistentStateReset';
import { NodeType, TreeNode } from './referencesModel';
import { CppSettings, trackedSections } from './settings';
import { LanguageStatusUI, getUI } from './ui';
import { makeLspRange, rangeEquals, showInstallCompilerWalkthrough } from './utils';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();
export const CppSourceStr: string = "C/C++";
export const configPrefix: string = "C/C++: ";

let prevMacCrashFile: string;
const pendingCppCrashPaths: Set<string> = new Set<string>();
let prevCppCrashCallStackData: string = "";
export let clients: ClientCollection;
let activeDocument: vscode.TextDocument | undefined;
let ui: LanguageStatusUI;
const disposables: vscode.Disposable[] = [];
const commandDisposables: vscode.Disposable[] = [];
let languageConfigurations: vscode.Disposable[] = [];
let intervalTimer: NodeJS.Timeout;
let codeActionProvider: vscode.Disposable;
export const intelliSenseDisabledError: string = "Do not activate the extension when IntelliSense is disabled.";
export let isWritingCrashCallStack: boolean = false;

type VcpkgDatabase = Record<string, string[]>; // Stored as <header file entry> -> [<port name>]
let vcpkgDbPromise: Promise<VcpkgDatabase>;
async function initVcpkgDatabase(): Promise<VcpkgDatabase> {
    const database: VcpkgDatabase = {};
    try {
        const zip = new StreamZip.async({ file: util.getExtensionFilePath('VCPkgHeadersDatabase.zip') });
        try {
            const data = await zip.entryData('VCPkgHeadersDatabase.txt');
            const lines = data.toString().split('\n');
            lines.forEach(line => {
                const portFilePair: string[] = line.split(':');
                if (portFilePair.length !== 2) {
                    return;
                }

                const portName: string = portFilePair[0];
                const relativeHeader: string = portFilePair[1].trimEnd();

                if (!database[relativeHeader]) {
                    database[relativeHeader] = [];
                }

                database[relativeHeader].push(portName);
            });
        } catch {
            console.log("Unable to parse vcpkg database file.");
        }
        await zip.close();
    } catch {
        console.log("Unable to open vcpkg database file.");
    }
    return database;
}

function getVcpkgHelpAction(): vscode.CodeAction {
    const dummy: any[] = [{}]; // To distinguish between entry from CodeActions and the command palette
    return {
        command: { title: 'vcpkgOnlineHelpSuggested', command: 'C_Cpp.VcpkgOnlineHelpSuggested', arguments: dummy },
        title: localize("learn.how.to.install.a.library", "Learn how to install a library for this header with vcpkg"),
        kind: vscode.CodeActionKind.QuickFix
    };
}

function getVcpkgClipboardInstallAction(port: string): vscode.CodeAction {
    return {
        command: { title: 'vcpkgClipboardInstallSuggested', command: 'C_Cpp.VcpkgClipboardInstallSuggested', arguments: [[port]] },
        title: localize("copy.vcpkg.command", "Copy vcpkg command to install '{0}' to the clipboard", port),
        kind: vscode.CodeActionKind.QuickFix
    };
}

async function lookupIncludeInVcpkg(document: vscode.TextDocument, line: number): Promise<string[]> {
    const matches: RegExpMatchArray | null = document.lineAt(line).text.match(/#include\s*[<"](?<includeFile>[^>"]*)[>"]/);
    if (!matches || !matches.length || !matches.groups) {
        return [];
    }
    const missingHeader: string = matches.groups.includeFile.replace(/\//g, '\\');

    let portsWithHeader: string[] | undefined;
    const vcpkgDb: VcpkgDatabase = await vcpkgDbPromise;
    if (vcpkgDb) {
        portsWithHeader = vcpkgDb[missingHeader];
    }
    return portsWithHeader ? portsWithHeader : [];
}

function isMissingIncludeDiagnostic(diagnostic: vscode.Diagnostic): boolean {
    const missingIncludeCode: number = 1696;
    if (diagnostic.code === null || diagnostic.code === undefined || !diagnostic.source) {
        return false;
    }
    return diagnostic.code === missingIncludeCode && diagnostic.source === 'C/C++';
}

function sendActivationTelemetry(): void {
    const activateEvent: Record<string, string> = {};
    // Don't log telemetry for machineId if it's a special value used by the dev host: someValue.machineid
    if (vscode.env.machineId !== "someValue.machineId") {
        const machineIdPersistentState: PersistentState<string | undefined> = new PersistentState<string | undefined>("CPP.machineId", undefined);
        if (!machineIdPersistentState.Value) {
            activateEvent.newMachineId = vscode.env.machineId;
        } else if (machineIdPersistentState.Value !== vscode.env.machineId) {
            activateEvent.newMachineId = vscode.env.machineId;
            activateEvent.oldMachineId = machineIdPersistentState.Value;
        }
        machineIdPersistentState.Value = vscode.env.machineId;
    }
    if (vscode.env.uiKind === vscode.UIKind.Web) {
        activateEvent.WebUI = "1";
    }
    telemetry.logLanguageServerEvent("Activate", activateEvent);
}

/**
 * activate: set up the extension for language services
 */
export async function activate(): Promise<void> {
    sendActivationTelemetry();
    const checkForConflictingExtensions: PersistentState<boolean> = new PersistentState<boolean>("CPP." + util.packageJson.version + ".checkForConflictingExtensions", true);
    if (checkForConflictingExtensions.Value) {
        checkForConflictingExtensions.Value = false;
        const clangCommandAdapterActive: boolean = vscode.extensions.all.some((extension: vscode.Extension<any>): boolean =>
            extension.isActive && extension.id === "mitaki28.vscode-clang");
        if (clangCommandAdapterActive) {
            telemetry.logLanguageServerEvent("conflictingExtension");
        }
    }

    clients = new ClientCollection();
    ui = getUI();

    // There may have already been registered CustomConfigurationProviders.
    // Request for configurations from those providers.
    clients.forEach(client => {
        getCustomConfigProviders().forEach(provider => void client.onRegisterCustomConfigurationProvider(provider));
    });

    // These handlers for didChangeTextDocument and didOpenTextDocument are intentionally synchronous and are
    // intended primarily to maintain openFileVersions with the most recent versions of files, as quickly as
    // possible, without being delayed by awaits or queued behind other LSP messages, etc..
    disposables.push(vscode.workspace.onDidChangeTextDocument(onDidChangeTextDocument));
    disposables.push(vscode.workspace.onDidOpenTextDocument(onDidOpenTextDocument));

    disposables.push(vscode.workspace.onDidChangeConfiguration(onDidChangeSettings));
    disposables.push(vscode.window.onDidChangeTextEditorVisibleRanges(e => onDidChangeTextEditorVisibleRanges(e)));
    disposables.push(vscode.window.onDidChangeActiveTextEditor(e => onDidChangeActiveTextEditor(e)));
    ui.didChangeActiveEditor(); // Handle already active documents (for non-cpp files that we don't register didOpen).
    disposables.push(vscode.window.onDidChangeTextEditorSelection(e => onDidChangeTextEditorSelection(e)));
    disposables.push(vscode.window.onDidChangeVisibleTextEditors(e => onDidChangeVisibleTextEditors(e)));
    updateLanguageConfigurations();

    reportMacCrashes();

    vcpkgDbPromise = initVcpkgDatabase();

    await registerCommands(true);

    vscode.tasks.onDidStartTask(() => void getActiveClient().PauseCodeAnalysis().catch(logAndReturn.undefined));

    vscode.tasks.onDidEndTask(async event => {
        await getActiveClient().ResumeCodeAnalysis();
        if (event.execution.task.definition.type === CppBuildTaskProvider.CppBuildScriptType
            || event.execution.task.name.startsWith(configPrefix)) {
            if (event.execution.task.scope !== vscode.TaskScope.Global && event.execution.task.scope !== vscode.TaskScope.Workspace) {
                const folder: vscode.WorkspaceFolder | undefined = event.execution.task.scope;
                if (folder) {
                    const settings: CppSettings = new CppSettings(folder.uri);
                    if (settings.codeAnalysisRunOnBuild && settings.clangTidyEnabled) {
                        void clients.getClientFor(folder.uri).handleRunCodeAnalysisOnAllFiles().catch(logAndReturn.undefined);
                    }
                    return;
                }
            }
            const settings: CppSettings = new CppSettings();
            if (settings.codeAnalysisRunOnBuild && settings.clangTidyEnabled) {
                void clients.ActiveClient.handleRunCodeAnalysisOnAllFiles().catch(logAndReturn.undefined);
            }
        }
    });

    const selector: vscode.DocumentSelector = [
        { scheme: 'file', language: 'c' },
        { scheme: 'file', language: 'cpp' },
        { scheme: 'file', language: 'cuda-cpp' }
    ];
    codeActionProvider = vscode.languages.registerCodeActionsProvider(selector, instrument({
        provideCodeActions: async (document: vscode.TextDocument, range: vscode.Range, context: vscode.CodeActionContext): Promise<vscode.CodeAction[]> => {

            if (!await clients.ActiveClient.getVcpkgEnabled()) {
                return [];
            }

            // Generate vcpkg install/help commands if the incoming doc/range is a missing include error
            if (!context.diagnostics.some(isMissingIncludeDiagnostic)) {
                return [];
            }

            const ports: string[] = await lookupIncludeInVcpkg(document, range.start.line);
            if (ports.length <= 0) {
                return [];
            }

            telemetry.logLanguageServerEvent('codeActionsProvided', { "source": "vcpkg" });

            if (!await clients.ActiveClient.getVcpkgInstalled()) {
                return [getVcpkgHelpAction()];
            }

            const actions: vscode.CodeAction[] = ports.map<vscode.CodeAction>(getVcpkgClipboardInstallAction);
            return actions;
        }
    }));

    await vscode.commands.executeCommand('setContext', 'cpptools.msvcEnvironmentFound', util.hasMsvcEnvironment());

    // Log cold start.
    const activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    if (activeEditor) {
        clients.timeTelemetryCollector.setFirstFile(activeEditor.document.uri);
        activeDocument = activeEditor.document;
    }

    if (util.extensionContext) {
        // lmTools wasn't stabilized until 1.95, but (as of October 2024)
        // cpptools can be installed on older versions of VS Code. See
        // https://github.com/microsoft/vscode-cpptools/blob/main/Extension/package.json#L14
        const version = util.getVsCodeVersion();
        if (version[0] > 1 || (version[0] === 1 && version[1] >= 95)) {
            const tool = vscode.lm.registerTool('cpptools-lmtool-configuration', new CppConfigurationLanguageModelTool());
            disposables.push(tool);
        }
    }

    await registerRelatedFilesProvider();
    await vscode.commands.executeCommand('setContext', 'cpptools.languageServerActivated', true);
}

export function updateLanguageConfigurations(): void {
    languageConfigurations.forEach(d => d.dispose());
    languageConfigurations = [];

    languageConfigurations.push(vscode.languages.setLanguageConfiguration('c', getLanguageConfig('c')));
    languageConfigurations.push(vscode.languages.setLanguageConfiguration('cpp', getLanguageConfig('cpp')));
    languageConfigurations.push(vscode.languages.setLanguageConfiguration('cuda-cpp', getLanguageConfig('cuda-cpp')));
}

/**
 * workspace events
 */
async function onDidChangeSettings(event: vscode.ConfigurationChangeEvent): Promise<void> {
    let settingsChanged: boolean = false;
    clients.forEach(client => {
        if (client instanceof DefaultClient) {
            if (trackedSections.some(section => event.affectsConfiguration(section, client.RootUri))) {
                settingsChanged = true;
                void client.onDidChangeSettings(event).catch(logAndReturn.undefined);
            }
        }
    });
    if (settingsChanged) {
        // Send the updated settings once through the default client because the payload includes all workspace folders.
        const defaultClient: Client = clients.getDefaultClient();
        void defaultClient.sendDidChangeSettings().catch(logAndReturn.undefined);
        if (event.affectsConfiguration("C_Cpp.hoverShowTypeSizeAndAlignment")) {
            defaultClient.getCopilotHoverProvider()?.reset();
        }
    }
}

function onDidChangeTextDocument(event: vscode.TextDocumentChangeEvent): void {
    const me: Client = clients.getClientFor(event.document.uri);
    me.onDidChangeTextDocument(event);
}

function onDidOpenTextDocument(document: vscode.TextDocument): void {
    const me: Client = clients.getClientFor(document.uri);
    me.onDidOpenTextDocument(document);
}

let noActiveEditorTimeout: NodeJS.Timeout | undefined;

async function onDidChangeTextEditorVisibleRanges(event: vscode.TextEditorVisibleRangesChangeEvent): Promise<void> {
    if (util.isCpp(event.textEditor.document)) {
        await clients.getDefaultClient().onDidChangeTextEditorVisibleRanges(event.textEditor.document.uri);
    }
}

function onDidChangeActiveTextEditor(editor?: vscode.TextEditor): void {
    /* need to notify the affected client(s) */
    console.assert(clients !== undefined, "client should be available before active editor is changed");
    if (clients === undefined) {
        return;
    }

    if (noActiveEditorTimeout) {
        clearTimeout(noActiveEditorTimeout);
        noActiveEditorTimeout = undefined;
    }
    if (!editor) {
        // When switching between documents, VS Code is setting the active editor to undefined
        // temporarily, so this prevents the C++-related status bar items from flickering off/on.
        noActiveEditorTimeout = setTimeout(() => {
            activeDocument = undefined;
            ui.didChangeActiveEditor();
            noActiveEditorTimeout = undefined;
        }, 100);
        void clients.didChangeActiveEditor(undefined).catch(logAndReturn.undefined);
    } else {
        ui.didChangeActiveEditor();
        if (util.isCppOrRelated(editor.document)) {
            if (util.isCpp(editor.document)) {
                activeDocument = editor.document;
                void clients.didChangeActiveEditor(editor).catch(logAndReturn.undefined);
            } else {
                activeDocument = undefined;
                void clients.didChangeActiveEditor(undefined).catch(logAndReturn.undefined);
            }
            //clients.ActiveClient.selectionChanged(makeLspRange(editor.selection));
        } else {
            activeDocument = undefined;
        }
    }
}

function onDidChangeTextEditorSelection(event: vscode.TextEditorSelectionChangeEvent): void {
    if (!util.isCpp(event.textEditor.document)) {
        return;
    }
    void clients.ActiveClient.selectionChanged(makeLspRange(event.selections[0])).catch(logAndReturn.undefined);
}

async function onDidChangeVisibleTextEditors(editors: readonly vscode.TextEditor[]): Promise<void> {
    const cppEditors: vscode.TextEditor[] = editors.filter(e => util.isCpp(e.document));
    await clients.getDefaultClient().onDidChangeVisibleTextEditors(cppEditors);
}

function onInterval(): void {
    // TODO: do we need to pump messages to all clients? depends on what we do with the icons, I suppose.
    clients.ActiveClient.onInterval();
}

export function initializeIntervalTimer(): void {
    intervalTimer = global.setInterval(onInterval, 2500);
}

/**
 * registered commands
 */
export async function registerCommands(enabled: boolean): Promise<void> {
    commandDisposables.forEach(d => d.dispose());
    commandDisposables.length = 0;
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.SwitchHeaderSource', enabled ? onSwitchHeaderSource : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.SelectTranslationUnit', enabled ? onSelectTranslationUnit : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ResetDatabase', enabled ? onResetDatabase : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ResetExtensionState', enabled ? onResetExtensionState : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.SelectIntelliSenseConfiguration', enabled ? selectIntelliSenseConfiguration : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.InstallCompiler', enabled ? installCompiler : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ConfigurationSelect', enabled ? onSelectConfiguration : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ConfigurationProviderSelect', enabled ? onSelectConfigurationProvider : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ConfigurationEditJSON', enabled ? onEditConfigurationJSON : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ConfigurationEditUI', enabled ? onEditConfigurationUI : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ConfigurationEdit', enabled ? onEditConfiguration : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.AddToIncludePath', enabled ? onAddToIncludePath : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.EnableErrorSquiggles', enabled ? onEnableSquiggles : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.DisableErrorSquiggles', enabled ? onDisableSquiggles : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ToggleDimInactiveRegions', enabled ? onToggleDimInactiveRegions : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ToggleTypeSizeAndAlignment', enabled ? onToggleTypeSizeAndAlignment : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.FoldAllInactiveRegions', enabled ? onFoldAllInactiveRegions : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.UnfoldAllInactiveRegions', enabled ? onUnfoldAllInactiveRegions : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.PauseParsing', enabled ? onPauseParsing : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ResumeParsing', enabled ? onResumeParsing : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.PauseCodeAnalysis', enabled ? onPauseCodeAnalysis : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ResumeCodeAnalysis', enabled ? onResumeCodeAnalysis : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.CancelCodeAnalysis', enabled ? onCancelCodeAnalysis : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowActiveCodeAnalysisCommands', enabled ? onShowActiveCodeAnalysisCommands : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowIdleCodeAnalysisCommands', enabled ? onShowIdleCodeAnalysisCommands : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowReferencesProgress', enabled ? onShowReferencesProgress : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.FindAllReferences', enabled ? onFindAllReferences : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.GoToDefinition', enabled ? onGoToDefinition : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.PrepareCallHierarchy', enabled ? onPrepareCallHierarchy : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.CallHierarchyCallsTo', enabled ? onCallHierarchyCallsTo : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.CallHierarchyCallsFrom', enabled ? onCallHierarchyCallsFrom : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.TakeSurvey', enabled ? onTakeSurvey : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.LogDiagnostics', enabled ? onLogDiagnostics : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RescanWorkspace', enabled ? onRescanWorkspace : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowReferenceItem', enabled ? onShowRefCommand : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.referencesViewGroupByType', enabled ? onToggleRefGroupView : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.referencesViewUngroupByType', enabled ? onToggleRefGroupView : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.VcpkgClipboardInstallSuggested', enabled ? onVcpkgClipboardInstallSuggested : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.VcpkgOnlineHelpSuggested', enabled ? onVcpkgOnlineHelpSuggested : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.GenerateEditorConfig', enabled ? onGenerateEditorConfig : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.GoToNextDirectiveInGroup', enabled ? onGoToNextDirectiveInGroup : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.GoToPrevDirectiveInGroup', enabled ? onGoToPrevDirectiveInGroup : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RunCodeAnalysisOnActiveFile', enabled ? onRunCodeAnalysisOnActiveFile : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RunCodeAnalysisOnOpenFiles', enabled ? onRunCodeAnalysisOnOpenFiles : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RunCodeAnalysisOnAllFiles', enabled ? onRunCodeAnalysisOnAllFiles : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RemoveCodeAnalysisProblems', enabled ? onRemoveCodeAnalysisProblems : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RemoveAllCodeAnalysisProblems', enabled ? onRemoveAllCodeAnalysisProblems : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.FixThisCodeAnalysisProblem', enabled ? onFixThisCodeAnalysisProblem : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.FixAllTypeCodeAnalysisProblems', enabled ? onFixAllTypeCodeAnalysisProblems : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.FixAllCodeAnalysisProblems', enabled ? onFixAllCodeAnalysisProblems : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.DisableAllTypeCodeAnalysisProblems', enabled ? onDisableAllTypeCodeAnalysisProblems : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowCodeAnalysisDocumentation', enabled ? (uri) => vscode.env.openExternal(uri) : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('cpptools.activeConfigName', enabled ? onGetActiveConfigName : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('cpptools.activeConfigCustomVariable', enabled ? onGetActiveConfigCustomVariable : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('cpptools.setActiveConfigName', enabled ? onSetActiveConfigName : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('cpptools.waitForTagParsing', enabled ? onWaitForTagParsing : () => true));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RestartIntelliSenseForFile', enabled ? onRestartIntelliSenseForFile : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.GenerateDoxygenComment', enabled ? onGenerateDoxygenComment : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.CreateDeclarationOrDefinition', enabled ? onCreateDeclarationOrDefinition : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.CopyDeclarationOrDefinition', enabled ? onCopyDeclarationOrDefinition : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.RescanCompilers', enabled ? onRescanCompilers : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.AddMissingInclude', enabled ? onAddMissingInclude : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ExtractToFunction', enabled ? () => onExtractToFunction(false, false) : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ExtractToFreeFunction', enabled ? () => onExtractToFunction(true, false) : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ExtractToMemberFunction', enabled ? () => onExtractToFunction(false, true) : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ExpandSelection', enabled ? (r: Range) => onExpandSelection(r) : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ShowCopilotHover', enabled ? () => onCopilotHover() : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.SetVsDeveloperEnvironment', enabled ? onSetVsDeveloperEnvironment : onDisabledCommand));
    commandDisposables.push(vscode.commands.registerCommand('C_Cpp.ClearVsDeveloperEnvironment', enabled ? onClearVsDeveloperEnvironment : onDisabledCommand));
}

function onDisabledCommand() {
    const message: string = localize(
        {
            key: "on.disabled.command",
            comment: [
                "Markdown text between `` should not be translated or localized (they represent literal text) and the capitalization, spacing, and punctuation (including the ``) should not be altered."
            ]
        },
        "IntelliSense-related commands cannot be executed when `C_Cpp.intelliSenseEngine` is set to `disabled`.");
    return vscode.window.showWarningMessage(message);
}

async function onRestartIntelliSenseForFile() {
    const activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    if (!activeEditor || !util.isCpp(activeEditor.document)) {
        return;
    }
    return clients.ActiveClient.restartIntelliSenseForFile(activeEditor.document);
}

function getEditorPath(fileName: string): string {
    let bestRealRoot: string | undefined;
    let bestRootPath: string | undefined;
    clients.forEach(client => {
        if (!client.RootRealPath) {
            return;
        }
        const relativePath: string = path.relative(client.RootRealPath, fileName);
        const isUnderRoot: boolean = relativePath === "" ||
            (relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath));
        if (isUnderRoot && (!bestRealRoot || client.RootRealPath.length > bestRealRoot.length)) {
            bestRealRoot = client.RootRealPath;
            bestRootPath = client.RootPath;
        }
    });
    return bestRealRoot && bestRootPath ? path.join(bestRootPath, path.relative(bestRealRoot, fileName)) : fileName;
}

interface TranslationUnitQuickPickItem extends vscode.QuickPickItem {
    translationUnit: string;
}

async function onSelectTranslationUnit(): Promise<void> {
    const activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    if (!activeEditor || !util.isCpp(activeEditor.document)) {
        return;
    }

    const client: Client = clients.ActiveClient;
    const result = await (async () => {
        const tokenSource: vscode.CancellationTokenSource = new vscode.CancellationTokenSource();
        try {
            const candidatesPromise = client.getTranslationUnitSourceCandidates(activeEditor.document.uri, tokenSource.token);
            const showProgress: boolean = await new Promise<boolean>((resolve, reject) => {
                const timer: NodeJS.Timeout = global.setTimeout(() => resolve(true), 2000);
                void candidatesPromise.then(() => {
                    clearTimeout(timer);
                    resolve(false);
                }, (e) => {
                    clearTimeout(timer);
                    reject(e);
                });
            });

            if (!showProgress) {
                return await candidatesPromise;
            }

            return await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: localize('find.translation.units', 'Finding Translation Units...'),
                cancellable: true
            }, async (_progress, token) => {
                const cancellationListener: vscode.Disposable = token.onCancellationRequested(() => tokenSource.cancel());
                try {
                    return await candidatesPromise;
                } finally {
                    cancellationListener.dispose();
                }
            });
        } catch (e) {
            if (e instanceof vscode.CancellationError) {
                return undefined;
            }
            throw e;
        } finally {
            tokenSource.dispose();
        }
    })();
    if (result === undefined) {
        return;
    }
    if (result.candidates.length === 0) {
        void vscode.window.showInformationMessage(localize('no.translation.units.found', 'No translation units were found for the active file.'));
        return;
    }
    const currentTranslationUnit: string = getEditorPath(result.currentTranslationUnit);
    const items: TranslationUnitQuickPickItem[] = result.candidates.map(candidate => {
        const editorPath: string = getEditorPath(candidate);
        const relativePath: string = vscode.workspace.asRelativePath(vscode.Uri.file(editorPath));
        const directory: string = path.dirname(relativePath);
        const isCurrent: boolean = editorPath === currentTranslationUnit;
        return {
            label: `${isCurrent ? "$(check) " : ""}${path.basename(relativePath)}`,
            description: isCurrent ? localize('current.translation.unit', 'Current translation unit') :
                directory === "." ? undefined : directory,
            detail: editorPath,
            translationUnit: editorPath
        };
    });
    const selection: TranslationUnitQuickPickItem | undefined = await vscode.window.showQuickPick(items, {
        title: localize('select.translation.unit', 'Select a Translation Unit'),
        placeHolder: localize('select.translation.unit.placeholder', 'Select a source file to use as the translation unit'),
        matchOnDescription: true,
        matchOnDetail: true
    });
    if (selection !== undefined) {
        await client.selectTranslationUnit(activeEditor.document.uri, selection.translationUnit);
    }
}

async function onSwitchHeaderSource(): Promise<void> {
    const activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    if (!activeEditor || !util.isCpp(activeEditor.document)) {
        return;
    }

    let rootUri: vscode.Uri | undefined = clients.ActiveClient.RootUri;
    const fileName: string = activeEditor.document.fileName;

    if (!rootUri) {
        rootUri = vscode.Uri.file(path.dirname(fileName)); // When switching without a folder open.
    }

    const switchHeaderSource: (token: vscode.CancellationToken) => Promise<void> = async (token: vscode.CancellationToken) => {
        try {
            let targetFileName: string = await clients.ActiveClient.requestSwitchHeaderSource(rootUri, fileName, token);
            if (!targetFileName) {
                return;
            }
            targetFileName = getEditorPath(targetFileName);
            const document: vscode.TextDocument = await vscode.workspace.openTextDocument(targetFileName);
            await vscode.window.showTextDocument(document).then(undefined, logAndReturn.undefined);
        } catch (e) {
            if (e instanceof vscode.CancellationError) {
                return;
            }
            throw e;
        }
    };

    const tokenSource: vscode.CancellationTokenSource = new vscode.CancellationTokenSource();
    try {
        const switchHeaderSourcePromise: Promise<void> = switchHeaderSource(tokenSource.token);
        const showProgress: boolean = await new Promise<boolean>((resolve, reject) => {
            const timer: NodeJS.Timeout = global.setTimeout(() => resolve(true), 2000);
            void switchHeaderSourcePromise.then(() => {
                clearTimeout(timer);
                resolve(false);
            }, (e) => {
                clearTimeout(timer);
                reject(e);
            });
        });

        if (!showProgress) {
            await switchHeaderSourcePromise;
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: localize('switch.header.source', 'Switching Header/Source...'),
            cancellable: true
        }, async (_progress, token) => {
            const cancellationListener: vscode.Disposable = token.onCancellationRequested(() => tokenSource.cancel());
            try {
                await switchHeaderSourcePromise;
            } finally {
                cancellationListener.dispose();
            }
        });
    } finally {
        tokenSource.dispose();
    }
}

/**
 * Allow the user to select a workspace when multiple workspaces exist and get the corresponding Client back.
 * The resulting client is used to handle some command that was previously invoked.
 */
async function selectClient(): Promise<Client> {
    if (clients.Count === 1) {
        return clients.ActiveClient;
    } else {
        const key: string | undefined = await ui.showWorkspaces(clients.Names);
        if (key !== undefined && key !== "") {
            const client: Client | undefined = clients.get(key);
            if (client) {
                return client;
            } else {
                console.assert("client not found");
            }
        }
        throw new Error(localize("client.not.found", "client not found"));
    }
}

async function onResetDatabase(): Promise<void> {
    return clients.ActiveClient.resetDatabase();
}

async function onResetExtensionState(): Promise<void> {
    const resetLabel: string = localize("reset.extension.state.button", "Reset");
    const answer: string | undefined = await vscode.window.showWarningMessage(
        localize("reset.extension.state.confirm", "Reset the persistent state of the C/C++ extension? This does not change your settings or configuration files."),
        { modal: true }, resetLabel);
    if (answer !== resetLabel) {
        return;
    }
    if (util.extensionContext) {
        await resetMemento(util.extensionContext.globalState);
        await resetMemento(util.extensionContext.workspaceState);
    }
    void vscode.window.showInformationMessage(localize("reset.extension.state.done", "The C/C++ extension state was reset. Reload the window to apply the reset."));
}

async function onRescanCompilers(sender?: any): Promise<void> {
    return clients.ActiveClient.rescanCompilers(sender);
}

async function onAddMissingInclude(): Promise<void> {
    telemetry.logLanguageServerEvent('AddMissingInclude');
}

async function selectIntelliSenseConfiguration(sender?: any): Promise<void> {
    return clients.ActiveClient.promptSelectIntelliSenseConfiguration(sender);
}

async function installCompiler(sender?: any): Promise<void> {
    const telemetryProperties = { sender: util.getSenderType(sender), platform: os.platform(), ranCommand: 'false' };
    const ok = localize('ok', 'OK');
    switch (os.platform()) {
        case "win32":
            showInstallCompilerWalkthrough();
            break;
        case "darwin": {
            const title = localize('install.compiler.mac.title', 'The clang compiler will now be installed');
            const detail = localize('install.compiler.mac.detail', 'You may be prompted to type your password in the VS Code terminal window to authorize the installation.');
            const response = await vscode.window.showInformationMessage(title, { modal: true, detail }, ok);
            if (response === ok) {
                const terminal = vscode.window.createTerminal('Install C++ Compiler');
                terminal.sendText('sudo xcode-select --install');
                terminal.show();
                telemetryProperties.ranCommand = 'true';
            }
            break;
        }
        default: {
            const info = await PlatformInformation.GetPlatformInformation();
            const installCommand = (() => {
                switch (info.distribution?.name) {
                    case 'ubuntu':
                    case 'linuxmint':
                    case 'debian': {
                        return 'sudo sh -c \'apt update ; apt install -y build-essential\'';
                    }
                    case 'centos':
                    case 'fedora':
                    case 'rhel': {
                        return 'sudo sh -c \'yum install -y gcc-c++ gdb\'';
                    }
                    case 'opensuse':
                    case 'opensuse-leap':
                    case 'opensuse-tumbleweed': {
                        return 'sudo sh -c \'zypper refresh ; zypper install gcc-c++ gdb\'';
                    }
                }
                return undefined;
            })();
            if (installCommand) {
                const title = localize('install.compiler.linux.title', 'The gcc compiler will now be installed');
                const detail = localize('install.compiler.linux.detail', 'You may be prompted to type your password in the VS Code terminal window to authorize the installation.');
                const response = await vscode.window.showInformationMessage(title, { modal: true, detail }, ok);
                if (response === ok) {
                    const terminal = vscode.window.createTerminal('Install C++ Compiler');
                    terminal.sendText(installCommand);
                    terminal.show(true);
                    telemetryProperties.ranCommand = 'true';
                }
            }
        }
    }
    telemetry.logLanguageServerEvent('installCompiler', telemetryProperties);
}

async function onSelectConfiguration(config?: string): Promise<void> {
    if (!isFolderOpen()) {
        void vscode.window.showInformationMessage(localize("configuration.select.first", 'Open a folder first to select a configuration.'));
    } else {
        // This only applies to the active client. You cannot change the configuration for
        // a client that is not active since that client's UI will not be visible.
        return clients.ActiveClient.handleConfigurationSelectCommand(config);
    }
}

function onSelectConfigurationProvider(): void {
    if (!isFolderOpen()) {
        void vscode.window.showInformationMessage(localize("configuration.provider.select.first", 'Open a folder first to select a configuration provider.'));
    } else {
        void selectClient().then(client => client.handleConfigurationProviderSelectCommand(), logAndReturn.undefined);
    }
}

function onEditConfigurationJSON(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    telemetry.logLanguageServerEvent("SettingsCommand", { "palette": "json" }, undefined);
    if (!isFolderOpen()) {
        void vscode.window.showInformationMessage(localize('edit.configurations.open.first', 'Open a folder first to edit configurations'));
    } else {
        void selectClient().then(client => client.handleConfigurationEditJSONCommand(viewColumn), logAndReturn.undefined);
    }
}

function onEditConfigurationUI(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    telemetry.logLanguageServerEvent("SettingsCommand", { "palette": "ui" }, undefined);
    if (!isFolderOpen()) {
        void vscode.window.showInformationMessage(localize('edit.configurations.open.first', 'Open a folder first to edit configurations'));
    } else {
        void selectClient().then(client => client.handleConfigurationEditUICommand(viewColumn), logAndReturn.undefined);
    }
}

function onEditConfiguration(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    if (!isFolderOpen()) {
        void vscode.window.showInformationMessage(localize('edit.configurations.open.first', 'Open a folder first to edit configurations'));
    } else {
        void selectClient().then(client => client.handleConfigurationEditCommand(viewColumn), logAndReturn.undefined);
    }
}

function onGenerateEditorConfig(): void {
    if (!isFolderOpen()) {
        const settings: CppSettings = new CppSettings();
        void settings.generateEditorConfig();
    } else {
        void selectClient().then(client => {
            const settings: CppSettings = new CppSettings(client.RootUri);
            void settings.generateEditorConfig();
        }).catch(logAndReturn.undefined);
    }
}

async function onGoToNextDirectiveInGroup(): Promise<void> {
    return getActiveClient().handleGoToDirectiveInGroup(true);
}

async function onGoToPrevDirectiveInGroup(): Promise<void> {
    return getActiveClient().handleGoToDirectiveInGroup(false);
}

async function onRunCodeAnalysisOnActiveFile(): Promise<void> {
    if (activeDocument) {
        await vscode.commands.executeCommand("workbench.action.files.saveAll");
        return getActiveClient().handleRunCodeAnalysisOnActiveFile();
    }
}

async function onRunCodeAnalysisOnOpenFiles(): Promise<void> {
    if (openFileVersions.size > 0) {
        await vscode.commands.executeCommand("workbench.action.files.saveAll");
        return getActiveClient().handleRunCodeAnalysisOnOpenFiles();
    }
}

async function onRunCodeAnalysisOnAllFiles(): Promise<void> {
    await vscode.commands.executeCommand("workbench.action.files.saveAll");
    return getActiveClient().handleRunCodeAnalysisOnAllFiles();
}

async function onRemoveAllCodeAnalysisProblems(): Promise<void> {
    return getActiveClient().handleRemoveAllCodeAnalysisProblems();
}

async function onRemoveCodeAnalysisProblems(refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
    return getActiveClient().handleRemoveCodeAnalysisProblems(refreshSquigglesOnSave, identifiersAndUris);
}

// Needed due to https://github.com/microsoft/vscode/issues/148723 .
const codeActionAbortedString: string = localize('code.action.aborted', "The code analysis fix could not be applied because the document has changed.");

async function onFixThisCodeAnalysisProblem(version: number, workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
    if (identifiersAndUris.length < 1) {
        return;
    }
    const codeActions: CodeActionDiagnosticInfo[] | undefined = codeAnalysisFileToCodeActions.get(identifiersAndUris[0].uri);
    if (codeActions === undefined) {
        return;
    }
    for (const codeAction of codeActions) {
        if (codeAction.code === identifiersAndUris[0].identifiers[0].code && rangeEquals(codeAction.range, identifiersAndUris[0].identifiers[0].range)) {
            if (version !== codeAction.version) {
                void vscode.window.showErrorMessage(codeActionAbortedString);
                return;
            }
            break;
        }
    }
    return getActiveClient().handleFixCodeAnalysisProblems(workspaceEdit, refreshSquigglesOnSave, identifiersAndUris);
}

async function onFixAllTypeCodeAnalysisProblems(type: string, version: number, workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
    if (version === codeAnalysisCodeToFixes.get(type)?.version) {
        return getActiveClient().handleFixCodeAnalysisProblems(workspaceEdit, refreshSquigglesOnSave, identifiersAndUris);
    }
    void vscode.window.showErrorMessage(codeActionAbortedString);
}

async function onFixAllCodeAnalysisProblems(version: number, workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
    if (version === codeAnalysisAllFixes.version) {
        return getActiveClient().handleFixCodeAnalysisProblems(workspaceEdit, refreshSquigglesOnSave, identifiersAndUris);
    }
    void vscode.window.showErrorMessage(codeActionAbortedString);
}

async function onDisableAllTypeCodeAnalysisProblems(code: string, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
    return getActiveClient().handleDisableAllTypeCodeAnalysisProblems(code, identifiersAndUris);
}

async function onCopyDeclarationOrDefinition(args?: any): Promise<void> {
    const sender: any | undefined = util.isString(args?.sender) ? args.sender : args;
    const properties: Record<string, string> = {
        sender: util.getSenderType(sender)
    };
    telemetry.logLanguageServerEvent('CopyDeclDefn', properties);
    return getActiveClient().handleCreateDeclarationOrDefinition(true, args?.range);
}

async function onCreateDeclarationOrDefinition(args?: any): Promise<void> {
    const sender: any | undefined = util.isString(args?.sender) ? args.sender : args;
    const properties: Record<string, string> = {
        sender: util.getSenderType(sender)
    };
    telemetry.logLanguageServerEvent('CreateDeclDefn', properties);
    return getActiveClient().handleCreateDeclarationOrDefinition(false, args?.range);
}

async function onExtractToFunction(extractAsGlobal: boolean, extractAsMemberFunction: boolean): Promise<void> {
    if (extractAsGlobal) {
        telemetry.logLanguageServerEvent('ExtractToFreeFunction');
    } else if (extractAsMemberFunction) {
        telemetry.logLanguageServerEvent('ExtractToMemberFunction');
    } else {
        telemetry.logLanguageServerEvent('ExtractToFunction');
    }
    return getActiveClient().handleExtractToFunction(extractAsGlobal);
}

function onExpandSelection(r: Range) {
    const activeTextEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    if (activeTextEditor) {
        activeTextEditor.selection = new vscode.Selection(new vscode.Position(r.start.line, r.start.character), new vscode.Position(r.end.line, r.end.character));
        telemetry.logLanguageServerEvent('ExpandSelection');
    }
}

async function onAddToIncludePath(path: string): Promise<void> {
    if (isFolderOpen()) {
        // This only applies to the active client. It would not make sense to add the include path
        // suggestion to a different workspace.
        return clients.ActiveClient.handleAddToIncludePathCommand(path);
    }
}

function onEnableSquiggles(): void {
    // This only applies to the active client.
    const settings: CppSettings = new CppSettings(clients.ActiveClient.RootUri);
    void settings.update<string>("errorSquiggles", "enabled");
}

function onDisableSquiggles(): void {
    // This only applies to the active client.
    const settings: CppSettings = new CppSettings(clients.ActiveClient.RootUri);
    void settings.update<string>("errorSquiggles", "disabled");
}

function onToggleDimInactiveRegions(): void {
    // This only applies to the active client.
    const settings: CppSettings = new CppSettings(clients.ActiveClient.RootUri);
    void settings.update<boolean>("dimInactiveRegions", !settings.dimInactiveRegions);
}

function onToggleTypeSizeAndAlignment(): Thenable<void> {
    // This only applies to the active client.
    const settings: CppSettings = new CppSettings(clients.ActiveClient.RootUri);
    return settings.update<boolean>("hoverShowTypeSizeAndAlignment", !settings.hoverShowTypeSizeAndAlignment);
}

function onFoldAllInactiveRegions(): Promise<void> {
    const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    return editor ? clients.getClientFor(editor.document.uri).foldAllInactiveRegions() : Promise.resolve();
}

function onUnfoldAllInactiveRegions(): Promise<void> {
    const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    return editor ? clients.getClientFor(editor.document.uri).unfoldAllInactiveRegions() : Promise.resolve();
}

function onPauseParsing(): void {
    void clients.ActiveClient.pauseParsing().catch(logAndReturn.undefined);
}

function onResumeParsing(): void {
    void clients.ActiveClient.resumeParsing().catch(logAndReturn.undefined);
}

function onPauseCodeAnalysis(): void {
    void clients.ActiveClient.PauseCodeAnalysis().catch(logAndReturn.undefined);
}

function onResumeCodeAnalysis(): void {
    void clients.ActiveClient.ResumeCodeAnalysis().catch(logAndReturn.undefined);
}

function onCancelCodeAnalysis(): void {
    void clients.ActiveClient.CancelCodeAnalysis().catch(logAndReturn.undefined);
}

function onShowActiveCodeAnalysisCommands(): Promise<void> {
    return clients.ActiveClient.handleShowActiveCodeAnalysisCommands();
}

function onShowIdleCodeAnalysisCommands(): Promise<void> {
    return clients.ActiveClient.handleShowIdleCodeAnalysisCommands();
}

function onShowReferencesProgress(): void {
    void clients.ActiveClient.handleReferencesIcon().catch(logAndReturn.undefined);
}

async function onFindAllReferences(uri: vscode.Uri, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.Location[] | undefined> {
    if (!uri || !position) {
        throw new Error("C_Cpp.FindAllReferences requires both a uri and position.");
    }

    const client: Client = clients.getClientFor(uri);
    if (!(client instanceof DefaultClient)) {
        return undefined;
    }

    const result = await sendFindAllReferencesRequest(client, uri, position, token ?? CancellationToken.None);
    return result?.locations;
}

async function onGoToDefinition(uri: vscode.Uri, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.Location[] | undefined> {
    if (!uri || !position) {
        throw new Error("C_Cpp.GoToDefinition requires both a uri and position.");
    }

    const client: Client = clients.getClientFor(uri);
    if (!(client instanceof DefaultClient)) {
        return undefined;
    }

    return sendGoToDefinitionRequest(client, uri, position, token ?? CancellationToken.None);
}

async function onPrepareCallHierarchy(uri: vscode.Uri, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.CallHierarchyItem[] | undefined> {
    if (!uri || !position) {
        throw new Error("C_Cpp.PrepareCallHierarchy requires both a uri and position.");
    }

    const client: Client = clients.getClientFor(uri);
    if (!(client instanceof DefaultClient)) {
        return undefined;
    }

    return sendPrepareCallHierarchyRequest(client, uri, position, token ?? CancellationToken.None);
}

async function onCallHierarchyCallsTo(item: vscode.CallHierarchyItem, token?: vscode.CancellationToken): Promise<vscode.CallHierarchyIncomingCall[] | undefined> {
    if (!item) {
        throw new Error("C_Cpp.CallHierarchyCallsTo requires an item.");
    }

    const client: Client = clients.getClientFor(item.uri);
    if (!(client instanceof DefaultClient)) {
        return undefined;
    }

    return sendCallHierarchyCallsToRequest(client, item, token ?? CancellationToken.None);
}

async function onCallHierarchyCallsFrom(item: vscode.CallHierarchyItem, token?: vscode.CancellationToken): Promise<vscode.CallHierarchyOutgoingCall[] | undefined> {
    if (!item) {
        throw new Error("C_Cpp.CallHierarchyCallsFrom requires an item.");
    }

    const client: Client = clients.getClientFor(item.uri);
    if (!(client instanceof DefaultClient)) {
        return undefined;
    }

    return sendCallHierarchyCallsFromRequest(client, item, token ?? CancellationToken.None);
}

function onToggleRefGroupView(): void {
    // Set context to switch icons
    const client: Client = getActiveClient();
    client.toggleReferenceResultsView();
}

function onTakeSurvey(): void {
    telemetry.logLanguageServerEvent("onTakeSurvey");
    const uri: vscode.Uri = vscode.Uri.parse(`https://aka.ms/vcvscodesurvey`);
    void vscode.commands.executeCommand('vscode.open', uri);
}

function onVcpkgOnlineHelpSuggested(dummy?: any): void {
    telemetry.logLanguageServerEvent('vcpkgAction', { 'source': dummy ? 'CodeAction' : 'CommandPalette', 'action': 'vcpkgOnlineHelpSuggested' });
    const uri: vscode.Uri = vscode.Uri.parse(`https://aka.ms/vcpkg`);
    void vscode.commands.executeCommand('vscode.open', uri);
}

async function onVcpkgClipboardInstallSuggested(ports?: string[]): Promise<void> {
    let source: string;
    if (ports && ports.length) {
        source = 'CodeAction';
    } else {
        source = 'CommandPalette';
        // Glob up all existing diagnostics for missing includes and look them up in the vcpkg database
        const missingIncludeLocations: [vscode.TextDocument, number[]][] = [];
        vscode.languages.getDiagnostics().forEach(uriAndDiagnostics => {
            // Extract textDocument
            const textDocument: vscode.TextDocument | undefined = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === uriAndDiagnostics[0].fsPath);
            if (!textDocument) {
                return;
            }

            // Extract lines numbers for missing include diagnostics
            let lines: number[] = uriAndDiagnostics[1].filter(isMissingIncludeDiagnostic).map<number>(d => d.range.start.line);
            if (!lines.length) {
                return;
            }

            // Filter duplicate lines
            lines = lines.filter((line: number, index: number) => {
                const foundIndex: number = lines.indexOf(line);
                return foundIndex === index;
            });

            missingIncludeLocations.push([textDocument, lines]);
        });
        if (!missingIncludeLocations.length) {
            return;
        }

        // Queue look ups in the vcpkg database for missing ports; filter out duplicate results
        const portsPromises: Promise<string[]>[] = [];
        missingIncludeLocations.forEach(docAndLineNumbers => {
            docAndLineNumbers[1].forEach(line => {
                portsPromises.push(lookupIncludeInVcpkg(docAndLineNumbers[0], line));
            });
        });
        ports = ([] as string[]).concat(...await Promise.all(portsPromises));
        if (!ports.length) {
            return;
        }
        const ports2: string[] = ports;
        ports = ports2.filter((port: string, index: number) => ports2.indexOf(port) === index);
    }

    let installCommand: string = 'vcpkg install';
    ports.forEach(port => installCommand += ` ${port}`);
    telemetry.logLanguageServerEvent('vcpkgAction', { 'source': source, 'action': 'vcpkgClipboardInstallSuggested', 'ports': ports.toString() });

    await vscode.env.clipboard.writeText(installCommand);
}

function onGenerateDoxygenComment(arg: DoxygenCodeActionCommandArguments): Promise<void> {
    return getActiveClient().handleGenerateDoxygenComment(arg);
}

function onSetActiveConfigName(configurationName: string): Thenable<void> {
    return clients.ActiveClient.setCurrentConfigName(configurationName);
}

function onGetActiveConfigName(): Thenable<string | undefined> {
    return clients.ActiveClient.getCurrentConfigName();
}

function onGetActiveConfigCustomVariable(variableName: string): Thenable<string> {
    return clients.ActiveClient.getCurrentConfigCustomVariable(variableName);
}

async function onWaitForTagParsing(timeout: number, token: vscode.CancellationToken): Promise<boolean> {
    return clients.getDefaultClient().waitForTagParsing(timeout, token);
}

function onLogDiagnostics(): Promise<void> {
    return clients.ActiveClient.logDiagnostics();
}

function onRescanWorkspace(): Promise<void> {
    return clients.ActiveClient.rescanFolder();
}

function onShowRefCommand(arg?: TreeNode): void {
    if (!arg) {
        return;
    }
    const { node } = arg;
    if (node === NodeType.reference) {
        const { referenceLocation } = arg;
        if (referenceLocation) {
            void vscode.window.showTextDocument(referenceLocation.uri, {
                selection: referenceLocation.range.with({ start: referenceLocation.range.start, end: referenceLocation.range.end })
            }).then(undefined, logAndReturn.undefined);
        }
    } else if (node === NodeType.fileWithPendingRef) {
        const { fileUri } = arg;
        if (fileUri) {
            void vscode.window.showTextDocument(fileUri).then(undefined, logAndReturn.undefined);
        }
    }
}

function reportMacCrashes(): void {
    if (process.platform === "darwin") {
        prevMacCrashFile = "";
        const home: string = os.homedir();
        const crashFolder: string = path.resolve(home, "Library/Logs/DiagnosticReports");
        fs.stat(crashFolder, (err) => {
            const crashObject: Record<string, string> = {};
            if (err?.code) {
                // If the directory isn't there, we have a problem...
                crashObject["errCode"] = err.code;
                telemetry.logLanguageServerEvent("MacCrash", crashObject);
                return;
            }

            // vscode.workspace.createFileSystemWatcher only works in workspace folders.
            try {
                fs.watch(crashFolder, (event, filename) => {
                    if (event !== "rename") {
                        return;
                    }
                    if (!filename || filename === prevMacCrashFile) {
                        return;
                    }
                    prevMacCrashFile = filename;
                    if (!filename.startsWith("cpptools")) {
                        return;
                    }
                    // Wait 5 seconds to allow time for the crash log to finish being written.
                    setTimeout(() => {
                        fs.readFile(path.resolve(crashFolder, filename), 'utf8', (err, data) => {
                            if (err) {
                                // Try again?
                                fs.readFile(path.resolve(crashFolder, filename), 'utf8', handleMacCrashFileRead);
                                return;
                            }
                            handleMacCrashFileRead(err, data);
                        });
                    }, 5000);
                });
            } catch {
                // The file watcher limit is hit (may not be possible on Mac, but just in case).
            }
        });
    }
}

export function usesCrashHandler(): boolean {
    if (os.platform() === "darwin") {
        if (os.arch() === "arm64") {
            return true;
        } else {
            const releaseParts: string[] = os.release().split(".");
            if (releaseParts.length >= 1) {
                // Avoid potentially intereferring with the older macOS crash handler.
                return parseInt(releaseParts[0]) >= 19;
            }
            return true;
        }
    }
    return os.platform() !== "win32" && os.arch() === "x64";
}

export function watchForCrashes(crashDirectory: string): void {
    if (crashDirectory !== "") {
        fs.stat(crashDirectory, (err) => {
            const crashObject: Record<string, string> = {};
            if (err?.code) {
                // If the directory isn't there, we have a problem...
                crashObject["errCode"] = err.code;
                telemetry.logLanguageServerEvent("CppCrash", crashObject);
                return;
            }

            // vscode.workspace.createFileSystemWatcher only works in workspace folders.
            try {
                fs.watch(crashDirectory, (event, filename) => {
                    if (event !== "change") {
                        return;
                    }
                    if (!filename || !filename.startsWith("cpptools")) {
                        return;
                    }
                    const crashPath: string = path.resolve(crashDirectory, filename);
                    if (pendingCppCrashPaths.has(crashPath)) {
                        return;
                    }
                    pendingCppCrashPaths.add(crashPath);
                    const crashDate: Date = new Date();
                    isWritingCrashCallStack = true;

                    // Wait 5 seconds to allow time for the crash log to finish being written.
                    setTimeout(() => {
                        pendingCppCrashPaths.delete(crashPath);
                        isWritingCrashCallStack = pendingCppCrashPaths.size > 0;
                        fs.readFile(crashPath, 'utf8', (err, data) => {
                            void handleCrashFileRead(crashDirectory, filename, crashDate, err, data);
                        });
                    }, 5000);
                });
            } catch {
                // The file watcher limit is hit (may not be possible on Mac, but just in case).
            }
        });
    }
}

let previousCrashData: string;
let previousCrashCount: number = 0;

function logCrashTelemetry(data: string, type: string, crashLog?: string): void {
    const crashObject: Record<string, string> = {};
    const crashCountObject: Record<string, number> = {};
    crashObject.CrashingThreadCallStack = data;
    if (crashLog !== undefined) {
        crashObject.CrashLog = crashLog;
    }
    previousCrashCount = data === previousCrashData ? previousCrashCount + 1 : 0;
    previousCrashData = data;
    crashCountObject.CrashCount = previousCrashCount + 1;
    telemetry.logLanguageServerEvent(type, crashObject, crashCountObject);
}

function logMacCrashTelemetry(data: string): void {
    logCrashTelemetry(data, "MacCrash");
}

function logCppCrashTelemetry(data: string, crashLog?: string): void {
    logCrashTelemetry(data, "CppCrash", crashLog);
}

function handleMacCrashFileRead(err: NodeJS.ErrnoException | undefined | null, data: string): void {
    if (err) {
        return logMacCrashTelemetry("readFile: " + err.code);
    }

    // Extract the crashing process version, because the version might not match
    // if multiple VS Codes are running with different extension versions.
    let binaryVersion: string = "";
    const startVersion: number = data.indexOf("Version:");
    if (startVersion >= 0) {
        data = data.substring(startVersion);
        const binaryVersionMatches: string[] | null = data.match(/^Version:\s*(\d*\.\d*\.\d*\.\d*|\d)/);
        binaryVersion = binaryVersionMatches && binaryVersionMatches.length > 1 ? binaryVersionMatches[1] : "";
    }

    // Extract any message indicating missing dynamically loaded symbols.
    let dynamicLoadError: string = "";
    const dynamicLoadErrorStart: string = "Dyld Error Message:";
    const startDynamicLoadError: number = data.indexOf(dynamicLoadErrorStart);
    if (startDynamicLoadError >= 0) {
        // Scan until the next blank line.
        const dynamicLoadErrorEnd: string = "\n\n";
        const endDynamicLoadError: number = data.indexOf(dynamicLoadErrorEnd, startDynamicLoadError);
        if (endDynamicLoadError >= 0) {
            dynamicLoadError = data.substring(startDynamicLoadError, endDynamicLoadError);
            if (dynamicLoadError.includes("/")) {
                dynamicLoadError = "<dyld error>";
            }
            dynamicLoadError += "\n\n";
        }
    }

    // Extract the crashing thread's call stack.
    const crashStart: string = " Crashed:";
    let startCrash: number = data.indexOf(crashStart);
    if (startCrash < 0) {
        return logMacCrashTelemetry(dynamicLoadError + "No crash start");
    }
    startCrash += crashStart.length + 1; // Skip past crashStart.
    let endCrash: number = data.indexOf("Thread ", startCrash);
    if (endCrash < 0) {
        endCrash = data.length - 1; // Not expected, but just in case.
    }
    if (endCrash <= startCrash) {
        return logMacCrashTelemetry(dynamicLoadError + "No crash end");
    }
    data = data.substring(startCrash, endCrash);

    // Get rid of the memory addresses (which breaks being able get a hit count for each crash call stack).
    data = data.replace(/0x................ /g, "");
    data = data.replace(/0x1........ \+ 0/g, "");

    // Get rid of the process names on each line and just add it to the start.
    const processNames: string[] = ["cpptools-srv2", "cpptools-srv", "cpptools-wordexp", "cpptools",
        // Since only crash logs that start with "cpptools" are reported, the cases below would only occur
        // if the crash were to happen before the new process had fully started and renamed itself.
        "clang-tidy", "clang-format", "clang", "gcc"];
    let processNameFound: boolean = false;
    for (const processName of processNames) {
        if (data.includes(processName)) {
            data = data.replace(new RegExp(processName + "\\s+", "g"), "");
            data = `${processName}\t${binaryVersion}\n${data}`;
            processNameFound = true;
            break;
        }
    }
    if (!processNameFound) {
        // Not expected, but just in case a new binary gets added.
        // Warning: Don't use ??? because that is checked below.
        data = `cpptools??\t${binaryVersion}\n${data}`;
    }

    // Remove runtime lines because they can be different on different machines.
    const lines: string[] = data.split("\n");
    data = "";
    lines.forEach((line: string) => {
        if (!line.includes(".dylib") && !line.includes("???")) {
            line = line.replace(/^\d+\s+/, ""); // Remove <numbers><spaces> from the start of the line.
            line = line.replace(/std::__1::/g, "std::"); // __1:: is not helpful.
            if (line.includes("/")) {
                data += "<path>\n";
            } else {
                data += line + "\n";
            }
        }
    });
    data = data.trimRight();

    // Prepend the dynamic load error.
    data = dynamicLoadError + data;

    if (data.length > 8192) { // The API has an 8k limit.
        data = data.substring(0, 8189) + "...";
    }

    logMacCrashTelemetry(data);
}

const regex: RegExp = /(key|token|sig|secret|signature|password|passwd|pwd|android:value)[^a-zA-Z0-9]/i;
function containsFilteredTelemetryData(str: string): boolean {
    return regex.test(str);
}

// Non-null fault addresses are randomized by ASLR (and use-after-free/wild pointers vary run to
// run), so embedding the raw value in CrashingThreadCallStack would fragment crash buckets and
// make CrashCount meaningless. Preserve near-null addresses (typical null-pointer dereferences,
// which are stable and useful for bucketing), but replace arbitrary addresses with a stable
// placeholder so identical crashes still de-duplicate.
function bucketSignalAddress(address: string): string {
    let value: bigint;
    try {
        value = BigInt(address.trim());
    } catch {
        return address; // Not a parseable address; leave it untouched.
    }
    // 0x10000 (64 KB) covers null plus small member/array offsets off a null pointer.
    return value < 0x10000n ? address : "<non-null>";
}

// An unsymbolized frame is reported as a raw runtime address. Addresses in the fixed-base main
// executable (non-PIE on Linux) stay constant across runs and are useful for bucketing, but
// addresses in the ASLR-randomized shared-library/mmap region (Linux 0x7f..., and on macOS the
// PIE main image and dyld shared cache) shift every launch and would fragment crash buckets. Keep
// the low, fixed addresses but replace high (relocated) ones with a stable placeholder. 4 GB is a
// safe cut: a non-PIE executable's own code loads well below it, while the relocated region is far
// above it.
function bucketFrameAddress(address: string): string {
    let value: bigint;
    try {
        value = BigInt(address.trim());
    } catch {
        return address; // Not a parseable address; leave it untouched.
    }
    return value < 0x100000000n ? address : "<relocated>";
}

async function handleCrashFileRead(crashDirectory: string, crashFile: string, crashDate: Date, err: NodeJS.ErrnoException | undefined | null, data: string): Promise<void> {
    if (err) {
        if (err.code === "ENOENT") {
            return; // ignore known issue
        }
        return logCppCrashTelemetry("readFile: " + err.code);
    }
    if (data.length === 0) {
        return;
    }

    const lines: string[] = data.split("\n");
    let signalInfo: string;
    const processName: string = (crashFile.startsWith("cpptools-srv2") ? "cpptools-srv2 process" :
        crashFile.startsWith("cpptools-srv") ? "cpptools-srv process" :
            crashFile.startsWith("cpptools-wordexp") ? "cpptools-wordexp process" : "cpptools process") + "\n";
    const filtPath: string | null = which.sync("c++filt", { nothrow: true });
    const isMac: boolean = process.platform === "darwin";
    const startStr: string = isMac ? " _" : "<";
    const offsetStr: string = isMac ? " + " : "+";
    const endOffsetStr: string = isMac ? " " : " <";
    let signalType: string;
    let crashLog: string = "";
    let crashStackStartLine: number = 0;
    if (lines[0] === "LOG") {
        let crashLogLine: number = 1;
        for (; crashLogLine < lines.length; ++crashLogLine) {
            let pendingCrashLogLine = lines[crashLogLine];
            if (pendingCrashLogLine === "ENDLOG") {
                break;
            }
            pendingCrashLogLine += "\n";
            if (containsFilteredTelemetryData(pendingCrashLogLine)) {
                crashLog += "?\n";
            } else {
                crashLog += pendingCrashLogLine;
            }
        }
        crashLog = crashLog.trimEnd();
        crashStackStartLine = ++crashLogLine;
    }
    if (lines[crashStackStartLine].startsWith("SIG")) {
        signalType = `${lines[crashStackStartLine]}\n`;
        const siCodeRaw: string | undefined = lines[crashStackStartLine + 1];
        const siAddrRaw: string | undefined = lines[crashStackStartLine + 2];
        const siCode: string = siCodeRaw?.trim() ?? "";
        const siAddr: string = siAddrRaw?.trim() ?? "";
        const signalInfoParts: string[] = [];
        if (siCode.length > 0) {
            signalInfoParts.push(`si_code=${siCode}`);
        }
        if (siAddr.length > 0) {
            signalInfoParts.push(`si_addr=${bucketSignalAddress(siAddr)}`);
        }
        signalInfo = signalInfoParts.length > 0 ? `${signalInfoParts.join(", ")}\n` : "";
        // Only advance past the header lines that actually exist so a missing si_code/si_addr
        // line does not cause the first stack frame to be skipped.
        crashStackStartLine += 1 + (siCodeRaw !== undefined ? 1 : 0) + (siAddrRaw !== undefined ? 1 : 0);
    } else {
        // The signal type may fail to be written.
        // Intentionally different from SIGUNKNOWN from cpptools,
        // and not SIG-? to avoid matching the regex in containsFilteredTelemetryData.
        signalType = "SIGMISSING\n";
        signalInfo = "";
    }
    data = processName + signalType + signalInfo;
    let crashCallStack: string = "";
    let validFrameFound: boolean = false;
    for (let lineNum: number = crashStackStartLine; lineNum < lines.length - 3; ++lineNum) { // skip last lines
        const line: string = lines[lineNum];
        const startPos: number = line.indexOf(startStr);
        let pendingCallStack: string = "";
        if (startPos === -1 || line[startPos + (isMac ? 1 : 4)] === "+") {
            const startAddressPos: number = line.indexOf("0x");
            const endAddressPos: number = line.indexOf(endOffsetStr, startAddressPos + 2);
            if (startAddressPos === -1 || endAddressPos === -1 || startAddressPos >= endAddressPos) {
                pendingCallStack = "Unexpected offset\n";
            } else {
                let pendingAddressData: string = bucketFrameAddress(line.substring(startAddressPos, endAddressPos)) + "\n";
                if (containsFilteredTelemetryData(pendingAddressData)) {
                    pendingAddressData = "?\n";
                }
                pendingCallStack = pendingAddressData;
            }
        } else {
            const offsetPos: number = line.indexOf(offsetStr, startPos + startStr.length);
            if (offsetPos === -1) {
                pendingCallStack = "Missing offsetStr\n";
            } else {
                const startPos2: number = startPos + 1;
                let funcStr: string = line.substring(startPos2, offsetPos);
                let origFuncStr: string = "";
                if (filtPath && filtPath.length !== 0) {
                    let ret: util.ProcessReturnType | undefined = await util.spawnChildProcess(filtPath, ["--no-strip-underscore", funcStr], undefined, true).catch(logAndReturn.undefined);
                    if (ret?.output === funcStr) {
                        ret = await util.spawnChildProcess(filtPath, [funcStr], undefined, true).catch(logAndReturn.undefined);
                    }
                    if (ret !== undefined && ret.succeeded && !ret.output.startsWith("Could not open input file")) {
                        origFuncStr = funcStr;
                        funcStr = ret.output;
                        funcStr = funcStr.replace(/std::(?:__1|__cxx11)/g, "std"); // simplify std namespaces.
                        funcStr = funcStr.replace(/std::basic_/g, "std::");
                        funcStr = funcStr.replace(/ >/g, ">");
                        funcStr = funcStr.replace(/, std::(?:allocator|char_traits)<char>/g, "");
                        funcStr = funcStr.replace(/<char>/g, "");
                        funcStr = funcStr.replace(/, std::allocator<std::string>/g, "");
                    }
                }
                if (!validFrameFound && (funcStr.startsWith("crash_handler(") || funcStr.startsWith("terminate_handler(") || funcStr.startsWith("_sigtramp"))) {
                    continue; // Skip these on early frames.
                }
                validFrameFound = true;

                let pendingOffset: string = offsetStr;
                const offsetPos2: number = offsetPos + offsetStr.length;
                // Compute pendingOffset.
                if (isMac) {
                    pendingOffset += line.substring(offsetPos2);
                } else {
                    const endPos: number = line.indexOf(">", offsetPos2);
                    if (endPos === -1) {
                        pendingOffset += "<Missing > >"; // unexpected
                    } else {
                        pendingOffset += line.substring(offsetPos2, endPos);
                    }
                }
                pendingOffset += "\n";
                pendingCallStack = funcStr + pendingOffset;
                if (containsFilteredTelemetryData(pendingCallStack)) {
                    if (origFuncStr.length > 0 && origFuncStr !== funcStr) {
                        pendingCallStack = origFuncStr + pendingOffset;
                        if (containsFilteredTelemetryData(pendingCallStack)) {
                            pendingCallStack = "?\n";
                        }
                    } else {
                        pendingCallStack = "?\n";
                    }
                    if (pendingCallStack === "?\n") {
                        const pendingCallStackWithOffset: string = `?${pendingOffset}`;
                        if (!containsFilteredTelemetryData(pendingCallStackWithOffset)) {
                            pendingCallStack = pendingCallStackWithOffset;
                        }
                    }
                }
            }
        }
        if (data.length + crashCallStack.length + pendingCallStack.length > 8191) { // The API has an 8k limit.
            crashCallStack += "…";
            break;
        }
        crashCallStack += pendingCallStack;
    }

    crashCallStack = crashCallStack.trimEnd();

    if (crashCallStack !== prevCppCrashCallStackData) {
        prevCppCrashCallStackData = crashCallStack;

        if (lines.length >= 6 && util.getLoggingLevel() >= 1) {
            getCrashCallStacksChannel().appendLine(`\n${processName}${crashDate.toLocaleString()}\n${signalType}${signalInfo}${crashCallStack}${crashLog.length > 0 ? "\n\n" + crashLog : ""}`);
        }
    }

    data += crashCallStack;

    logCppCrashTelemetry(data, crashLog);

    await util.deleteFile(path.resolve(crashDirectory, crashFile)).catch(logAndReturn.undefined);
    if (crashFile === "cpptools.txt") {
        void util.deleteDirectory(crashDirectory).catch(logAndReturn.undefined);
    }
}

export function deactivate(): Thenable<void> {
    clients.timeTelemetryCollector.clear();
    telemetry.logLanguageServerEvent("LanguageServerShutdown");
    clearInterval(intervalTimer);
    commandDisposables.forEach(d => d.dispose());
    disposables.forEach(d => d.dispose());
    languageConfigurations.forEach(d => d.dispose());
    ui.dispose();
    if (codeActionProvider) {
        codeActionProvider.dispose();
    }
    return clients.dispose();
}

export function isFolderOpen(): boolean {
    return vscode.workspace.workspaceFolders !== undefined && vscode.workspace.workspaceFolders.length > 0;
}

export function getClients(): ClientCollection {
    return clients;
}

export function getActiveClient(): Client {
    return clients.ActiveClient;
}

export async function preReleaseCheck(): Promise<void> {
    const displayedPreReleasePrompt: PersistentState<boolean> = new PersistentState<boolean>("CPP.displayedPreReleasePrompt", false);
    const isOnPreRelease: PersistentState<boolean> = new PersistentState<boolean>("CPP.isOnPreRelease", false);

    if (util.getCppToolsTargetPopulation() === TargetPopulation.Insiders) {
        isOnPreRelease.Value = true;
        return;
    }

    // First we need to make sure the user isn't already on a pre-release version and hasn't dismissed this prompt before.
    if (!isOnPreRelease.Value && !displayedPreReleasePrompt.Value && util.getCppToolsTargetPopulation() === TargetPopulation.Public) {
        // Get the info on the latest version from the marketplace to check if there is a pre-release version available.
        const response = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
            method: 'POST',
            headers: {
                Accept: 'application/json; api-version=3.0-preview',
                'Content-Type': 'application/json',
                'User-Agent': 'vscode-cpptools'
            },
            body: '{"filters": [{"criteria": [{"filterType": 7, "value": "ms-vscode.cpptools"}]}], "flags": 529}'
        }).catch(logAndReturn.undefined);

        telemetry.logLanguageServerEvent("marketplaceFetch", undefined, { status: response?.status ?? 0 });

        const data: any = await response?.json().catch(logAndReturn.undefined);

        const preReleaseAvailable = data?.results?.[0]?.extensions?.[0]?.versions?.[0]?.properties?.some((e: object) => Object.values(e).includes("Microsoft.VisualStudio.Code.PreRelease"));

        // If the user isn't on the pre-release version, but one is available, prompt them to install it.
        if (preReleaseAvailable) {
            displayedPreReleasePrompt.Value = true;
            const message: string = localize("prerelease.message", "A pre-release version of the C/C++ extension is available. Would you like to switch to it?");
            const yes: string = localize("yes.button", "Yes");
            const no: string = localize("no.button", "No");
            void vscode.window.showInformationMessage(message, yes, no).then((selection) => {
                if (selection === yes) {
                    void vscode.commands.executeCommand("workbench.extensions.installExtension", "ms-vscode.cpptools", { installPreReleaseVersion: true }).then(undefined, logAndReturn.undefined);
                }
            });
        }
    }
}

// This uses several workarounds for interacting with the hover feature.
// A proposal for dynamic hover content would help, such as the one here (https://github.com/microsoft/vscode/issues/195394)
async function onCopilotHover(): Promise<void> {
    telemetry.logLanguageServerEvent("CopilotHover");

    const vscodelm = util.getVSCodeLanguageModel();
    if (!vscodelm) {
        return;
    }

    const copilotHoverProvider = clients.getDefaultClient().getCopilotHoverProvider();
    if (!copilotHoverProvider) {
        return;
    }

    const hoverDocument = copilotHoverProvider.getCurrentHoverDocument();
    const hoverPosition = copilotHoverProvider.getCurrentHoverPosition();
    if (!hoverDocument || !hoverPosition) {
        return;
    }

    // Prep hover with wait message.
    copilotHoverProvider.showWaiting();

    if (copilotHoverProvider.isCancelled(hoverDocument, hoverPosition)) {
        return;
    }

    // Move the cursor to the hover position, but don't focus the editor.
    await vscode.window.showTextDocument(hoverDocument, { preserveFocus: true, selection: new vscode.Selection(hoverPosition, hoverPosition) });

    if (!await showCopilotContent(copilotHoverProvider, hoverDocument, hoverPosition)) {
        return;
    }

    // Gather the content for the query from the client.
    const requestInfo = await copilotHoverProvider.getRequestInfo(hoverDocument, hoverPosition);
    try {
        for (const file of requestInfo.files) {
            const fileUri = vscode.Uri.file(file);
            if (await vscodelm.fileIsIgnored(fileUri, copilotHoverProvider.getCurrentHoverCancellationToken() ?? CancellationToken.None)) {
                telemetry.logLanguageServerEvent("CopilotHover", { "Message": "Copilot summary is not available due to content exclusion." });
                await showCopilotContent(copilotHoverProvider, hoverDocument, hoverPosition, localize("copilot.hover.unavailable", "Copilot summary is not available.") + "\n\n" +
                    localize("copilot.hover.excluded", "The file containing this symbol's definition or declaration has been excluded from use with Copilot."));
                return;
            }
        }
    } catch (err) {
        if (err instanceof Error) {
            await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, err.name);
        }
        return;
    }
    if (requestInfo.content.length === 0) {
        // Context is not available for this symbol.
        telemetry.logLanguageServerEvent("CopilotHover", { "Message": "Copilot summary is not available for this symbol." });
        await showCopilotContent(copilotHoverProvider, hoverDocument, hoverPosition, localize("copilot.hover.unavailable.symbol", "Copilot summary is not available for this symbol."));
        return;
    }

    const locale = getLocaleId();

    const messages = [
        vscode.LanguageModelChatMessage
            .User(requestInfo.content + locale)];

    let chatResponse: vscode.LanguageModelChatResponse | undefined;
    try {
        // Select the chat model (refresh from cache).
        const model = await copilotHoverProvider.refreshCachedChatModel();
        if (!model) {
            await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, "Copilot model not available.");
            return;
        }

        chatResponse = await model.sendRequest(
            messages,
            {},
            copilotHoverProvider.getCurrentHoverCancellationToken()
        );
    } catch (err) {
        if (err instanceof vscode.LanguageModelError) {
            console.log(err.message, err.code, err.cause);
            await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, err.code);
        } else {
            throw err;
        }
        return;
    }

    // Ensure we have a valid response from Copilot.
    if (!chatResponse) {
        await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, "Invalid chat response from Copilot.");
        return;
    }

    let content: string = '';

    try {
        for await (const fragment of chatResponse.text) {
            content += fragment;
        }
    } catch (err) {
        if (err instanceof vscode.LanguageModelError) {
            console.log(err.message, err.code, err.cause);
            await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, err.code);
        } else if (err instanceof Error) {
            console.log(err.message, err.cause);
            await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, err.name);
        }
        return;
    }

    if (content.length === 0) {
        await reportCopilotFailure(copilotHoverProvider, hoverDocument, hoverPosition, "No content in response from Copilot.");
        return;
    }

    await showCopilotContent(copilotHoverProvider, hoverDocument, hoverPosition, content);
}

async function reportCopilotFailure(copilotHoverProvider: CopilotHoverProvider, hoverDocument: vscode.TextDocument, hoverPosition: vscode.Position, errorMessage: string): Promise<void> {
    telemetry.logLanguageServerEvent("CopilotHoverError", { "ErrorMessage": errorMessage });
    // Display the localized default failure message in the hover.
    await showCopilotContent(copilotHoverProvider, hoverDocument, hoverPosition, localize("copilot.hover.error", "An error occurred while generating Copilot summary."));
}

async function showCopilotContent(copilotHoverProvider: CopilotHoverProvider, hoverDocument: vscode.TextDocument, hoverPosition: vscode.Position, content?: string): Promise<boolean> {
    // Check if the cursor has been manually moved by the user. If so, exit.
    const currentCursorPosition = vscode.window.activeTextEditor?.selection.active;
    if (!currentCursorPosition?.isEqual(hoverPosition)) {
        // Reset implies cancellation, but we need to ensure cancellation is acknowledged before returning.
        copilotHoverProvider.reset();
    }

    if (copilotHoverProvider.isCancelled(hoverDocument, hoverPosition)) {
        return false;
    }

    await vscode.commands.executeCommand('cursorMove', { to: 'right' });
    await vscode.commands.executeCommand('editor.action.showHover', { focus: 'noAutoFocus' });

    if (content) {
        copilotHoverProvider.showContent(content);
    }

    if (copilotHoverProvider.isCancelled(hoverDocument, hoverPosition)) {
        return false;
    }
    await vscode.commands.executeCommand('cursorMove', { to: 'left' });
    await vscode.commands.executeCommand('editor.action.showHover', { focus: 'noAutoFocus' });

    return true;
}

async function onSetVsDeveloperEnvironment(sender?: any): Promise<void> {
    let success: boolean = true;
    try {
        await setEnvironment(util.extensionContext);
        await vscode.commands.executeCommand('setContext', 'cpptools.msvcEnvironmentFound', util.hasMsvcEnvironment());
        if (sender !== 'buildAndDebug') {
            void vscode.window.showInformationMessage(`${util.extensionContext?.environmentVariableCollection.description} successfully set.`);
        }
    } catch (error: any) {
        success = false;
        if (!isWindows) {
            throw error;
        }
        if (error.message !== errorOperationCancelled) {
            void vscode.window.showErrorMessage(`Failed to apply the VS developer environment: ${error.message}`);
        }
    }
    telemetry.logLanguageServerEvent("SetVsDeveloperEnvironment", { "sender": util.getSenderType(sender), "resultcode": success.toString() });
}

async function onClearVsDeveloperEnvironment(): Promise<void> {
    util.extensionContext?.environmentVariableCollection.clear();
    await vscode.commands.executeCommand('setContext', 'cpptools.msvcEnvironmentFound', util.hasMsvcEnvironment());
}
