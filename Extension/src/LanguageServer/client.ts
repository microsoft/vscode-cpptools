/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as path from 'path';
import * as vscode from 'vscode';

// Start provider imports
import { CodeActionProvider } from './Providers/codeActionProvider';
import { DocumentFormattingEditProvider } from './Providers/documentFormattingEditProvider';
import { DocumentRangeFormattingEditProvider } from './Providers/documentRangeFormattingEditProvider';
import { DocumentSymbolProvider } from './Providers/documentSymbolProvider';
import { FindAllReferencesProvider } from './Providers/findAllReferencesProvider';
import { CppInlayHint, InlayHintsProvider } from './Providers/inlayHintProvider';
import { OnTypeFormattingEditProvider } from './Providers/onTypeFormattingEditProvider';
import { RenameProvider } from './Providers/renameProvider';
import { SemanticToken, SemanticTokensProvider } from './Providers/semanticTokensProvider';
// End provider imports

import { CodeSnippet, Trait } from '@github/copilot-language-server';
import * as fs from 'fs';
import * as os from 'os';
import { SourceFileConfiguration, SourceFileConfigurationItem, Version, WorkspaceBrowseConfiguration } from 'vscode-cpptools';
import { IntelliSenseStatus, Status } from 'vscode-cpptools/out/testApi';
import { CloseAction, DidOpenTextDocumentParams, ErrorAction, NotificationType, Position, Range, RequestType, ResponseError, TextDocumentIdentifier, TextDocumentPositionParams } from 'vscode-languageclient';
import * as rpc from 'vscode-languageclient/node';
import * as nls from 'vscode-nls';
import { DebugConfigurationProvider } from '../Debugger/configurationProvider';
import { ManualPromise } from '../Utility/Async/manualPromise';
import { logAndReturn } from '../Utility/Async/returns';
import * as util from '../common';
import { isWindows } from '../constants';
import { FileTypeMappings, hasNativeFileTypeMappings, isTagParsableFile, resetFileTypeMappings, updateFileTypeMappings } from '../fileType';
import { instrument, isInstrumentationEnabled } from '../instrumentation';
import { DebugProtocolParams, Logger, ShowWarningParams, getDiagnosticsChannel, getOutputChannelLogger, logDebugProtocol, logLocalized, showWarning } from '../logger';
import { localizedStringCount, lookupString } from '../nativeStrings';
import { SessionState } from '../sessionState';
import * as telemetry from '../telemetry';
import { TestHook, getTestHook } from '../testHook';
import { CopilotHoverProvider } from './Providers/CopilotHoverProvider';
import { HoverProvider } from './Providers/HoverProvider';
import {
    CodeAnalysisDiagnosticIdentifiersAndUri,
    RegisterCodeAnalysisNotifications,
    RemoveCodeAnalysisProblemsParams,
    removeAllCodeAnalysisProblems,
    removeCodeAnalysisProblems
} from './codeAnalysis';
import { Location, TextEdit, WorkspaceEdit } from './commonTypes';
import * as configs from './configurations';
import { CopilotCompletionContextFeatures, CopilotCompletionContextProvider } from './copilotCompletionContextProvider';
import { CustomConfigurationProvider1, getCustomConfigProviders, isSameProviderExtensionId } from './customProviders';
import { DataBinding } from './dataBinding';
import { cachedEditorConfigSettings, EditorConfigWatcher, getEditorConfigSettings } from './editorConfig';
import { CppSourceStr, clients, configPrefix, initializeIntervalTimer, isWritingCrashCallStack, updateLanguageConfigurations, usesCrashHandler, watchForCrashes } from './extension';
import { IncludeCleanupPreferences, getIncludeCleanupPreferences } from './includeCleanupEditorConfig';
import { InactiveRegion, InactiveRegionStore, getInactiveRegionStartLines } from './inactiveRegions';
import { LanguageClient } from './languageClient';
import { collectTrackedDependencies, externallyLockedOutputRetryMs, extractIncludeDirs, extractModuleDirs, extractPreincludeFiles, generateModuleFiles, generationLockTimeouts, getGenerationMetadataHash, getGeneratorArtifactFiles, headerFileExtensions, isFileInUse, isGeneratorArtifact, metadataFileName, ModuleCompilerOptions, ModuleFileGenerationResult, moduleFileServerReleaseTimeoutMs, moduleInterfaceExtensions, moduleInterfaceGlob, moduleOutputEventKey, OutputLockPlan, planDependencyWatchers, planOutputLockRetry, realPathOf, symbolicLinksOnPath, TrackedDependencies, waitForFilesReleased } from './moduleInterfaceCompiler';
import { changedDuringGeneration, changedFileStamps, FileStamp, fileWatchPattern, sameFileStamp, statFileStamp, WatcherExclusions } from './watcherExclusions';
import { Offered, WatcherHandover, WatcherOwner } from './watcherHandover';
import { expandWorkspaceFolder, getModuleFilesTargetDir, getModuleSearchPathServerEnv, moduleSearchPathEnvVar } from './moduleSearchPath';
import { LocalizeStringParams, getLocaleId, getLocalizedString } from './localization';
import { PersistentFolderState, PersistentState, PersistentWorkspaceState } from './persistentState';
import { RequestCancelled, ServerCancelled, createProtocolFilter } from './protocolFilter';
import * as refs from './references';
import { CppSettings, OtherSettings, SettingsParams, WorkspaceFolderSettingsParams } from './settings';
import { SettingsTracker } from './settingsTracker';
import { ConfigurationType, LanguageStatusUI, getUI } from './ui';
import { handleChangedFromCppToC, makeLspRange, makeVscodeLocation, makeVscodeRange, withCancellation } from './utils';
import minimatch = require("minimatch");

function deepCopy(obj: any) {
    return JSON.parse(JSON.stringify(obj));
}
nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

let ui: LanguageStatusUI;
let timeStamp: number = 0;
const configProviderTimeout: number = 2000;
let initializedClientCount: number = 0;

// Compiler paths that are known to be acceptable to execute.
const trustedCompilerPaths: string[] = [];
export function hasTrustedCompilerPaths(): boolean {
    return trustedCompilerPaths.length !== 0;
}

// Data shared by all clients.
const languageClient: LanguageClient = new LanguageClient();
let firstClientStarted: Promise<{ wasShutdown: boolean }>;
let languageClientHasCrashed: boolean = false;
let languageClientCrashedNeedsRestart: boolean = false;
const languageClientCrashTimes: number[] = [];
let compilerDefaults: configs.CompilerDefaults | undefined;
let diagnosticsCollectionIntelliSense: vscode.DiagnosticCollection;
let diagnosticsCollectionRefactor: vscode.DiagnosticCollection;

interface ConfigStateReceived {
    compilers: boolean;
    compileCommands: boolean;
    configProviders?: CustomConfigurationProvider1[];
    timeout: boolean;
}

interface PendingTagParsingCall {
    promise: ManualPromise<boolean>;
    timer: NodeJS.Timeout;
    cancellationListener: vscode.Disposable;
}

let workspaceHash: string = "";

let workspaceDisposables: vscode.Disposable[] = [];
export let workspaceReferences: refs.ReferencesManager;
export const openFileVersions: Map<string, number> = new Map<string, number>();
export const cachedEditorConfigLookups: Map<string, boolean> = new Map<string, boolean>();
export let semanticTokensLegend: vscode.SemanticTokensLegend | undefined;

export function disposeWorkspaceData(): void {
    workspaceDisposables.forEach((d) => d.dispose());
    workspaceDisposables = [];
}

/** Note: We should not await on the following functions,
 * or any function that returns a promise acquired from them,
 * vscode.window.showInformationMessage, vscode.window.showWarningMessage, vscode.window.showErrorMessage
*/
function showMessageWindow(params: ShowMessageWindowParams): void {
    const message: string = getLocalizedString(params.localizeStringParams);
    switch (params.type) {
        case 1: // Error
            void vscode.window.showErrorMessage(message);
            break;
        case 2: // Warning
            void vscode.window.showWarningMessage(message);
            break;
        case 3: // Info
            void vscode.window.showInformationMessage(message);
            break;
        default:
            console.assert("Unrecognized type for showMessageWindow");
            break;
    }
}

function publishRefactorDiagnostics(params: PublishRefactorDiagnosticsParams): void {
    if (!diagnosticsCollectionRefactor) {
        diagnosticsCollectionRefactor = vscode.languages.createDiagnosticCollection(configPrefix + "Refactor");
    }

    const newDiagnostics: vscode.Diagnostic[] = [];
    params.diagnostics.forEach((d) => {
        const message: string = getLocalizedString(d.localizeStringParams);
        const diagnostic: vscode.Diagnostic = new vscode.Diagnostic(makeVscodeRange(d.range), message, d.severity);
        diagnostic.code = d.code;
        diagnostic.source = CppSourceStr;
        if (d.relatedInformation) {
            diagnostic.relatedInformation = [];
            for (const info of d.relatedInformation) {
                diagnostic.relatedInformation.push(new vscode.DiagnosticRelatedInformation(makeVscodeLocation(info.location), info.message));
            }
        }

        newDiagnostics.push(diagnostic);
    });

    const fileUri: vscode.Uri = vscode.Uri.parse(params.uri);
    diagnosticsCollectionRefactor.set(fileUri, newDiagnostics);
}

interface WorkspaceFolderParams {
    workspaceFolderUri?: string;
}

interface SelectionParams {
    uri: string;
    range: Range;
}

export interface VsCodeUriAndRange {
    uri: vscode.Uri;
    range: vscode.Range;
}

interface WorkspaceEditResult {
    workspaceEdits: WorkspaceEdit[];
    errorText?: string;
}

interface TelemetryPayload {
    event: string;
    properties?: Record<string, string>;
    metrics?: Record<string, number>;
}

interface ReportStatusNotificationBody extends WorkspaceFolderParams {
    status: string;
}

interface QueryDefaultCompilerParams {
    newTrustedCompilerPath: string;
}

interface CppPropertiesParams extends WorkspaceFolderParams {
    currentConfiguration: number;
    configurations: configs.Configuration[];
    isReady?: boolean;
}

interface FolderSelectedSettingParams extends WorkspaceFolderParams {
    currentConfiguration: number;
}

interface SwitchHeaderSourceParams extends WorkspaceFolderParams {
    switchHeaderSourceFileName: string;
}

interface GetTranslationUnitSourceCandidatesResult {
    candidates: string[];
    currentTranslationUnit: string;
}

interface SelectTranslationUnitParams {
    uri: string;
    translationUnit: string;
}

interface FileChangedParams extends WorkspaceFolderParams {
    uri: string;
}

interface DecorationRangesPair {
    decoration: vscode.TextEditorDecorationType;
    ranges: vscode.Range[];
}

type InactiveRegionFoldingOperation = 'fold' | 'unfold';

interface InternalSourceFileConfiguration extends SourceFileConfiguration {
    compilerArgsLegacy?: string[];
}

interface InternalWorkspaceBrowseConfiguration extends WorkspaceBrowseConfiguration {
    compilerArgsLegacy?: string[];
}

// Need to convert vscode.Uri to a string before sending it to the language server.
interface SourceFileConfigurationItemAdapter {
    uri: string;
    configuration: InternalSourceFileConfiguration;
}

interface CustomConfigurationParams extends WorkspaceFolderParams {
    configurationItems: SourceFileConfigurationItemAdapter[];
}

interface CustomBrowseConfigurationParams extends WorkspaceFolderParams {
    browseConfiguration: InternalWorkspaceBrowseConfiguration;
}

interface CompileCommandsPaths extends WorkspaceFolderParams {
    paths: string[];
}

interface GetDiagnosticsResult {
    diagnostics: string;
}

interface IntelliSenseDiagnosticRelatedInformation {
    location: Location;
    message: string;
}

interface RefactorDiagnosticRelatedInformation {
    location: Location;
    message: string;
}

interface IntelliSenseDiagnostic {
    range: Range;
    code?: number;
    severity: vscode.DiagnosticSeverity;
    localizeStringParams: LocalizeStringParams;
    relatedInformation?: IntelliSenseDiagnosticRelatedInformation[];
    tags?: vscode.DiagnosticTag[];
}

interface RefactorDiagnostic {
    range: Range;
    code?: number;
    severity: vscode.DiagnosticSeverity;
    localizeStringParams: LocalizeStringParams;
    relatedInformation?: RefactorDiagnosticRelatedInformation[];
}

interface PublishRefactorDiagnosticsParams {
    uri: string;
    diagnostics: RefactorDiagnostic[];
}

export interface CreateDeclarationOrDefinitionParams extends SelectionParams {
    formatParams: FormatParams;
    copyToClipboard: boolean;
}

export interface CreateDeclarationOrDefinitionResult extends WorkspaceEditResult {
    clipboardText?: string;
}

export interface ExtractToFunctionParams extends SelectionParams {
    extractAsGlobal: boolean;
    name: string;
}

interface ShowMessageWindowParams {
    type: number;
    localizeStringParams: LocalizeStringParams;
}

export interface GetDocumentSymbolRequestParams {
    uri: string;
}

export enum SymbolScope {
    Public = 0,
    Protected = 1,
    Private = 2
}

export interface LocalizeDocumentSymbol {
    name: string;
    detail: LocalizeStringParams;
    kind: vscode.SymbolKind;
    scope: SymbolScope;
    range: Range;
    selectionRange: Range;
    children: LocalizeDocumentSymbol[];
}

export interface GetDocumentSymbolResult {
    symbols: LocalizeDocumentSymbol[];
}

export interface FormatParams extends SelectionParams {
    ranges?: Range[];
    character: string;
    insertSpaces: boolean;
    tabSize: number;
    editorConfigSettings: any;
    useVcFormat: boolean;
    onChanges: boolean;
}

export interface FormatResult {
    edits: TextEdit[];
}

export interface IntelliSenseResult {
    uri: string;
    fileVersion: number;
    diagnostics: IntelliSenseDiagnostic[];
    inactiveRegions: InactiveRegion[];
    semanticTokens: SemanticToken[];
    inlayHints: CppInlayHint[];
    clearExistingDiagnostics: boolean;
    clearExistingInactiveRegions: boolean;
    clearExistingSemanticTokens: boolean;
    clearExistingInlayHint: boolean;
    isCompletePass: boolean;
}

enum SemanticTokenTypes {
    // These are camelCase as the enum names are used directly as strings in our legend.
    macro = 0,
    enumMember = 1,
    variable = 2,
    parameter = 3,
    type = 4,
    referenceType = 5,
    valueType = 6,
    function = 7,
    method = 8,
    property = 9,
    cliProperty = 10,
    event = 11,
    genericType = 12,
    templateFunction = 13,
    templateType = 14,
    namespace = 15,
    label = 16,
    customLiteral = 17,
    numberLiteral = 18,
    stringLiteral = 19,
    operatorOverload = 20,
    memberOperatorOverload = 21,
    newOperator = 22
}

enum SemanticTokenModifiers {
    // These are camelCase as the enum names are used directly as strings in our legend.
    static = 0b001,
    global = 0b010,
    local = 0b100
}

interface IntelliSenseSetup {
    uri: string;
}

interface GoToDirectiveInGroupParams {
    uri: string;
    position: Position;
    next: boolean;
}

export interface GenerateDoxygenCommentParams {
    uri: string;
    position: Position;
    isCodeAction: boolean;
    isCursorAboveSignatureLine: boolean | undefined;
}

export interface GenerateDoxygenCommentResult {
    contents: string;
    initPosition: Position;
    finalInsertionLine: number;
    finalCursorPosition: Position;
    fileVersion: number;
    isCursorAboveSignatureLine: boolean;
}

export interface IndexableQuickPickItem extends vscode.QuickPickItem {
    index: number;
}

export interface UpdateTrustedCompilerPathsResult {
    compilerPath: string;
}

export interface DoxygenCodeActionCommandArguments {
    initialCursor: Position;
    adjustedCursor: Position;
    isCursorAboveSignatureLine: boolean;
}

interface SetTemporaryTextDocumentLanguageParams {
    uri: string;
    isC: boolean;
    isCuda: boolean;
}

enum CodeAnalysisScope {
    ActiveFile,
    OpenFiles,
    AllFiles,
    ClearSquiggles
}

interface CodeAnalysisParams {
    scope: CodeAnalysisScope;
}

interface RequestCustomConfigsParams {
    workspaceFolderUri: string;
    files: string[];
    batchId: number;
}

interface FinishedRequestCustomConfigParams {
    batchId: number;
    isProviderRegistered: boolean;
}

export interface TextDocumentWillSaveParams {
    textDocument: TextDocumentIdentifier;
    reason: vscode.TextDocumentSaveReason;
}

interface LspInitializationOptions {
    loggingLevel: number;
}

interface CppInitializationParams {
    packageVersion: string;
    extensionPath: string;
    cacheStoragePath: string;
    workspaceStoragePath: string;
    databaseStoragePath: string;
    vcpkgRoot: string;
    intelliSenseCacheDisabled: boolean;
    caseSensitiveFileSupport: boolean;
    resetDatabase: boolean;
    edgeMessagesDirectory: string;
    localizedStrings: string[];
    settings: SettingsParams;
}

interface CppInitializationResult {
    shouldShutdown: boolean;
    fileTypeMappings?: FileTypeMappings;
}

interface TagParseStatus {
    localizeStringParams: LocalizeStringParams;
    isPaused: boolean;
}

interface VisibleEditorInfo {
    visibleRanges: Range[];
    originalEncoding: string;
    includeCleanupPreferences: IncludeCleanupPreferences;
}

interface DidChangeVisibleTextEditorsParams {
    activeUri?: string;
    activeSelection?: Range;
    visibleEditorInfo?: { [uri: string]: VisibleEditorInfo };
}

interface DidChangeTextEditorVisibleRangesParams {
    uri: string;
    visibleRanges: Range[];
}

interface DidChangeActiveEditorParams {
    uri?: string;
    selection?: Range;
}

interface GetIncludesParams {
    fileUri: string;
    maxDepth: number;
}

export interface GetIncludesResult {
    includedFiles: string[];
}

export interface GetCopilotHoverInfoParams {
    textDocument: TextDocumentIdentifier;
    position: Position;
}

export interface GetCopilotHoverInfoResult {
    content: string;
    files: string[];
}

export interface ChatContextResult {
    language: string;
    standardVersion: string;
    compiler: string;
    targetPlatform: string;
    targetArchitecture: string;
    usedTestFrameworks: string[];
}

interface FolderFilesEncodingChanged {
    uri: string;
    filesEncoding: string;
}

interface FilesEncodingChanged {
    workspaceFallbackEncoding?: string;
    foldersFilesEncoding: FolderFilesEncodingChanged[];
}

export interface CopilotCompletionContextResult {
    requestId: number;
    areSnippetsMissing: boolean;
    snippets: CodeSnippet[];
    traits: Trait[];
    sourceFileUri: string;
    caretOffset: number;
    featureFlag: CopilotCompletionContextFeatures;
}

export interface CopilotCompletionContextParams {
    uri: string;
    caretOffset: number;
    featureFlag: CopilotCompletionContextFeatures;
    maxSnippetCount: number;
    maxSnippetLength: number;
    doAggregateSnippets: boolean;
}

export interface SetOpenFileOriginalEncodingParams {
    uri: string;
    originalEncoding: string;
}

// Requests
const PreInitializationRequest: RequestType<void, string, void> = new RequestType<void, string, void>('cpptools/preinitialize');
const InitializationRequest: RequestType<CppInitializationParams, CppInitializationResult, void> = new RequestType<CppInitializationParams, CppInitializationResult, void>('cpptools/initialize');
const QueryCompilerDefaultsRequest: RequestType<QueryDefaultCompilerParams, configs.CompilerDefaults, void> = new RequestType<QueryDefaultCompilerParams, configs.CompilerDefaults, void>('cpptools/queryCompilerDefaults');
const SwitchHeaderSourceRequest: RequestType<SwitchHeaderSourceParams, string, void> = new RequestType<SwitchHeaderSourceParams, string, void>('cpptools/didSwitchHeaderSource');
const GetTranslationUnitSourceCandidatesRequest: RequestType<TextDocumentIdentifier, GetTranslationUnitSourceCandidatesResult, void> = new RequestType<TextDocumentIdentifier, GetTranslationUnitSourceCandidatesResult, void>('cpptools/getTranslationUnitSourceCandidates');
const GetDiagnosticsRequest: RequestType<void, GetDiagnosticsResult, void> = new RequestType<void, GetDiagnosticsResult, void>('cpptools/getDiagnostics');
export const GetDocumentSymbolRequest: RequestType<GetDocumentSymbolRequestParams, GetDocumentSymbolResult, void> = new RequestType<GetDocumentSymbolRequestParams, GetDocumentSymbolResult, void>('cpptools/getDocumentSymbols');
export const FormatDocumentRequest: RequestType<FormatParams, FormatResult, void> = new RequestType<FormatParams, FormatResult, void>('cpptools/formatDocument');
export const FormatRangeRequest: RequestType<FormatParams, FormatResult, void> = new RequestType<FormatParams, FormatResult, void>('cpptools/formatRange');
export const FormatOnTypeRequest: RequestType<FormatParams, FormatResult, void> = new RequestType<FormatParams, FormatResult, void>('cpptools/formatOnType');
export const HoverRequest: RequestType<TextDocumentPositionParams, vscode.Hover, void> = new RequestType<TextDocumentPositionParams, vscode.Hover, void>('cpptools/hover');
export const GetCopilotHoverInfoRequest: RequestType<GetCopilotHoverInfoParams, GetCopilotHoverInfoResult, void> = new RequestType<GetCopilotHoverInfoParams, GetCopilotHoverInfoResult, void>('cpptools/getCopilotHoverInfo');
const CreateDeclarationOrDefinitionRequest: RequestType<CreateDeclarationOrDefinitionParams, CreateDeclarationOrDefinitionResult, void> = new RequestType<CreateDeclarationOrDefinitionParams, CreateDeclarationOrDefinitionResult, void>('cpptools/createDeclDef');
const ExtractToFunctionRequest: RequestType<ExtractToFunctionParams, WorkspaceEditResult, void> = new RequestType<ExtractToFunctionParams, WorkspaceEditResult, void>('cpptools/extractToFunction');
const GoToDirectiveInGroupRequest: RequestType<GoToDirectiveInGroupParams, Position | undefined, void> = new RequestType<GoToDirectiveInGroupParams, Position | undefined, void>('cpptools/goToDirectiveInGroup');
const GenerateDoxygenCommentRequest: RequestType<GenerateDoxygenCommentParams, GenerateDoxygenCommentResult | undefined, void> = new RequestType<GenerateDoxygenCommentParams, GenerateDoxygenCommentResult, void>('cpptools/generateDoxygenComment');
const IncludesRequest: RequestType<GetIncludesParams, GetIncludesResult, void> = new RequestType<GetIncludesParams, GetIncludesResult, void>('cpptools/getIncludes');
const CppContextRequest: RequestType<TextDocumentIdentifier, ChatContextResult, void> = new RequestType<TextDocumentIdentifier, ChatContextResult, void>('cpptools/getChatContext');
const CopilotCompletionContextRequest: RequestType<CopilotCompletionContextParams, CopilotCompletionContextResult, void> = new RequestType<CopilotCompletionContextParams, CopilotCompletionContextResult, void>('cpptools/getCompletionContext');

// Notifications to the server
const ChangeCppPropertiesNotification: NotificationType<CppPropertiesParams> = new NotificationType<CppPropertiesParams>('cpptools/didChangeCppProperties');
const DidOpenNotification: NotificationType<DidOpenTextDocumentParams> = new NotificationType<DidOpenTextDocumentParams>('textDocument/didOpen');
const FileCreatedNotification: NotificationType<FileChangedParams> = new NotificationType<FileChangedParams>('cpptools/fileCreated');
const FileChangedNotification: NotificationType<FileChangedParams> = new NotificationType<FileChangedParams>('cpptools/fileChanged');
const FileDeletedNotification: NotificationType<FileChangedParams> = new NotificationType<FileChangedParams>('cpptools/fileDeleted');
const ResetDatabaseNotification: NotificationType<void> = new NotificationType<void>('cpptools/resetDatabase');
const PauseParsingNotification: NotificationType<void> = new NotificationType<void>('cpptools/pauseParsing');
const ResumeParsingNotification: NotificationType<void> = new NotificationType<void>('cpptools/resumeParsing');
const DidChangeActiveEditorNotification: NotificationType<DidChangeActiveEditorParams> = new NotificationType<DidChangeActiveEditorParams>('cpptools/didChangeActiveEditor');
const RestartIntelliSenseForFileNotification: NotificationType<TextDocumentIdentifier> = new NotificationType<TextDocumentIdentifier>('cpptools/restartIntelliSenseForFile');
const SelectTranslationUnitNotification: NotificationType<SelectTranslationUnitParams> = new NotificationType<SelectTranslationUnitParams>('cpptools/selectTranslationUnit');
const DidChangeTextEditorSelectionNotification: NotificationType<Range> = new NotificationType<Range>('cpptools/didChangeTextEditorSelection');
const ChangeCompileCommandsNotification: NotificationType<FileChangedParams> = new NotificationType<FileChangedParams>('cpptools/didChangeCompileCommands');
const ChangeSelectedSettingNotification: NotificationType<FolderSelectedSettingParams> = new NotificationType<FolderSelectedSettingParams>('cpptools/didChangeSelectedSetting');
const IntervalTimerNotification: NotificationType<void> = new NotificationType<void>('cpptools/onIntervalTimer');
const CustomConfigurationHighPriorityNotification: NotificationType<CustomConfigurationParams> = new NotificationType<CustomConfigurationParams>('cpptools/didChangeCustomConfigurationHighPriority');
const CustomConfigurationNotification: NotificationType<CustomConfigurationParams> = new NotificationType<CustomConfigurationParams>('cpptools/didChangeCustomConfiguration');
const CustomBrowseConfigurationNotification: NotificationType<CustomBrowseConfigurationParams> = new NotificationType<CustomBrowseConfigurationParams>('cpptools/didChangeCustomBrowseConfiguration');
const ClearCustomConfigurationsNotification: NotificationType<WorkspaceFolderParams> = new NotificationType<WorkspaceFolderParams>('cpptools/clearCustomConfigurations');
const ClearCustomBrowseConfigurationNotification: NotificationType<WorkspaceFolderParams> = new NotificationType<WorkspaceFolderParams>('cpptools/clearCustomBrowseConfiguration');
const PreviewReferencesNotification: NotificationType<void> = new NotificationType<void>('cpptools/previewReferences');
const RescanFolderNotification: NotificationType<void> = new NotificationType<void>('cpptools/rescanFolder');
const FinishedRequestCustomConfig: NotificationType<FinishedRequestCustomConfigParams> = new NotificationType<FinishedRequestCustomConfigParams>('cpptools/finishedRequestCustomConfigs');
const DidChangeSettingsNotification: NotificationType<SettingsParams> = new NotificationType<SettingsParams>('cpptools/didChangeSettings');
const DidChangeVisibleTextEditorsNotification: NotificationType<DidChangeVisibleTextEditorsParams> = new NotificationType<DidChangeVisibleTextEditorsParams>('cpptools/didChangeVisibleTextEditors');
const DidChangeTextEditorVisibleRangesNotification: NotificationType<DidChangeTextEditorVisibleRangesParams> = new NotificationType<DidChangeTextEditorVisibleRangesParams>('cpptools/didChangeTextEditorVisibleRanges');
const SetOpenFileOriginalEncodingNotification: NotificationType<SetOpenFileOriginalEncodingParams> = new NotificationType<SetOpenFileOriginalEncodingParams>('cpptools/setOpenFileOriginalEncoding');

const CodeAnalysisNotification: NotificationType<CodeAnalysisParams> = new NotificationType<CodeAnalysisParams>('cpptools/runCodeAnalysis');
const PauseCodeAnalysisNotification: NotificationType<void> = new NotificationType<void>('cpptools/pauseCodeAnalysis');
const ResumeCodeAnalysisNotification: NotificationType<void> = new NotificationType<void>('cpptools/resumeCodeAnalysis');
const CancelCodeAnalysisNotification: NotificationType<void> = new NotificationType<void>('cpptools/cancelCodeAnalysis');
const RemoveCodeAnalysisProblemsNotification: NotificationType<RemoveCodeAnalysisProblemsParams> = new NotificationType<RemoveCodeAnalysisProblemsParams>('cpptools/removeCodeAnalysisProblems');

// Notifications from the server
const ReloadWindowNotification: NotificationType<void> = new NotificationType<void>('cpptools/reloadWindow');
const UpdateTrustedCompilersNotification: NotificationType<UpdateTrustedCompilerPathsResult> = new NotificationType<UpdateTrustedCompilerPathsResult>('cpptools/updateTrustedCompilersList');
const ReportTagParseStatusNotification: NotificationType<TagParseStatus> = new NotificationType<TagParseStatus>('cpptools/reportTagParseStatus');
const ReportStatusNotification: NotificationType<ReportStatusNotificationBody> = new NotificationType<ReportStatusNotificationBody>('cpptools/reportStatus');
const DebugProtocolNotification: NotificationType<DebugProtocolParams> = new NotificationType<DebugProtocolParams>('cpptools/debugProtocol');
const DebugLogNotification: NotificationType<LocalizeStringParams> = new NotificationType<LocalizeStringParams>('cpptools/debugLog');
const CompileCommandsPathsNotification: NotificationType<CompileCommandsPaths> = new NotificationType<CompileCommandsPaths>('cpptools/compileCommandsPaths');
const FileTypeMappingsNotification: NotificationType<FileTypeMappings> = new NotificationType<FileTypeMappings>('cpptools/fileTypeMappings');
const ReferencesNotification: NotificationType<refs.ReferencesResult> = new NotificationType<refs.ReferencesResult>('cpptools/references');
const ReportReferencesProgressNotification: NotificationType<refs.ReportReferencesProgressNotification> = new NotificationType<refs.ReportReferencesProgressNotification>('cpptools/reportReferencesProgress');
const RequestCustomConfigs: NotificationType<RequestCustomConfigsParams> = new NotificationType<RequestCustomConfigsParams>('cpptools/requestCustomConfigs');
const PublishRefactorDiagnosticsNotification: NotificationType<PublishRefactorDiagnosticsParams> = new NotificationType<PublishRefactorDiagnosticsParams>('cpptools/publishRefactorDiagnostics');
const ShowMessageWindowNotification: NotificationType<ShowMessageWindowParams> = new NotificationType<ShowMessageWindowParams>('cpptools/showMessageWindow');
const ShowWarningNotification: NotificationType<ShowWarningParams> = new NotificationType<ShowWarningParams>('cpptools/showWarning');
const ReportTextDocumentLanguage: NotificationType<string> = new NotificationType<string>('cpptools/reportTextDocumentLanguage');
const IntelliSenseSetupNotification: NotificationType<IntelliSenseSetup> = new NotificationType<IntelliSenseSetup>('cpptools/IntelliSenseSetup');
const SetTemporaryTextDocumentLanguageNotification: NotificationType<SetTemporaryTextDocumentLanguageParams> = new NotificationType<SetTemporaryTextDocumentLanguageParams>('cpptools/setTemporaryTextDocumentLanguage');
const ReportCodeAnalysisProcessedNotification: NotificationType<number> = new NotificationType<number>('cpptools/reportCodeAnalysisProcessed');
const ReportCodeAnalysisTotalNotification: NotificationType<number> = new NotificationType<number>('cpptools/reportCodeAnalysisTotal');
const DoxygenCommentGeneratedNotification: NotificationType<GenerateDoxygenCommentResult> = new NotificationType<GenerateDoxygenCommentResult>('cpptools/insertDoxygenComment');
const CanceledReferencesNotification: NotificationType<void> = new NotificationType<void>('cpptools/canceledReferences');
const IntelliSenseResultNotification: NotificationType<IntelliSenseResult> = new NotificationType<IntelliSenseResult>('cpptools/intelliSenseResult');
const FilesEncodingChangedNotification: NotificationType<FilesEncodingChanged> = new NotificationType<FilesEncodingChanged>('cpptools/filesEncodingChanged');

let failureMessageShown: boolean = false;

class ClientModel {
    public isInitializingWorkspace: DataBinding<boolean>;
    public isIndexingWorkspace: DataBinding<boolean>;
    public isParsingWorkspace: DataBinding<boolean>;
    public isParsingWorkspacePaused: DataBinding<boolean>;
    public isParsingFiles: DataBinding<boolean>;
    public isUpdatingIntelliSense: DataBinding<boolean>;
    public isRunningCodeAnalysis: DataBinding<boolean>;
    public isCodeAnalysisPaused: DataBinding<boolean>;
    public codeAnalysisProcessed: DataBinding<number>;
    public codeAnalysisTotal: DataBinding<number>;
    public referencesCommandMode: DataBinding<refs.ReferencesCommandMode>;
    public parsingWorkspaceStatus: DataBinding<string>;
    public activeConfigName: DataBinding<string>;

    constructor() {
        this.isInitializingWorkspace = new DataBinding<boolean>(false);
        this.isIndexingWorkspace = new DataBinding<boolean>(false);

        // The following elements add a delay of 500ms before notitfying the UI that the icon can hide itself.
        this.isParsingWorkspace = new DataBinding<boolean>(false, 500, false);
        this.isParsingWorkspacePaused = new DataBinding<boolean>(false, 500, false);
        this.isParsingFiles = new DataBinding<boolean>(false, 500, false);
        this.isUpdatingIntelliSense = new DataBinding<boolean>(false, 500, false);

        this.isRunningCodeAnalysis = new DataBinding<boolean>(false);
        this.isCodeAnalysisPaused = new DataBinding<boolean>(false);
        this.codeAnalysisProcessed = new DataBinding<number>(0);
        this.codeAnalysisTotal = new DataBinding<number>(0);
        this.referencesCommandMode = new DataBinding<refs.ReferencesCommandMode>(refs.ReferencesCommandMode.None);
        this.parsingWorkspaceStatus = new DataBinding<string>("");
        this.activeConfigName = new DataBinding<string>("");
    }

    public activate(): void {
        this.isInitializingWorkspace.activate();
        this.isIndexingWorkspace.activate();
        this.isParsingWorkspace.activate();
        this.isParsingWorkspacePaused.activate();
        this.isParsingFiles.activate();
        this.isUpdatingIntelliSense.activate();
        this.isRunningCodeAnalysis.activate();
        this.isCodeAnalysisPaused.activate();
        this.codeAnalysisProcessed.activate();
        this.codeAnalysisTotal.activate();
        this.referencesCommandMode.activate();
        this.parsingWorkspaceStatus.activate();
        this.activeConfigName.activate();
    }

    public deactivate(): void {
        this.isInitializingWorkspace.deactivate();
        this.isIndexingWorkspace.deactivate();
        this.isParsingWorkspace.deactivate();
        this.isParsingWorkspacePaused.deactivate();
        this.isParsingFiles.deactivate();
        this.isUpdatingIntelliSense.deactivate();
        this.isRunningCodeAnalysis.deactivate();
        this.isCodeAnalysisPaused.deactivate();
        this.codeAnalysisProcessed.deactivate();
        this.codeAnalysisTotal.deactivate();
        this.referencesCommandMode.deactivate();
        this.parsingWorkspaceStatus.deactivate();
        this.activeConfigName.deactivate();
    }

    public dispose(): void {
        this.isInitializingWorkspace.dispose();
        this.isIndexingWorkspace.dispose();
        this.isParsingWorkspace.dispose();
        this.isParsingWorkspacePaused.dispose();
        this.isParsingFiles.dispose();
        this.isUpdatingIntelliSense.dispose();
        this.isRunningCodeAnalysis.dispose();
        this.isCodeAnalysisPaused.dispose();
        this.codeAnalysisProcessed.dispose();
        this.codeAnalysisTotal.dispose();
        this.referencesCommandMode.dispose();
        this.parsingWorkspaceStatus.dispose();
        this.activeConfigName.dispose();
    }
}

export interface Client {
    readonly ready: Promise<void>;
    InitializingWorkspaceChanged: vscode.Event<boolean>;
    IndexingWorkspaceChanged: vscode.Event<boolean>;
    ParsingWorkspaceChanged: vscode.Event<boolean>;
    ParsingWorkspacePausedChanged: vscode.Event<boolean>;
    ParsingFilesChanged: vscode.Event<boolean>;
    IntelliSenseParsingChanged: vscode.Event<boolean>;
    RunningCodeAnalysisChanged: vscode.Event<boolean>;
    CodeAnalysisPausedChanged: vscode.Event<boolean>;
    CodeAnalysisProcessedChanged: vscode.Event<number>;
    CodeAnalysisTotalChanged: vscode.Event<number>;
    ReferencesCommandModeChanged: vscode.Event<refs.ReferencesCommandMode>;
    TagParserStatusChanged: vscode.Event<string>;
    ActiveConfigChanged: vscode.Event<string>;
    RootPath: string;
    RootRealPath: string;
    RootUri?: vscode.Uri;
    RootFolder?: vscode.WorkspaceFolder;
    Name: string;
    TrackedDocuments: Map<string, vscode.TextDocument>;
    onDidChangeSettings(event: vscode.ConfigurationChangeEvent): Promise<Record<string, string>>;
    onDidOpenTextDocument(document: vscode.TextDocument): void;
    onDidCloseTextDocument(document: vscode.TextDocument): void;
    onDidChangeVisibleTextEditors(editors: readonly vscode.TextEditor[]): Promise<void>;
    onDidChangeTextEditorVisibleRanges(uri: vscode.Uri): Promise<void>;
    onDidChangeTextDocument(textDocumentChangeEvent: vscode.TextDocumentChangeEvent): void;
    onRegisterCustomConfigurationProvider(provider: CustomConfigurationProvider1): Thenable<void>;
    updateCustomConfigurations(requestingProvider?: CustomConfigurationProvider1): Thenable<void>;
    updateCustomBrowseConfiguration(requestingProvider?: CustomConfigurationProvider1): Thenable<void>;
    provideCustomConfigurations(docUris: vscode.Uri[], batchId: number): Promise<void>;
    logDiagnostics(): Promise<void>;
    rescanFolder(): Promise<void>;
    toggleReferenceResultsView(): void;
    setCurrentConfigName(configurationName: string): Thenable<void>;
    getCurrentConfigName(): Thenable<string | undefined>;
    getCurrentConfigCustomVariable(variableName: string): Thenable<string>;
    waitForTagParsing(timeout: number, token: vscode.CancellationToken): Promise<boolean>;
    getVcpkgInstalled(): Thenable<boolean>;
    getVcpkgEnabled(): Thenable<boolean>;
    getCurrentCompilerPathAndArgs(): Thenable<util.CompilerPathAndArgs | undefined>;
    getKnownCompilers(): Thenable<configs.KnownCompiler[] | undefined>;
    takeOwnership(document: vscode.TextDocument): void;
    sendDidOpen(document: vscode.TextDocument): Promise<void>;
    requestSwitchHeaderSource(rootUri: vscode.Uri, fileName: string, token: vscode.CancellationToken): Thenable<string>;
    getTranslationUnitSourceCandidates(uri: vscode.Uri, token: vscode.CancellationToken): Promise<GetTranslationUnitSourceCandidatesResult>;
    selectTranslationUnit(uri: vscode.Uri, translationUnit: string): Promise<void>;
    updateActiveDocumentTextOptions(): void;
    didChangeActiveEditor(editor?: vscode.TextEditor, selection?: Range): Promise<void>;
    foldAllInactiveRegions(): Promise<void>;
    unfoldAllInactiveRegions(): Promise<void>;
    restartIntelliSenseForFile(document: vscode.TextDocument): Promise<void>;
    activate(): void;
    selectionChanged(selection: Range): Promise<void>;
    resetDatabase(): Promise<void>;
    deactivate(): void;
    promptSelectIntelliSenseConfiguration(sender?: any): Promise<void>;
    rescanCompilers(sender?: any): Promise<void>;
    pauseParsing(): Promise<void>;
    resumeParsing(): Promise<void>;
    PauseCodeAnalysis(): Promise<void>;
    ResumeCodeAnalysis(): Promise<void>;
    CancelCodeAnalysis(): Promise<void>;
    handleConfigurationSelectCommand(config?: string): Promise<void>;
    handleConfigurationProviderSelectCommand(): Promise<void>;
    handleShowActiveCodeAnalysisCommands(): Promise<void>;
    handleShowIdleCodeAnalysisCommands(): Promise<void>;
    handleReferencesIcon(): Promise<void>;
    handleConfigurationEditCommand(viewColumn?: vscode.ViewColumn): Promise<void>;
    handleConfigurationEditJSONCommand(viewColumn?: vscode.ViewColumn): Promise<void>;
    handleConfigurationEditUICommand(viewColumn?: vscode.ViewColumn): Promise<void>;
    handleAddToIncludePathCommand(path: string): Promise<void>;
    handleGoToDirectiveInGroup(next: boolean): Promise<void>;
    handleGenerateDoxygenComment(args: DoxygenCodeActionCommandArguments | vscode.Uri | undefined): Promise<void>;
    handleRunCodeAnalysisOnActiveFile(): Promise<void>;
    handleRunCodeAnalysisOnOpenFiles(): Promise<void>;
    handleRunCodeAnalysisOnAllFiles(): Promise<void>;
    handleRemoveAllCodeAnalysisProblems(): Promise<void>;
    handleRemoveCodeAnalysisProblems(refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void>;
    handleFixCodeAnalysisProblems(workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void>;
    handleDisableAllTypeCodeAnalysisProblems(code: string, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void>;
    handleCreateDeclarationOrDefinition(isCopyToClipboard: boolean, codeActionRange?: Range): Promise<void>;
    handleExtractToFunction(extractAsGlobal: boolean): Promise<void>;
    onInterval(): void;
    dispose(): void;
    addFileAssociations(fileAssociations: string, languageId: string): void;
    sendDidChangeSettings(): Promise<void>;
    isInitialized(): boolean;
    getShowConfigureIntelliSenseButton(): boolean;
    setShowConfigureIntelliSenseButton(show: boolean): void;
    addTrustedCompiler(path: string): Promise<void>;
    getCopilotHoverProvider(): CopilotHoverProvider | undefined;
    getIncludes(uri: vscode.Uri, maxDepth: number): Promise<GetIncludesResult>;
    getChatContext(uri: vscode.Uri, token: vscode.CancellationToken): Promise<ChatContextResult>;
    filesEncodingChanged(filesEncodingChanged: FilesEncodingChanged): void;
    getCompletionContext(fileName: vscode.Uri, caretOffset: number, featureFlag: CopilotCompletionContextFeatures, maxSnippetCount: number, maxSnippetLength: number, doAggregateSnippets: boolean, token: vscode.CancellationToken): Promise<CopilotCompletionContextResult>;
}

export function createClient(workspaceFolder?: vscode.WorkspaceFolder): Client {
    if (isInstrumentationEnabled) {
        instrument(vscode.languages, { name: "languages" });
        instrument(vscode.window, { name: "window" });
        instrument(vscode.workspace, { name: "workspace" });
        instrument(vscode.commands, { name: "commands" });
        instrument(vscode.debug, { name: "debug" });
        instrument(vscode.env, { name: "env" });
        instrument(vscode.extensions, { name: "extensions" });
        return instrument(new DefaultClient(workspaceFolder), { ignore: ["enqueue", "onInterval", "logTelemetry"] });
    }
    return new DefaultClient(workspaceFolder);
}

export function createNullClient(): Client {
    return new NullClient();
}

export class DefaultClient implements Client {
    private static readonly autoFoldedEditors = new WeakSet<vscode.TextEditor>();
    private disposables: vscode.Disposable[] = [];
    private documentFormattingProviderDisposable: vscode.Disposable | undefined;
    private formattingRangeProviderDisposable: vscode.Disposable | undefined;
    private onTypeFormattingProviderDisposable: vscode.Disposable | undefined;
    private inlayHintsProvider: InlayHintsProvider | undefined;
    private semanticTokensProvider: SemanticTokensProvider | undefined;
    private semanticTokensProviderDisposable: vscode.Disposable | undefined;
    private innerConfiguration?: configs.CppProperties;
    private rootPathFileWatcher?: vscode.FileSystemWatcher;
    private editorConfigWatcher?: EditorConfigWatcher;
    private rootFolder?: vscode.WorkspaceFolder;
    private rootRealPath: string;
    private workspaceStoragePath: string;
    private trackedDocuments = new Map<string, vscode.TextDocument>();
    private inactiveRegionsDecorations = new Map<string, DecorationRangesPair>();
    private inactiveRegions = new InactiveRegionStore();
    private pendingInactiveRegionFoldingOperations = new WeakMap<vscode.TextEditor, InactiveRegionFoldingOperation>();
    private inactiveRegionReportingEnabled: boolean;
    private settingsTracker: SettingsTracker;
    private loggingLevel: number = 1;
    private configurationProvider?: string;
    private mergeConfigurations: boolean = false;
    private includePath?: string[];
    private defines?: string[];
    private forcedInclude?: string[];
    private browsePath?: string[];
    private hoverProvider: HoverProvider | undefined;
    private copilotHoverProvider: CopilotHoverProvider | undefined;
    private copilotCompletionProvider?: CopilotCompletionContextProvider;
    // Module interface file generation (see moduleInterfaceCompiler.ts):
    // the generation configuration (set when a module interface compiler is
    // configured) and the watcher that triggers regeneration when a module
    // interface unit or a header changes. The generation chain is static
    // (shared across all client instances) and serializes the
    // watcher-triggered regenerations and the runs of restarting clients,
    // so two generators never write to the same directory concurrently
    // (generation runs are additionally coordinated across processes with
    // a lock in the target directory). The startup generation is scheduled
    // after the client initializes (see init) instead of blocking the
    // language server startup.
    private moduleFileGeneration?: ModuleFileGenerationSettings;
    private moduleFileWatcher?: vscode.FileSystemWatcher;
    private moduleFileRegenerationTimer?: NodeJS.Timeout;
    /**
     * The pending regeneration with the language server stopped (see
     * armModuleFileServerRestart): set when a generation found module
     * interface files in use, and re-armed by every generation that still
     * does.
     */
    private moduleFileServerRestartTimer?: NodeJS.Timeout;
    /** The module interface files the last generation found in use (the ones the language server is stopped for). */
    private moduleFileOutputsInUse: string[] = [];
    /**
     * The module interface files that were in use even with the language
     * server stopped (see regenerateModuleFilesWithStoppedLanguageServer):
     * another process keeps them open, which a further stop cannot release.
     * Mapped to the time each was found so. STATIC, because the state has to
     * survive the client recreation that follows a stop: the recreated
     * client's startup generation finds the files in use too, and would
     * otherwise request a stop again -- an endless cycle of language server
     * restarts without any further edit. While a file is listed here, it is
     * polled for becoming writable, and a stop is attempted for it again
     * only after its retry period.
     */
    private static readonly moduleFileOutputsLockedExternally: Map<string, number> = new Map<string, number>();
    /**
     * How many consecutive stop attempts found outputs still in use: the
     * retry period grows with each (see externallyLockedOutputRetryMs), and
     * a generation that finds no output in use resets it.
     */
    private static moduleFileFutileOutputStops: number = 0;
    /** The pending request for an ordinary generation that re-examines the outputs held by another process once their retry period has passed. */
    private moduleFileExternalLockRetryTimer?: NodeJS.Timeout;
    /**
     * Module interface files an EXTERNAL generation replaced while the
     * shared language server may have had them read. STATIC like the state
     * around it: the server is shared, and the stop these ask for must
     * outlive the client that found them. On Linux and macOS the
     * IntelliSense engine keeps a module interface file it has read mapped
     * for the lifetime of its process, and a mapping survives the
     * replacement of the file: the server has to be stopped once for it to
     * read the new file -- restarting a document's IntelliSense is not that.
     * The stop is requested like one for an output in use, and a generation
     * that finds NOTHING in use (it skipped every unit, the metadata being
     * current) does not cancel it, as it used to: importers kept the old
     * exports although the files said otherwise. Windows needs none of
     * this: a file the engine has mapped cannot be replaced there at all.
     */
    private static moduleFileMappedOutputsReplaced: string[] = [];
    /**
     * The module interface files of the output directory as this client saw
     * them after its last generation (see moduleFilesReplacedSinceLastLook).
     */
    private moduleFileOutputsSeen: Map<string, FileStamp | undefined> | undefined;
    /** The generation metadata as this client saw it after its last generation: another window's generation rewrites it. */
    private moduleFileMetadataSeen: FileStamp | undefined;
    /**
     * The module interface files that changed since this client's last
     * generation without its own run touching them (see
     * moduleFilesReplacedSinceLastLook): another window's generation
     * replaced them. Of the run that just completed.
     */
    private moduleFileOutputsReplaced: string[] = [];
    /**
     * The files that VS Code's watchers cannot report (under
     * "files.watcherExclude"), with their last stamp -- undefined for a file
     * that is missing: they are polled, since no watcher event arrives for
     * them (see updateModuleFilePolledInputs).
     */
    private moduleFilePolledInputs: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
    private moduleFilePolledInputsTimer?: NodeJS.Timeout;
    /** How often the files that no watcher reports, and the outputs held by another process, are polled. */
    private static readonly moduleFilePolledInputsIntervalMs: number = 5000;
    /**
     * The module interface units discovered by this workspace's file search
     * that the recursive workspace watcher does not report (see
     * updateModuleFileDependencyWatchers): units under a watcher-excluded
     * path, and units reached through an in-workspace directory symbolic
     * link, which the workspace watcher does not follow. Their paths stay
     * watched -- and polled while they are missing or excluded -- even once
     * a unit is deleted and no longer discovered, so that restoring it is
     * noticed. A path leaves the set when the unit exists and is covered by
     * the workspace watcher again.
     *
     * Static, so that it spans client instances: a recreated client's
     * discovery sees the file system only, and a deleted unit is not part
     * of it.
     */
    private static readonly moduleFileUncoveredInterfaceUnits: Set<string> = new Set<string>();
    /**
     * Whether a module interface file generation is in flight -- a run is
     * in progress on the generation chain. Static: the chain spans client
     * instances.
     */
    private static moduleFileGenerationRunning: boolean = false;
    /**
     * The module interface files in the output directory (as event keys,
     * see moduleOutputEventKey) that events were reported about while a
     * generation was in flight. They are decided once the run is over: an
     * event about a file the run wrote or removed was the generator's own
     * (possibly transient) write, anything else was somebody else's change,
     * which must still schedule a regeneration.
     */
    private static moduleFileQueuedOutputEvents: string[] = [];
    /**
     * The module interface files in the output directory the last generation
     * wrote or removed in place without recording them as its outputs --
     * partial outputs of failed compilations, candidates of conditionally
     * ambiguous declarations (see ModuleFileGenerationResult.touchedOutputs).
     * The file system can report such a write a second time a few seconds
     * later (Windows, when a file's timestamps settle): those events are
     * still the generator's own and must not schedule a run. The set is
     * dropped after a grace period, so that a later replacement of one of
     * the files by the user is reported.
     */
    private static moduleFileTransientOutputs: Set<string> = new Set<string>();
    /** Clears moduleFileTransientOutputs when its grace period is over. */
    private static moduleFileTransientOutputsTimer: NodeJS.Timeout | undefined;
    /**
     * How long the transient writes of the last generation are still taken
     * for its own: longer than the few seconds after which Windows can
     * report a file change a second time, when the file's timestamps settle
     * in the directory index.
     */
    private static readonly moduleFileTransientOutputsGraceMs: number = 30000;
    /**
     * How long no generation may find a module interface file in use before
     * the language server is stopped for the regeneration.
     */
    private static readonly moduleFileServerRestartQuietPeriodMs: number = 10000;
    /** Whether a module file generation of this client is currently in flight. */
    private moduleFileGenerationInFlight: boolean = false;
    /** Whether inputs changed while a generation was in flight (requests one follow-up run). */
    private moduleFileGenerationDirty: boolean = false;
    /** The effective C++ standard used by the last module file generation. */
    private moduleFileGenerationStandard?: string;
    /**
     * The generation metadata content hash observed after the last
     * generation run: a change on the next run (with a zero compile count)
     * means another process completed a generation, and the open documents
     * are refreshed even though this run compiled nothing.
     */
    private moduleFileGenerationMetadataHash: string | undefined;
    /** Whether a module file generation has been started by this client. */
    private moduleFileGenerationStarted: boolean = false;
    /**
     * Watchers for the tracked dependencies of the module interface units
     * that the workspace module file watcher does not cover (e.g. headers
     * resolved through include directories outside the workspace, or files
     * with extensions the workspace watcher does not watch). Refreshed
     * after each generation.
     *
     * They OUTLIVE this client: the clients are recreated after a language
     * server stop, and disposing their watchers would open a gap -- between
     * the old client's disposal and the recreated client's first generation
     * -- in which no watcher reports a dependency. A macro-included header
     * changed in that gap would leave its module stale, since such a header
     * is in no fingerprint. A disposed client therefore hands its watchers
     * over (see handOverModuleFileWatchers) to the client recreated for the
     * same workspace folder, which takes them over in its constructor; their
     * events are that successor's from then on (see moduleFileWatcherOwner).
     */
    private moduleFileDependencyWatchers: Map<string, ModuleDependencyWatcher> = new Map<string, ModuleDependencyWatcher>();
    /**
     * Whose events this client's dependency watchers are: itself, or -- once
     * it was disposed and a successor took the watchers over -- that
     * successor (see handOverModuleFileWatchers). The watchers hold on to
     * this cell only, not to the client that created them.
     */
    private moduleFileWatcherOwner: WatcherOwner<DefaultClient> = new WatcherOwner<DefaultClient>(this);
    /** The hand-overs in progress, by workspace folder (see WatcherHandover). */
    private static readonly moduleFileWatchersInHandover: WatcherHandover<HandedOverModuleFileWatchers, DefaultClient> = new WatcherHandover<HandedOverModuleFileWatchers, DefaultClient>();
    /**
     * Announce the successor of this client: the client recreated for the
     * same workspace folder (see ClientCollection.recreateClients) takes
     * this client's dependency watchers over when it is created. Until then
     * -- and in case there is no successor, until this client is disposed --
     * they stay registered, so that no dependency goes unobserved while the
     * clients are replaced. Without this announcement a disposed client's
     * watchers are disposed with it.
     */
    private handOverModuleFileWatchers(): void {
        if (this.moduleFileDependencyWatchers.size > 0) {
            DefaultClient.moduleFileWatchersInHandover.offer(this.watcherHandoverKey(), {
                owner: this.moduleFileWatcherOwner,
                payload: { watchers: this.moduleFileDependencyWatchers, artifacts: this.moduleFileGeneratorArtifacts }
            });
        }
    }
    /** The workspace folder of a hand-over: by it the successor is told apart (no folder: an empty key). */
    private watcherHandoverKey(): string {
        return this.rootFolder !== undefined ? util.asFolder(this.rootFolder.uri) : "";
    }
    /**
     * Takes the dependency watchers of this client's announced predecessor
     * over (see the constructor): they keep observing without a gap, and
     * their events are this client's from now on.
     */
    private takeOverModuleFileWatchers(): void {
        const offered: Offered<HandedOverModuleFileWatchers, DefaultClient> | undefined =
            DefaultClient.moduleFileWatchersInHandover.take(this.watcherHandoverKey(), this);
        if (offered === undefined) {
            return;
        }
        this.moduleFileDependencyWatchers = offered.payload.watchers;
        this.moduleFileWatcherOwner = offered.owner;
        // What was the generator's own is this client's to recognize from
        // the start: the file system may still report the last run's writes
        // (a second time) now, and they must not pass for a change.
        for (const artifact of offered.payload.artifacts) {
            this.moduleFileGeneratorArtifacts.add(artifact);
        }
    }
    /** Disposes this client's dependency watchers, handed over or not. */
    private disposeModuleFileDependencyWatchers(): void {
        this.moduleFileDependencyWatchers.forEach((watcher: ModuleDependencyWatcher) => watcher.watcher.dispose());
        this.moduleFileDependencyWatchers.clear();
    }
    /**
     * Announce the successor of the given client, before that is created
     * (see ClientCollection.recreateClients).
     */
    public static handOverModuleFileWatchersOf(client: Client): void {
        if (client instanceof DefaultClient) {
            client.handOverModuleFileWatchers();
        }
    }
    /**
     * The generator's own files in the module output directory -- its module
     * interface files and the compiler by-products of its units, as the keys
     * isGeneratorArtifact expects (the metadata and the lock directories are
     * recognized by name there). The DIRECTORY watchers consult this set
     * when an event arrives, and it is refreshed in place before and after
     * every generation: a watcher retained from an earlier generation
     * filters with the CURRENT set, so a module added or renamed later has
     * its outputs recognized from their very first write. With a set
     * captured when the watcher was created, every rebuild of such a module
     * would schedule another one, for as long as its outputs are rebuilt.
     */
    private readonly moduleFileGeneratorArtifacts: Set<string> = new Set<string>();
    /**
     * The "files.watcherExclude" patterns of the workspace folder as last
     * read by updateModuleFileDependencyWatchers (see WatcherExclusions): VS
     * Code excludes those paths from every RECURSIVE watcher of the folder,
     * the workspace module file watcher and the extension's directory
     * watchers alike, so a file under them is not covered by the workspace
     * watcher and needs a per-file watcher.
     */
    private moduleFileWatcherExclusions: WatcherExclusions = new WatcherExclusions(undefined, undefined, process.platform !== "linux");
    private static moduleFileGenerationChain: Promise<void> = Promise.resolve();
    /**
     * Whether a regeneration was requested since the last generation began
     * (by a watcher or poll event, a settings change, ...). The generation
     * that begins consumes every request made before it; a request made
     * while it runs, or after it, leaves this set.
     */
    private static moduleFileRegenerationPending: boolean = false;
    /**
     * Whether the last generation ran with the language server stopped (see
     * regenerateModuleFilesWithStoppedLanguageServer) and got through: the
     * client recreated after it takes its result as its own last generation.
     * Its startup generation then does not rebuild the units that are stale
     * on the first check of every run (those with unknowable dependencies):
     * the new language server may have mapped such a unit's fresh output
     * already, and the rebuild would find the output in use and request
     * another stop -- and so on, without any further edit (see init).
     */
    private static moduleFileGeneratedWithStoppedServer: boolean = false;
    /**
     * The effective C++ standard used by the last stopped-server generation
     * (see moduleFileGeneratedWithStoppedServer).
     */
    private static moduleFileStoppedGenerationStandard: string | undefined = undefined;
    /**
     * Stamps of the polled files captured right before the last
     * stopped-server generation, so the recreated client can tell whether a
     * polled file changed during that run.
     */
    private static moduleFileStoppedGenerationPolledStamps: ReadonlyMap<string, FileStamp | undefined> | undefined = undefined;
    /**
     * The units the last stopped-server generation left deferred -- their
     * outputs were in use even then (held by another process), so it did not
     * regenerate them (see moduleFileGeneratedWithStoppedServer): the
     * recreated client's startup generation must not take their inputs as
     * unchanged, or they would be skipped, nothing would be found in use,
     * and their retry would go -- the modules would stay stale.
     */
    private static moduleFileStoppedGenerationDeferredUnits: readonly string[] | undefined = undefined;
    /**
     * Whether this client's next generation may take the inputs as unchanged
     * since the generation with the language server stopped that precedes it
     * (see moduleFileGeneratedWithStoppedServer): set when the client is
     * recreated and nothing has been requested since that generation began;
     * cleared by the generation that begins, and by every regeneration
     * requested before it -- a request is a change.
     */
    private moduleFileInputsUnchangedSinceStoppedGeneration: boolean = false;

    public lastCustomBrowseConfiguration: PersistentFolderState<WorkspaceBrowseConfiguration | undefined> | undefined;
    public lastCustomBrowseConfigurationProviderId: PersistentFolderState<string | undefined> | undefined;
    public lastCustomBrowseConfigurationProviderVersion: PersistentFolderState<Version> | undefined;
    public currentCaseSensitiveFileSupport: PersistentWorkspaceState<boolean> | undefined;
    public currentCopilotHoverEnabled: PersistentWorkspaceState<string> | undefined;
    private registeredProviders: PersistentFolderState<string[]> | undefined;

    private configStateReceived: ConfigStateReceived = { compilers: false, compileCommands: false, configProviders: undefined, timeout: false };
    private showConfigureIntelliSenseButton: boolean = false;
    private pendingTagParsingCalls: PendingTagParsingCall[] = [];

    // The "model" that is displayed via the UI (status bar).
    private model: ClientModel = new ClientModel();

    public get InitializingWorkspaceChanged(): vscode.Event<boolean> { return this.model.isInitializingWorkspace.ValueChanged; }
    public get IndexingWorkspaceChanged(): vscode.Event<boolean> { return this.model.isIndexingWorkspace.ValueChanged; }
    public get ParsingWorkspaceChanged(): vscode.Event<boolean> { return this.model.isParsingWorkspace.ValueChanged; }
    public get ParsingWorkspacePausedChanged(): vscode.Event<boolean> { return this.model.isParsingWorkspacePaused.ValueChanged; }
    public get ParsingFilesChanged(): vscode.Event<boolean> { return this.model.isParsingFiles.ValueChanged; }
    public get IntelliSenseParsingChanged(): vscode.Event<boolean> { return this.model.isUpdatingIntelliSense.ValueChanged; }
    public get RunningCodeAnalysisChanged(): vscode.Event<boolean> { return this.model.isRunningCodeAnalysis.ValueChanged; }
    public get CodeAnalysisPausedChanged(): vscode.Event<boolean> { return this.model.isCodeAnalysisPaused.ValueChanged; }
    public get CodeAnalysisProcessedChanged(): vscode.Event<number> { return this.model.codeAnalysisProcessed.ValueChanged; }
    public get CodeAnalysisTotalChanged(): vscode.Event<number> { return this.model.codeAnalysisTotal.ValueChanged; }
    public get ReferencesCommandModeChanged(): vscode.Event<refs.ReferencesCommandMode> { return this.model.referencesCommandMode.ValueChanged; }
    public get TagParserStatusChanged(): vscode.Event<string> { return this.model.parsingWorkspaceStatus.ValueChanged; }
    public get ActiveConfigChanged(): vscode.Event<string> { return this.model.activeConfigName.ValueChanged; }
    public isInitialized(): boolean { return this.languageClient.isInitialized && this.innerConfiguration !== undefined; }
    public getShowConfigureIntelliSenseButton(): boolean { return this.showConfigureIntelliSenseButton; }
    public setShowConfigureIntelliSenseButton(show: boolean): void { this.showConfigureIntelliSenseButton = show; }

    private lastInvokedLspMessage: string = ""; // e.g. cpptools/hover

    /**
     * don't use this.rootFolder directly since it can be undefined
     */
    public get RootPath(): string {
        return this.rootFolder ? this.rootFolder.uri.fsPath : "";
    }
    public get RootRealPath(): string {
        return this.rootRealPath;
    }
    public get RootUri(): vscode.Uri | undefined {
        return this.rootFolder ? this.rootFolder.uri : undefined;
    }
    public get RootFolder(): vscode.WorkspaceFolder | undefined {
        return this.rootFolder;
    }
    public get Name(): string {
        return this.getName(this.rootFolder);
    }
    public get TrackedDocuments(): Map<string, vscode.TextDocument> {
        return this.trackedDocuments;
    }
    public get IsTagParsing(): boolean {
        return this.model.isParsingWorkspace.Value || this.model.isParsingFiles.Value || this.model.isInitializingWorkspace.Value || this.model.isIndexingWorkspace.Value;
    }
    public get ReferencesCommandMode(): refs.ReferencesCommandMode {
        return this.model.referencesCommandMode.Value;
    }

    public get languageClient(): LanguageClient {
        return languageClient;
    }

    public get configuration(): configs.CppProperties {
        if (!this.innerConfiguration) {
            throw new Error("Attempting to use configuration before initialized");
        }
        return this.innerConfiguration;
    }

    public get AdditionalEnvironment(): Record<string, string | string[]> {
        return {
            workspaceFolderBasename: this.Name,
            workspaceStorage: this.workspaceStoragePath,
            execPath: process.execPath,
            pathSeparator: (os.platform() === 'win32') ? "\\" : "/",
            userHome: os.homedir()
        };
    }

    // If there are any pending calls that were waiting for tag parsing to complete, we can resolve them since it's finished. If there are no pending calls, this does nothing.
    private resolvePendingTagParsingCallsIfReady(): void {
        if (!this.pendingTagParsingCalls.length || this.IsTagParsing) {
            return;
        }

        const pendingCalls: PendingTagParsingCall[] = this.pendingTagParsingCalls;
        this.pendingTagParsingCalls = [];
        pendingCalls.forEach(pendingCall => {
            if (pendingCall.timer) {
                clearTimeout(pendingCall.timer);
            }
            pendingCall.cancellationListener.dispose();
            pendingCall.promise.resolve(true);
        });
    }

    public async waitForTagParsing(timeout: number, token: vscode.CancellationToken): Promise<boolean> {
        // On initialization, the client has UI bools all set to false which could cause an early return. We want to ensure it's ready first.
        await this.ready;

        if (!this.IsTagParsing) {
            return true;
        }

        if (token.isCancellationRequested) {
            throw new vscode.CancellationError();
        }

        const pendingCall: PendingTagParsingCall = {
            promise: new ManualPromise<boolean>(),

            timer: global.setTimeout(() => {
                const index: number = this.pendingTagParsingCalls.indexOf(pendingCall);
                if (index !== -1) {
                    this.pendingTagParsingCalls.splice(index, 1);
                }
                pendingCall.cancellationListener.dispose();
                pendingCall.promise.resolve(false);
            }, timeout),

            cancellationListener: token.onCancellationRequested(() => {
                const index: number = this.pendingTagParsingCalls.indexOf(pendingCall);
                if (index !== -1) {
                    this.pendingTagParsingCalls.splice(index, 1);
                }
                clearTimeout(pendingCall.timer);
                pendingCall.cancellationListener.dispose();
                pendingCall.promise.reject(new vscode.CancellationError());
            })
        };

        this.pendingTagParsingCalls.push(pendingCall);
        return pendingCall.promise;
    }

    private getName(workspaceFolder?: vscode.WorkspaceFolder): string {
        return workspaceFolder ? workspaceFolder.name : "untitled";
    }

    public static updateClientConfigurations(): void {
        clients.forEach(client => {
            if (client instanceof DefaultClient) {
                const defaultClient: DefaultClient = client as DefaultClient;
                if (!client.isInitialized() || !compilerDefaults) {
                    // This can randomly get hit when adding/removing workspace folders.
                    return;
                }
                defaultClient.configuration.CompilerDefaults = compilerDefaults;
                defaultClient.configuration.handleConfigurationChange();
            }
        });
    }

    private static readonly configurationProvidersLabel: string = "configuration providers";
    private static readonly compileCommandsLabel: string = "compile_commands.json";
    private static readonly compilersLabel: string = "compilers";

    public async showSelectIntelliSenseConfiguration(paths: string[], preferredPathSeparator: string, compilersOnly?: boolean): Promise<number> {
        paths = paths.map(p => p.replace(/[\\/]/g, preferredPathSeparator));
        const options: vscode.QuickPickOptions = {};
        options.placeHolder = compilersOnly || !vscode.workspace.workspaceFolders || !this.RootFolder ?
            localize("select.compiler", "Select a compiler to configure for IntelliSense") :
            vscode.workspace.workspaceFolders.length > 1 ?
                localize("configure.intelliSense.forFolder", "How would you like to configure IntelliSense for the '{0}' folder?", this.RootFolder.name) :
                localize("configure.intelliSense.thisFolder", "How would you like to configure IntelliSense for this folder?");

        const items: IndexableQuickPickItem[] = [];
        let isCompilerSection: boolean = false;
        for (let i: number = 0; i < paths.length; i++) {
            const compilerName: string = path.basename(paths[i]);
            const isCompiler: boolean = isCompilerSection && compilerName !== paths[i];

            if (isCompiler) {
                const path: string | undefined = paths[i].replace(compilerName, "");
                const description: string = localize("found.string", "Found at {0}", path);
                const label: string = localize("use.compiler", "Use {0}", compilerName);
                items.push({ label: label, description: description, index: i });
            } else if (paths[i] === DefaultClient.configurationProvidersLabel) {
                items.push({ label: localize("configuration.providers", "configuration providers"), index: i, kind: vscode.QuickPickItemKind.Separator });
            } else if (paths[i] === DefaultClient.compileCommandsLabel) {
                items.push({ label: paths[i], index: i, kind: vscode.QuickPickItemKind.Separator });
            } else if (paths[i] === DefaultClient.compilersLabel) {
                isCompilerSection = true;
                items.push({ label: localize("compilers", "compilers"), index: i, kind: vscode.QuickPickItemKind.Separator });
            } else {
                items.push({ label: paths[i], index: i });
            }
        }

        const selection: IndexableQuickPickItem | undefined = await vscode.window.showQuickPick(items, options);
        return selection ? selection.index : -1;
    }

    public async showPrompt(sender?: any): Promise<void> {
        const buttonMessage: string = localize("selectIntelliSenseConfiguration.string", "Select IntelliSense Configuration...");
        const value: string | undefined = await vscode.window.showInformationMessage(localize("setCompiler.message", "You do not have IntelliSense configured. Unless you set your own configurations, IntelliSense may not be functional."), buttonMessage);
        if (value === buttonMessage) {
            return this.handleIntelliSenseConfigurationQuickPick(sender);
        }
    }

    public async handleIntelliSenseConfigurationQuickPick(sender?: any, showCompilersOnly?: boolean): Promise<void> {
        const settings: CppSettings = new CppSettings(showCompilersOnly ? undefined : this.RootUri);
        const paths: string[] = [];
        const configProviders: CustomConfigurationProvider1[] | undefined = showCompilersOnly ? undefined : this.configStateReceived.configProviders;
        if (configProviders && configProviders.length > 0) {
            paths.push(DefaultClient.configurationProvidersLabel);
            for (const provider of configProviders) {
                paths.push(localize("use.provider", "Use {0}", provider.name));
            }
        }
        const configProvidersIndex: number = paths.length;
        const configProviderCount: number = configProvidersIndex === 0 ? 0 : configProvidersIndex - 1;
        if (!showCompilersOnly && this.compileCommandsPaths.length > 0) {
            paths.push(DefaultClient.compileCommandsLabel);
            for (const compileCommandsPath of this.compileCommandsPaths) {
                paths.push(localize("use.compileCommands", "Use {0}", compileCommandsPath));
            }
        }
        const compileCommandsIndex: number = paths.length;
        const compileCommandsCount: number = compileCommandsIndex === configProvidersIndex ? 0 : compileCommandsIndex - configProvidersIndex - 1;
        paths.push(DefaultClient.compilersLabel);
        if (compilerDefaults?.knownCompilers !== undefined) {
            const tempPaths: string[] = compilerDefaults.knownCompilers.map(function (a: configs.KnownCompiler): string { return a.path; });
            let clFound: boolean = false;
            // Remove all but the first cl path.
            for (const path of tempPaths) {
                if (clFound) {
                    if (!util.isCl(path)) {
                        paths.push(path);
                    }
                } else {
                    if (util.isCl(path)) {
                        clFound = true;
                    }
                    paths.push(path);
                }
            }
        }
        const compilersIndex: number = paths.length;
        const compilerCount: number = compilersIndex === compileCommandsIndex ? 0 : compilersIndex - compileCommandsIndex - 1;
        paths.push(localize("selectAnotherCompiler.string", "Select another compiler on my machine..."));
        let installShown = true;
        if (isWindows && util.getSenderType(sender) !== 'walkthrough') {
            paths.push(localize("installCompiler.string", "Help me install a compiler"));
        } else if (!isWindows) {
            paths.push(localize("installCompiler.string.nix", "Install a compiler"));
        } else {
            installShown = false;
        }
        paths.push(localize("noConfig.string", "Do not configure with a compiler (not recommended)"));
        let preferredPathSeparator: string = settings.preferredPathSeparator;
        if (preferredPathSeparator === "Forward Slash") {
            preferredPathSeparator = "/";
        } else if (preferredPathSeparator === "Backslash") {
            preferredPathSeparator = "\\";
        }
        const index: number = await this.showSelectIntelliSenseConfiguration(paths, preferredPathSeparator, showCompilersOnly);
        let action: string = "";
        let configurationSelected: boolean = false;
        const fromStatusBarButton: boolean = !showCompilersOnly;
        try {
            if (index === -1) {
                action = "escaped";
                return;
            }
            if (index === paths.length - 1) {
                action = "disable";
                settings.defaultCompilerPath = "";
                await this.configuration.updateCompilerPathIfSet("");
                configurationSelected = true;
                await this.showPrompt(sender);
                return ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.CompilerPath, "disablePrompt");
            }
            if (installShown && index === paths.length - 2) {
                action = "install";
                void vscode.commands.executeCommand('C_Cpp.InstallCompiler', sender);
                return;
            }
            const showButtonSender: string = "quickPick";
            if (index === paths.length - 3 || (!installShown && index === paths.length - 2)) {
                const result: vscode.Uri[] | undefined = await vscode.window.showOpenDialog();
                if (result === undefined || result.length === 0) {
                    action = "browse dismissed";
                    return;
                }
                configurationSelected = true;
                action = "compiler browsed";
                settings.defaultCompilerPath = result[0].fsPath;
                await this.configuration.updateCompilerPathIfSet(result[0].fsPath);
                void SessionState.trustedCompilerFound.set(true);
            } else {
                configurationSelected = true;
                if (index < configProvidersIndex && configProviders) {
                    action = "select config provider";
                    const provider: CustomConfigurationProvider1 = configProviders[index - 1];
                    await this.configuration.updateCustomConfigurationProvider(provider.extensionId);
                    void this.onCustomConfigurationProviderRegistered(provider).catch(logAndReturn.undefined);
                    telemetry.logLanguageServerEvent("customConfigurationProvider", { "providerId": provider.extensionId });

                    return ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.ConfigProvider, showButtonSender);
                } else if (index < compileCommandsIndex) {
                    action = "select compile commands";
                    await this.configuration.setCompileCommands(this.compileCommandsPaths[index - configProvidersIndex - 1]);
                    return ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.CompileCommands, showButtonSender);
                } else {
                    action = "select compiler";
                    let newCompiler: string = util.isCl(paths[index]) ? "cl.exe" : paths[index];
                    newCompiler = newCompiler.replace(/[\\/]/g, preferredPathSeparator);
                    settings.defaultCompilerPath = newCompiler;
                    await this.configuration.updateCompilerPathIfSet(newCompiler);
                    void SessionState.trustedCompilerFound.set(true);
                }
            }

            await ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.CompilerPath, showButtonSender);

            await this.addTrustedCompiler(settings.defaultCompilerPath);
            DefaultClient.updateClientConfigurations();
        } finally {
            if (showCompilersOnly) {
                telemetry.logLanguageServerEvent('compilerSelection', { action, sender: util.getSenderType(sender) },
                    { compilerCount: compilerCount + 3 }); // + 3 is to match what was being incorrectly sent previously
            } else {
                telemetry.logLanguageServerEvent('configurationSelection', { action, sender: util.getSenderType(sender) },
                    { configProviderCount, compileCommandsCount, compilerCount });
            }

            // Clear the prompt state.
            // TODO: Add some way to change this state to true.
            const rootFolder: vscode.WorkspaceFolder | undefined = this.RootFolder;
            if (rootFolder && fromStatusBarButton) {
                if (configurationSelected || configProviderCount > 0) {
                    const ask: PersistentFolderState<boolean> = new PersistentFolderState<boolean>("Client.registerProvider", true, rootFolder);
                    ask.Value = false;
                }
                if (configurationSelected || compileCommandsCount > 0) {
                    const ask: PersistentFolderState<boolean> = new PersistentFolderState<boolean>("CPP.showCompileCommandsSelection", true, rootFolder);
                    ask.Value = false;
                }
                if (!configurationSelected) {
                    await this.handleConfigStatus();
                }
            }
        }
    }

    public async rescanCompilers(sender?: any): Promise<void> {
        compilerDefaults = await this.requestCompiler();
        DefaultClient.updateClientConfigurations();
        if (compilerDefaults.knownCompilers !== undefined && compilerDefaults.knownCompilers.length > 0) {
            await this.handleIntelliSenseConfigurationQuickPick(sender, true);
        }
    }

    async promptSelectIntelliSenseConfiguration(sender?: any): Promise<void> {
        if (compilerDefaults === undefined) {
            return;
        }
        if (compilerDefaults.compilerPath !== "") {
            const showCompilersOnly: boolean = util.getSenderType(sender) === 'walkthrough';
            return this.handleIntelliSenseConfigurationQuickPick(sender, showCompilersOnly);
        }
    }

    /**
     * All public methods on this class must be guarded by the "ready" promise. Requests and notifications received before the task is
     * complete are executed after this promise is resolved.
     */

    constructor(workspaceFolder?: vscode.WorkspaceFolder) {
        if (workspaceFolder !== undefined) {
            this.lastCustomBrowseConfiguration = new PersistentFolderState<WorkspaceBrowseConfiguration | undefined>("CPP.lastCustomBrowseConfiguration", undefined, workspaceFolder);
            this.lastCustomBrowseConfigurationProviderId = new PersistentFolderState<string | undefined>("CPP.lastCustomBrowseConfigurationProviderId", undefined, workspaceFolder);
            this.lastCustomBrowseConfigurationProviderVersion = new PersistentFolderState<Version>("CPP.lastCustomBrowseConfigurationProviderVersion", Version.v5, workspaceFolder);
            this.registeredProviders = new PersistentFolderState<string[]>("CPP.registeredProviders", [], workspaceFolder);
            // If this provider did the register in the last session, clear out the cached browse config.
            if (!this.isProviderRegistered(this.lastCustomBrowseConfigurationProviderId.Value)) {
                this.lastCustomBrowseConfigurationProviderId.Value = undefined;
                if (this.lastCustomBrowseConfiguration !== undefined) {
                    this.lastCustomBrowseConfiguration.Value = undefined;
                }
            }
            if (this.lastCustomBrowseConfigurationProviderId.Value) {
                this.configStateReceived.configProviders = []; // avoid waiting for the timeout if it's cached
            }
            this.registeredProviders.Value = [];
        } else {
            this.configStateReceived.configProviders = [];
            this.configStateReceived.compileCommands = true;
        }
        if (!semanticTokensLegend) {
            // Semantic token types are identified by indexes in this list of types, in the legend.
            const tokenTypesLegend: string[] = [];
            for (const e in SemanticTokenTypes) {
                // An enum is actually a set of mappings from key <=> value. Enumerate over only the names.
                // This allow us to represent the constants using an enum, which we can match in native code.
                if (isNaN(Number(e))) {
                    tokenTypesLegend.push(e);
                }
            }
            // Semantic token modifiers are bit indexes corresponding to the indexes in this list of modifiers in the legend.
            const tokenModifiersLegend: string[] = [];
            for (const e in SemanticTokenModifiers) {
                if (isNaN(Number(e))) {
                    tokenModifiersLegend.push(e);
                }
            }
            semanticTokensLegend = new vscode.SemanticTokensLegend(tokenTypesLegend, tokenModifiersLegend);
        }

        this.rootFolder = workspaceFolder;
        this.rootRealPath = this.RootPath ? util.checkDirectoryExistsSync(this.RootPath) ? fs.realpathSync(this.RootPath) : this.RootPath : "";

        // This client may succeed a client of the same workspace folder
        // whose successor was announced (the clients are recreated
        // after a language server stop): it takes over that client's
        // dependency watchers, which kept observing in the meantime.
        this.takeOverModuleFileWatchers();

        this.workspaceStoragePath = util.extensionContext?.storageUri?.fsPath ?? "";
        if (this.workspaceStoragePath.length > 0) {
            workspaceHash = path.basename(path.dirname(this.workspaceStoragePath));
        } else {
            this.workspaceStoragePath = this.RootPath ? path.join(this.RootPath, ".vscode") : "";
        }

        if (workspaceFolder && vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 1) {
            this.workspaceStoragePath = path.join(this.workspaceStoragePath, util.getUniqueWorkspaceStorageName(workspaceFolder));
        }

        const rootUri: vscode.Uri | undefined = this.RootUri;
        this.inactiveRegionReportingEnabled = new CppSettings(rootUri).inactiveRegionReportingEnabled;
        this.settingsTracker = new SettingsTracker(rootUri);

        try {
            let isFirstClient: boolean = false;
            if (firstClientStarted === undefined || languageClientCrashedNeedsRestart) {
                if (languageClientCrashedNeedsRestart) {
                    languageClientCrashedNeedsRestart = false;
                    // if we're recovering, the isStarted needs to be reset
                    // because we're starting the first client again.
                    this.languageClient.isStarted = false;
                    this.languageClient.setLanguageClient(undefined);
                }
                // A new language server process: whatever the old one had
                // read is gone with it, and no replaced module interface
                // file asks for a stop any more (see
                // moduleFileMappedOutputsReplaced).
                DefaultClient.moduleFileMappedOutputsReplaced = [];
                firstClientStarted = this.createLanguageClient();
                util.setProgress(util.getProgressExecutableStarted());
                isFirstClient = true;
            }
            void this.init(rootUri, isFirstClient).catch(logAndReturn.undefined);
        } catch (errJS) {
            const err: NodeJS.ErrnoException = errJS as NodeJS.ErrnoException;
            if (!failureMessageShown) {
                failureMessageShown = true;
                let additionalInfo: string;
                if (err.code === "EPERM") {
                    additionalInfo = localize('check.permissions', "EPERM: Check permissions for '{0}'", getLanguageServerFileName());
                } else {
                    additionalInfo = String(err);
                }
                void vscode.window.showErrorMessage(localize("unable.to.start", "Unable to start the C/C++ language server. IntelliSense features will be disabled. Error: {0}", additionalInfo));
            }
        }

        this.updateActiveDocumentTextOptions();
    }

    private async init(rootUri: vscode.Uri | undefined, isFirstClient: boolean) {
        // Taken before the first await, so that it is the first client to
        // be initialized that decides by it (see
        // moduleFileGeneratedWithStoppedServer): whether this client was
        // recreated after a generation with the language server stopped.
        const afterGenerationWithStoppedServer: boolean = DefaultClient.moduleFileGeneratedWithStoppedServer && this.moduleFileGeneration !== undefined;
        DefaultClient.moduleFileGeneratedWithStoppedServer = false;
        ui = getUI();
        ui.bind(this);
        if ((await firstClientStarted).wasShutdown) {
            this.languageClient.isStarted = true;
            return;
        }

        try {
            const workspaceFolder: vscode.WorkspaceFolder | undefined = this.rootFolder;
            this.innerConfiguration = new configs.CppProperties(this, rootUri, workspaceFolder);
            this.innerConfiguration.ConfigurationsChanged((e) => this.onConfigurationsChanged(e));
            this.innerConfiguration.SelectionChanged((e) => this.onSelectedConfigurationChanged(e));
            this.innerConfiguration.CompileCommandsChanged((e) => this.onCompileCommandsChanged(e));
            this.disposables.push(this.innerConfiguration);

            // The startup module interface file generation is scheduled here,
            // after the client has started: it runs in the background
            // (serialized on the generation chain), so the language server
            // starts immediately and a slow generation cannot delay IntelliSense
            // startup. The debounce also gives the configuration a moment to
            // load, so the generation uses the selected configuration's C++
            // standard rather than the default; a later standard change
            // re-schedules the generation (see
            // checkModuleFileGenerationStandard).
            if (this.moduleFileGeneration) {
                // This client may have been recreated after a generation
                // with the language server stopped (see
                // regenerateModuleFilesWithStoppedLanguageServer) that got
                // through, and nothing may have been requested since that
                // generation began: then everything is up to date, and the
                // startup generation must not rebuild the units that are
                // stale on the first check of every run (those with
                // unknowable dependencies) -- the new language server may
                // have mapped such a unit's fresh output already, and the
                // rebuild would find the output in use and request another
                // stop, without any further edit. The startup generation
                // takes their inputs as unchanged then (see
                // moduleFileInputsUnchangedSinceStoppedGeneration); any
                // request made before it begins is a change and cancels
                // that. (Whether the request of the startup generation
                // itself was made is told apart by taking the state before
                // scheduling it.)
                const inputsUnchangedSinceStoppedGeneration: boolean =
                    afterGenerationWithStoppedServer && !DefaultClient.moduleFileRegenerationPending;
                this.scheduleModuleFileRegeneration();
                this.moduleFileInputsUnchangedSinceStoppedGeneration = inputsUnchangedSinceStoppedGeneration;
            }

            // Ideally this would be set earlier, but the task provider expects it to also mean that `this.innerConfiguration` is set.
            this.languageClient.isStarted = true;
            clients.ActiveClient.updateActiveDocumentTextOptions();

            telemetry.logLanguageServerEvent("NonDefaultInitialCppSettings", this.settingsTracker.getUserModifiedSettings());
            failureMessageShown = false;

            if (isFirstClient) {
                workspaceReferences = new refs.ReferencesManager(this);
                // Only register file watchers and providers after the extension has finished initializing,
                // e.g. prevents empty c_cpp_properties.json from generation.
                this.registerFileWatcher();
                initializedClientCount = 0;
                this.inlayHintsProvider = new InlayHintsProvider();
                this.hoverProvider = new HoverProvider(this);
                this.copilotHoverProvider = new CopilotHoverProvider(this);

                this.disposables.push(vscode.languages.registerHoverProvider(util.documentSelector, instrument(this.copilotHoverProvider)));
                this.disposables.push(vscode.languages.registerHoverProvider(util.documentSelector, instrument(this.hoverProvider)));
                this.disposables.push(vscode.languages.registerInlayHintsProvider(util.documentSelector, instrument(this.inlayHintsProvider)));
                this.disposables.push(vscode.languages.registerRenameProvider(util.documentSelector, instrument(new RenameProvider(this))));
                this.disposables.push(vscode.languages.registerReferenceProvider(util.documentSelector, instrument(new FindAllReferencesProvider(this))));
                this.disposables.push(vscode.languages.registerDocumentSymbolProvider(util.documentSelector, instrument(new DocumentSymbolProvider()), undefined));
                this.disposables.push(vscode.languages.registerCodeActionsProvider(util.documentSelector, instrument(new CodeActionProvider(this)), undefined));

                // Because formatting can vary per folder, we need to register these providers once and leave them registered.
                // The decision of whether to provide results needs to be made on a per folder basis, within the providers themselves.
                this.documentFormattingProviderDisposable = vscode.languages.registerDocumentFormattingEditProvider(util.documentSelector, instrument(new DocumentFormattingEditProvider(this)));
                this.formattingRangeProviderDisposable = vscode.languages.registerDocumentRangeFormattingEditProvider(util.documentSelector, instrument(new DocumentRangeFormattingEditProvider(this)));
                this.onTypeFormattingProviderDisposable = vscode.languages.registerOnTypeFormattingEditProvider(util.documentSelector, instrument(new OnTypeFormattingEditProvider(this)), ";", "}", "\n");

                const settings: CppSettings = new CppSettings();
                if (settings.isEnhancedColorizationEnabled && semanticTokensLegend) {
                    this.semanticTokensProvider = instrument(new SemanticTokensProvider());
                    this.semanticTokensProviderDisposable = vscode.languages.registerDocumentSemanticTokensProvider(util.documentSelector, this.semanticTokensProvider, semanticTokensLegend);
                }

                this.copilotCompletionProvider = CopilotCompletionContextProvider.Create();
                util.setProgress(util.getProgressCopilotSuccess());
                this.disposables.push(this.copilotCompletionProvider);

                // Listen for messages from the language server.
                this.registerNotifications();

                initializeIntervalTimer();
            }

            // update all client configurations
            this.configuration.setupConfigurations();
            initializedClientCount++;
            // count number of clients, once all clients are configured, check for trusted compiler to display notification to user and add a short delay to account for config provider logic to finish
            if ((vscode.workspace.workspaceFolders === undefined) || (initializedClientCount >= vscode.workspace.workspaceFolders.length)) {
                // Timeout waiting for compile_commands.json and config providers.
                // The quick pick options will update if they're added later on.
                clients.forEach(client => {
                    if (client instanceof DefaultClient) {
                        global.setTimeout(() => {
                            client.configStateReceived.timeout = true;
                            void client.handleConfigStatus();
                        }, 15000);
                    }
                });
                // The configurations will not be sent to the language server until the default include paths and frameworks have been set.
                // The event handlers must be set before this happens.
                compilerDefaults = await this.requestCompiler();
                DefaultClient.updateClientConfigurations();
                clients.forEach(client => {
                    if (client instanceof DefaultClient) {
                        client.configStateReceived.compilers = true;
                        void client.handleConfigStatus();
                    }
                });
            }
        } catch (err) {
            if (!failureMessageShown) {
                failureMessageShown = true;
                void vscode.window.showErrorMessage(localize("unable.to.start", "Unable to start the C/C++ language server. IntelliSense features will be disabled. Error: {0}", String(err)));
            }
        }
    }

    private getWorkspaceFolderSettings(workspaceFolderUri: vscode.Uri | undefined, workspaceFolder: vscode.WorkspaceFolder | undefined, settings: CppSettings, otherSettings: OtherSettings): WorkspaceFolderSettingsParams {
        const filesEncoding: string = otherSettings.filesEncoding;
        let filesEncodingChanged: boolean = false;
        if (workspaceFolder) {
            const lastFilesEncoding: PersistentFolderState<string> = new PersistentFolderState<string>("CPP.lastFilesEncoding", filesEncoding, workspaceFolder);
            filesEncodingChanged = lastFilesEncoding.Value !== filesEncoding;
        }
        const result: WorkspaceFolderSettingsParams = {
            uri: workspaceFolderUri?.toString(),
            intelliSenseEngine: settings.intelliSenseEngine,
            autocomplete: settings.autocomplete,
            autocompleteAddParentheses: settings.autocompleteAddParentheses,
            errorSquiggles: settings.errorSquiggles,
            exclusionPolicy: settings.exclusionPolicy,
            preferredPathSeparator: settings.preferredPathSeparator,
            intelliSenseCachePath: util.resolveCachePath(settings.intelliSenseCachePath, this.AdditionalEnvironment),
            intelliSenseCacheSize: settings.intelliSenseCacheSize,
            intelliSenseMemoryLimit: settings.intelliSenseMemoryLimit,
            dimInactiveRegions: settings.dimInactiveRegions,
            codeFolding: settings.codeFolding,
            suggestSnippets: settings.suggestSnippets,
            legacyCompilerArgsBehavior: settings.legacyCompilerArgsBehavior,
            defaultSystemIncludePath: settings.defaultSystemIncludePath,
            cppFilesExclude: settings.filesExclude,
            clangFormatPath: util.resolveVariables(settings.clangFormatPath, this.AdditionalEnvironment),
            clangFormatStyle: settings.clangFormatStyle ? util.resolveVariables(settings.clangFormatStyle, this.AdditionalEnvironment) : undefined,
            clangFormatFallbackStyle: settings.clangFormatFallbackStyle,
            clangFormatSortIncludes: settings.clangFormatSortIncludes,
            codeAnalysisRunAutomatically: settings.codeAnalysisRunAutomatically,
            codeAnalysisExclude: settings.codeAnalysisExclude,
            clangTidyEnabled: settings.clangTidyEnabled,
            clangTidyPath: util.resolveVariables(settings.clangTidyPath, this.AdditionalEnvironment),
            clangTidyConfig: settings.clangTidyConfig,
            clangTidyFallbackConfig: settings.clangTidyFallbackConfig,
            clangTidyHeaderFilter: settings.clangTidyHeaderFilter !== null ? util.resolveVariables(settings.clangTidyHeaderFilter, this.AdditionalEnvironment) : null,
            clangTidyIncludeCleanerMappings: settings.clangTidyIncludeCleanerMappings,
            clangTidyArgs: util.resolveVariablesArray(settings.clangTidyArgs, this.AdditionalEnvironment),
            clangTidyUseBuildPath: settings.clangTidyUseBuildPath,
            clangTidyChecksEnabled: settings.clangTidyChecksEnabled,
            clangTidyChecksDisabled: settings.clangTidyChecksDisabled,
            markdownInComments: settings.markdownInComments,
            hover: settings.hover,
            hoverShowIntegralValuesInHexadecimal: settings.hoverShowIntegralValuesInHexadecimal,
            hoverShowTypeSizeAndAlignment: settings.hoverShowTypeSizeAndAlignment,
            vcFormatIndentBraces: settings.vcFormatIndentBraces,
            vcFormatIndentMultiLineRelativeTo: settings.vcFormatIndentMultiLineRelativeTo,
            vcFormatIndentWithinParentheses: settings.vcFormatIndentWithinParentheses,
            vcFormatIndentPreserveWithinParentheses: settings.vcFormatIndentPreserveWithinParentheses,
            vcFormatIndentCaseLabels: settings.vcFormatIndentCaseLabels,
            vcFormatIndentCaseContents: settings.vcFormatIndentCaseContents,
            vcFormatIndentCaseContentsWhenBlock: settings.vcFormatIndentCaseContentsWhenBlock,
            vcFormatIndentLambdaBracesWhenParameter: settings.vcFormatIndentLambdaBracesWhenParameter,
            vcFormatIndentGotoLabels: settings.vcFormatIndentGotoLabels,
            vcFormatIndentPreprocessor: settings.vcFormatIndentPreprocessor,
            vcFormatIndentAccesSpecifiers: settings.vcFormatIndentAccessSpecifiers,
            vcFormatIndentNamespaceContents: settings.vcFormatIndentNamespaceContents,
            vcFormatIndentPreserveComments: settings.vcFormatIndentPreserveComments,
            vcFormatNewLineScopeBracesOnSeparateLines: settings.vcFormatNewlineScopeBracesOnSeparateLines,
            vcFormatNewLineBeforeOpenBraceNamespace: settings.vcFormatNewlineBeforeOpenBraceNamespace,
            vcFormatNewLineBeforeOpenBraceType: settings.vcFormatNewlineBeforeOpenBraceType,
            vcFormatNewLineBeforeOpenBraceFunction: settings.vcFormatNewlineBeforeOpenBraceFunction,
            vcFormatNewLineBeforeOpenBraceBlock: settings.vcFormatNewlineBeforeOpenBraceBlock,
            vcFormatNewLineBeforeOpenBraceLambda: settings.vcFormatNewlineBeforeOpenBraceLambda,
            vcFormatNewLineBeforeCatch: settings.vcFormatNewlineBeforeCatch,
            vcFormatNewLineBeforeElse: settings.vcFormatNewlineBeforeElse,
            vcFormatNewLineBeforeWhileInDoWhile: settings.vcFormatNewlineBeforeWhileInDoWhile,
            vcFormatNewLineCloseBraceSameLineEmptyType: settings.vcFormatNewlineCloseBraceSameLineEmptyType,
            vcFormatNewLineCloseBraceSameLineEmptyFunction: settings.vcFormatNewlineCloseBraceSameLineEmptyFunction,
            vcFormatSpaceBeforeFunctionOpenParenthesis: settings.vcFormatSpaceBeforeFunctionOpenParenthesis,
            vcFormatSpaceWithinParameterListParentheses: settings.vcFormatSpaceWithinParameterListParentheses,
            vcFormatSpaceBetweenEmptyParameterListParentheses: settings.vcFormatSpaceBetweenEmptyParameterListParentheses,
            vcFormatSpaceAfterKeywordsInControlFlowStatements: settings.vcFormatSpaceAfterKeywordsInControlFlowStatements,
            vcFormatSpaceWithinControlFlowStatementParentheses: settings.vcFormatSpaceWithinControlFlowStatementParentheses,
            vcFormatSpaceBeforeLambdaOpenParenthesis: settings.vcFormatSpaceBeforeLambdaOpenParenthesis,
            vcFormatSpaceWithinCastParentheses: settings.vcFormatSpaceWithinCastParentheses,
            vcFormatSpaceAfterCastCloseParenthesis: settings.vcFormatSpaceAfterCastCloseParenthesis,
            vcFormatSpaceWithinExpressionParentheses: settings.vcFormatSpaceWithinExpressionParentheses,
            vcFormatSpaceBeforeBlockOpenBrace: settings.vcFormatSpaceBeforeBlockOpenBrace,
            vcFormatSpaceBetweenEmptyBraces: settings.vcFormatSpaceBetweenEmptyBraces,
            vcFormatSpaceBeforeInitializerListOpenBrace: settings.vcFormatSpaceBeforeInitializerListOpenBrace,
            vcFormatSpaceWithinInitializerListBraces: settings.vcFormatSpaceWithinInitializerListBraces,
            vcFormatSpacePreserveInInitializerList: settings.vcFormatSpacePreserveInInitializerList,
            vcFormatSpaceBeforeOpenSquareBracket: settings.vcFormatSpaceBeforeOpenSquareBracket,
            vcFormatSpaceWithinSquareBrackets: settings.vcFormatSpaceWithinSquareBrackets,
            vcFormatSpaceBeforeEmptySquareBrackets: settings.vcFormatSpaceBeforeEmptySquareBrackets,
            vcFormatSpaceBetweenEmptySquareBrackets: settings.vcFormatSpaceBetweenEmptySquareBrackets,
            vcFormatSpaceGroupSquareBrackets: settings.vcFormatSpaceGroupSquareBrackets,
            vcFormatSpaceWithinLambdaBrackets: settings.vcFormatSpaceWithinLambdaBrackets,
            vcFormatSpaceBetweenEmptyLambdaBrackets: settings.vcFormatSpaceBetweenEmptyLambdaBrackets,
            vcFormatSpaceBeforeComma: settings.vcFormatSpaceBeforeComma,
            vcFormatSpaceAfterComma: settings.vcFormatSpaceAfterComma,
            vcFormatSpaceRemoveAroundMemberOperators: settings.vcFormatSpaceRemoveAroundMemberOperators,
            vcFormatSpaceBeforeInheritanceColon: settings.vcFormatSpaceBeforeInheritanceColon,
            vcFormatSpaceBeforeConstructorColon: settings.vcFormatSpaceBeforeConstructorColon,
            vcFormatSpaceRemoveBeforeSemicolon: settings.vcFormatSpaceRemoveBeforeSemicolon,
            vcFormatSpaceInsertAfterSemicolon: settings.vcFormatSpaceInsertAfterSemicolon,
            vcFormatSpaceRemoveAroundUnaryOperator: settings.vcFormatSpaceRemoveAroundUnaryOperator,
            vcFormatSpaceAroundBinaryOperator: settings.vcFormatSpaceAroundBinaryOperator,
            vcFormatSpaceAroundAssignmentOperator: settings.vcFormatSpaceAroundAssignmentOperator,
            vcFormatSpacePointerReferenceAlignment: settings.vcFormatSpacePointerReferenceAlignment,
            vcFormatSpaceAroundTernaryOperator: settings.vcFormatSpaceAroundTernaryOperator,
            vcFormatWrapPreserveBlocks: settings.vcFormatWrapPreserveBlocks,
            doxygenGenerateOnType: settings.doxygenGenerateOnType,
            doxygenGenerateOnCodeAction: settings.doxygenGenerateOnCodeAction,
            doxygenGeneratedStyle: settings.doxygenGeneratedCommentStyle,
            doxygenSectionTags: settings.doxygenSectionTags,
            filesExclude: otherSettings.filesExclude,
            filesAutoSaveAfterDelay: otherSettings.filesAutoSaveAfterDelay,
            filesEncoding: filesEncoding,
            filesEncodingChanged: filesEncodingChanged,
            searchExclude: otherSettings.searchExclude,
            editorAutoClosingBrackets: otherSettings.editorAutoClosingBrackets,
            editorInlayHintsEnabled: otherSettings.editorInlayHintsEnabled,
            editorParameterHintsEnabled: otherSettings.editorParameterHintsEnabled,
            showUnused: otherSettings.showUnused,
            refactoringIncludeHeader: settings.refactoringIncludeHeader
        };
        return result;
    }

    private getAllWorkspaceFolderSettings(): WorkspaceFolderSettingsParams[] {
        const workspaceSettings: CppSettings = new CppSettings();
        const workspaceOtherSettings: OtherSettings = new OtherSettings();
        const workspaceFolderSettingsParams: WorkspaceFolderSettingsParams[] = [];
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            for (const workspaceFolder of vscode.workspace.workspaceFolders) {
                workspaceFolderSettingsParams.push(this.getWorkspaceFolderSettings(workspaceFolder.uri, workspaceFolder, new CppSettings(workspaceFolder.uri), new OtherSettings(workspaceFolder.uri)));
            }
        } else {
            workspaceFolderSettingsParams.push(this.getWorkspaceFolderSettings(this.RootUri, undefined, workspaceSettings, workspaceOtherSettings));
        }
        return workspaceFolderSettingsParams;
    }

    private getAllSettings(): SettingsParams {
        const workspaceSettings: CppSettings = new CppSettings();
        const workspaceOtherSettings: OtherSettings = new OtherSettings();
        const workspaceFolderSettingsParams: WorkspaceFolderSettingsParams[] = this.getAllWorkspaceFolderSettings();
        if (this.currentCaseSensitiveFileSupport && workspaceSettings.isCaseSensitiveFileSupportEnabled !== this.currentCaseSensitiveFileSupport.Value) {
            void util.promptForReloadWindowDueToSettingsChange();
        }
        if (this.currentCopilotHoverEnabled && workspaceSettings.copilotHover !== this.currentCopilotHoverEnabled.Value) {
            void util.promptForReloadWindowDueToSettingsChange();
        }
        const workspaceFallbackEncoding: string = workspaceOtherSettings.filesEncoding;
        const lastWorkspaceFallbackEncoding: PersistentState<string> = new PersistentState<string>("CPP.lastWorkspaceFallbackEncoding", workspaceFallbackEncoding);
        const workspaceFallbackEncodingChanged = lastWorkspaceFallbackEncoding.Value !== workspaceFallbackEncoding;
        return {
            filesAssociations: workspaceOtherSettings.filesAssociations,
            workspaceFallbackEncoding: workspaceFallbackEncoding,
            workspaceFallbackEncodingChanged: workspaceFallbackEncodingChanged,
            maxConcurrentThreads: workspaceSettings.maxConcurrentThreads,
            maxCachedProcesses: workspaceSettings.maxCachedProcesses,
            maxMemory: workspaceSettings.maxMemory,
            maxSymbolSearchResults: workspaceSettings.maxSymbolSearchResults,
            loggingLevel: workspaceSettings.loggingLevel,
            workspaceParsingPriority: workspaceSettings.workspaceParsingPriority,
            workspaceSymbols: workspaceSettings.workspaceSymbols,
            simplifyStructuredComments: workspaceSettings.simplifyStructuredComments,
            intelliSenseUpdateDelay: workspaceSettings.intelliSenseUpdateDelay,
            experimentalFeatures: workspaceSettings.experimentalFeatures,
            enhancedColorization: workspaceSettings.isEnhancedColorizationEnabled,
            intellisenseMaxCachedProcesses: workspaceSettings.intelliSenseMaxCachedProcesses,
            intellisenseMaxMemory: workspaceSettings.intelliSenseMaxMemory,
            referencesMaxConcurrentThreads: workspaceSettings.referencesMaxConcurrentThreads,
            referencesMaxCachedProcesses: workspaceSettings.referencesMaxCachedProcesses,
            referencesMaxMemory: workspaceSettings.referencesMaxMemory,
            codeAnalysisMaxConcurrentThreads: workspaceSettings.codeAnalysisMaxConcurrentThreads,
            codeAnalysisMaxMemory: workspaceSettings.codeAnalysisMaxMemory,
            codeAnalysisUpdateDelay: workspaceSettings.codeAnalysisUpdateDelay,
            copilotHover: workspaceSettings.copilotHover,
            windowsErrorReportingMode: workspaceSettings.windowsErrorReportingMode,
            workspaceFolderSettings: workspaceFolderSettingsParams
        };
    }

    private async createLanguageClient(): Promise<{ wasShutdown: boolean }> {
        this.currentCaseSensitiveFileSupport = new PersistentWorkspaceState<boolean>("CPP.currentCaseSensitiveFileSupport", false);
        let resetDatabase: boolean = false;
        const serverModule: string = getLanguageServerFileName();
        const exeExists: boolean = util.checkFileExistsSync(serverModule);
        if (!exeExists) {
            telemetry.logLanguageServerEvent("missingLanguageServerBinary");
            throw String('Missing binary at ' + serverModule);
        }
        const serverName: string = this.getName(this.rootFolder);
        // Opt-in: when CPPTOOLS_SANITIZER_LOG_DIR is set, route sanitizer (TSan/ASan/UBSan) reports
        // from a sanitizer build to files in that directory (see getSanitizerServerEnv). This is
        // undefined -- i.e. the environment is inherited unchanged -- for normal builds.
        const sanitizerServerEnv: NodeJS.ProcessEnv | undefined = getSanitizerServerEnv();
        // Module import resolution (see moduleSearchPath.ts and moduleInterfaceCompiler.ts): pass
        // the module interface file search directory to the IntelliSense engine through
        // EDG_MODULES_PATH. When a module interface compiler is configured, module interface files
        // are (re)generated into that directory first. The engine reads the variable when each
        // translation unit is compiled, but the language server process environment is only set
        // here, at startup, so setting changes require reloading the window. In a multi-root
        // workspace the language server is shared: the settings of the folder that starts it apply,
        // and only that folder's module interface units are generated.
        const settings: CppSettings = new CppSettings(this.RootUri);
        // Like the other path settings of the client (see the configuration
        // above): environment variables (${env:HOME}, ${HOME}) and "~" are
        // resolved with the additional environment, and the workspace
        // folder variable afterwards.
        const moduleCompilerPath: string | undefined = expandWorkspaceFolder(
            util.resolveVariables(settings.intelliSenseModuleCompilerPath, this.AdditionalEnvironment), this.RootPath);
        const moduleSearchPath: string | undefined = util.resolveVariables(settings.intelliSenseModuleSearchPath, this.AdditionalEnvironment);
        let moduleSearchPathEnv: NodeJS.ProcessEnv | undefined;
        if (moduleCompilerPath) {
            const targetDir: string | undefined = getModuleFilesTargetDir(moduleSearchPath, this.RootPath);
            if (targetDir) {
                const compilerArgs: string[] = util.resolveVariablesArray(settings.intelliSenseModuleCompilerArgs, this.AdditionalEnvironment)
                    .map((arg: string): string => expandWorkspaceFolder(arg, this.RootPath));
                this.moduleFileGeneration = {
                    compilerPath: moduleCompilerPath,
                    extraArgs: compilerArgs,
                    targetDir
                };
                // The generation itself is NOT run (or awaited) here: it is
                // scheduled after the client initializes (see init), so the
                // language server starts immediately (a hanging compiler
                // wrapper cannot delay all IntelliSense startup) and the
                // generation uses the loaded configuration's C++ standard
                // (innerConfiguration is only assigned after startup). The
                // server reads the module files lazily when a translation
                // unit is parsed, and the generation completion refreshes
                // the open documents.
                moduleSearchPathEnv = { [moduleSearchPathEnvVar]: targetDir };
            }
        } else {
            moduleSearchPathEnv = getModuleSearchPathServerEnv(moduleSearchPath, this.RootPath);
        }
        let serverEnv: NodeJS.ProcessEnv | undefined;
        if (sanitizerServerEnv || moduleSearchPathEnv) {
            serverEnv = { ...process.env, ...sanitizerServerEnv, ...moduleSearchPathEnv };
        }
        const serverOptions: rpc.ServerOptions = {
            run: { command: serverModule, options: { detached: false, cwd: util.getExtensionFilePath("bin"), env: serverEnv } },
            debug: { command: serverModule, args: [serverName], options: { detached: true, cwd: util.getExtensionFilePath("bin"), env: serverEnv } }
        };

        // The IntelliSense process should automatically detect when AutoPCH is
        // not supportable (on platforms that don't support disabling ASLR/PIE).
        // We've had reports of issues on arm64 macOS that are addressed by
        // disabling the IntelliSense cache, suggesting fallback does not
        // always work as expected. It's actually more efficient to disable
        // the cache on platforms we know do not support it. We do that here.
        let intelliSenseCacheDisabled: boolean = false;
        if (os.platform() === "darwin") {
            // AutoPCH doesn't work for arm64 macOS.
            if (os.arch() === "arm64") {
                intelliSenseCacheDisabled = true;
            } else {
                // AutoPCH doesn't work for older x64 macOS's.
                const releaseParts: string[] = os.release().split(".");
                if (releaseParts.length >= 1) {
                    intelliSenseCacheDisabled = parseInt(releaseParts[0]) < 17;
                }
            }
        } else {
            // AutoPCH doesn't work for arm64 Windows.
            intelliSenseCacheDisabled = os.platform() === "win32" && os.arch() === "arm64";
        }

        const localizedStrings: string[] = [];
        for (let i: number = 0; i < localizedStringCount; i++) {
            localizedStrings.push(lookupString(i));
        }

        const workspaceSettings: CppSettings = new CppSettings();
        if (workspaceSettings.isCaseSensitiveFileSupportEnabled !== this.currentCaseSensitiveFileSupport.Value) {
            resetDatabase = true;
            this.currentCaseSensitiveFileSupport.Value = workspaceSettings.isCaseSensitiveFileSupportEnabled;
        }

        const cacheStoragePath: string = util.getCacheStoragePath();
        const databaseStoragePath: string = (cacheStoragePath.length > 0) && (workspaceHash.length > 0) ?
            path.join(cacheStoragePath, workspaceHash) : "";

        const cppInitializationParams: CppInitializationParams = {
            packageVersion: util.packageJson.version,
            extensionPath: util.extensionPath,
            databaseStoragePath: databaseStoragePath,
            workspaceStoragePath: this.workspaceStoragePath,
            cacheStoragePath: cacheStoragePath,
            vcpkgRoot: util.getVcpkgRoot(),
            intelliSenseCacheDisabled: intelliSenseCacheDisabled,
            caseSensitiveFileSupport: workspaceSettings.isCaseSensitiveFileSupportEnabled,
            resetDatabase: resetDatabase,
            edgeMessagesDirectory: path.join(util.getExtensionFilePath("bin"), "messages", getLocaleId()),
            localizedStrings: localizedStrings,
            settings: this.getAllSettings()
        };
        resetFileTypeMappings();

        this.loggingLevel = util.getNumericLoggingLevel(cppInitializationParams.settings.loggingLevel);
        const lspInitializationOptions: LspInitializationOptions = {
            loggingLevel: this.loggingLevel
        };

        const clientOptions: rpc.LanguageClientOptions = {
            documentSelector: [
                { scheme: 'file', language: 'c' },
                { scheme: 'file', language: 'cpp' },
                { scheme: 'file', language: 'cuda-cpp' }
            ],
            initializationOptions: lspInitializationOptions,
            middleware: createProtocolFilter(),
            errorHandler: {
                error: (_error, _message, _count) => ({ action: ErrorAction.Continue }),
                closed: () => {
                    languageClientHasCrashed = true;
                    languageClientCrashTimes.push(Date.now());
                    languageClientCrashedNeedsRestart = true;
                    let restart: boolean = true;
                    if (languageClientCrashTimes.length < 5) {
                        void clients.recreateClients();
                    } else {
                        const elapsed: number = languageClientCrashTimes[languageClientCrashTimes.length - 1] - languageClientCrashTimes[0];
                        if (elapsed <= 3 * 60 * 1000) {
                            void clients.recreateClients(true);
                            restart = false;
                        } else {
                            languageClientCrashTimes.shift();
                            void clients.recreateClients();
                        }
                    }

                    // Wait 1 second to allow time for the file watcher to signal a crash call stack write has occurred.
                    setTimeout(() => {
                        const sanitizedLspMessage = this.lastInvokedLspMessage.replace('/', '.');
                        telemetry.logLanguageServerEvent("languageClientCrash",
                            {
                                lastInvokedLspMessage: sanitizedLspMessage
                            },
                            {
                                restarting: Number(restart),
                                writingCrashCallStack: Number(isWritingCrashCallStack),
                                initializingWorkspace: Number(this.model.isInitializingWorkspace.Value),
                                indexingWorkspace: Number(this.model.isIndexingWorkspace.Value),
                                parsingWorkspace: Number(this.model.isParsingWorkspace.Value),
                                parsingFiles: Number(this.model.isParsingFiles.Value),
                                updatingIntelliSense: Number(this.model.isUpdatingIntelliSense.Value),
                                runningCodeAnalysis: Number(this.model.isRunningCodeAnalysis.Value)
                            }
                        );
                    }, 1000);

                    const message: string = restart ? localize('server.crashed.restart', 'The language server crashed. Restarting...')
                        : localize('server.crashed2', 'The language server crashed 5 times in the last 3 minutes. It will not be restarted.');

                    // We manually restart the language server so tell the LanguageClient not to do it automatically for us.
                    return { action: CloseAction.DoNotRestart, message };
                }
            },
            markdown: {
                isTrusted: true
                // TODO: support for icons in markdown is not yet in the released version of vscode-languageclient.
                // Based on PR (https://github.com/microsoft/vscode-languageserver-node/pull/1504)
                //supportThemeIcons: true
            }

            // TODO: should I set the output channel? Does this sort output between servers?
        };

        // Reset all UI state to default, in case this is a restart after a crash.
        this.model.isIndexingWorkspace.Value = false;
        this.model.isParsingWorkspace.Value = false;
        this.model.isParsingWorkspacePaused.Value = false;
        this.model.isParsingFiles.Value = false;
        this.model.isUpdatingIntelliSense.Value = false;
        this.model.isRunningCodeAnalysis.Value = false;
        this.model.isCodeAnalysisPaused.Value = false;
        this.model.codeAnalysisProcessed.Value = 0;
        this.model.codeAnalysisTotal.Value = 0;
        this.model.parsingWorkspaceStatus.Value = "";

        // Refresh initializing state in UI.
        this.model.isInitializingWorkspace.Value = true;

        // Create the language client that spawns cpptools and configures RPC over stdin/stdout.
        // This is the ONLY place outside of the LanguageClient wrapper where the VS Code LanguageClient class should be used directly.
        // All other code should use the LanguageClient wrapper class.
        const client = new rpc.LanguageClient(`cpptools`, serverOptions, clientOptions);
        client.onNotification(DebugProtocolNotification, logDebugProtocol);
        client.onNotification(DebugLogNotification, logLocalized);
        client.onTelemetry((e: TelemetryPayload) => void this.logTelemetry(e));
        client.onNotification(ShowMessageWindowNotification, showMessageWindow);
        client.registerProposedFeatures();
        await client.start();

        if (usesCrashHandler()) {
            watchForCrashes(await client.sendRequest(PreInitializationRequest, null));
        } else if (os.platform() === "win32") {
            const settings: CppSettings = new CppSettings();
            if ((settings.windowsErrorReportingMode === "default" && !languageClientHasCrashed) ||
                settings.windowsErrorReportingMode === "enabled") {
                await client.sendRequest(PreInitializationRequest, null);
            }
        }

        // Move initialization to a separate message, so we can see log output from it.
        // A request is used in order to wait for completion and ensure that no subsequent
        // higher priority message may be processed before the Initialization request.
        const initializeResult = await client.sendRequest(InitializationRequest, cppInitializationParams);
        if (initializeResult.fileTypeMappings) {
            updateFileTypeMappings(initializeResult.fileTypeMappings);
        } else {
            resetFileTypeMappings();
        }
        DebugConfigurationProvider.ClearDetectedBuildTasks();

        // If the server requested shutdown, then reload with the failsafe (null) client.
        if (initializeResult.shouldShutdown) {
            await client.stop();
            await clients.recreateClients(true);
        } else {
            // Don't set the inner language client on the wrapper until after initialization is complete.
            // This ensures the order of the initialization messages.
            languageClient.setLanguageClient(client);
        }

        return { wasShutdown: initializeResult.shouldShutdown };
    }

    public async sendDidChangeSettings(): Promise<void> {
        // Send settings json to native side.
        await this.languageClient.sendNotification(DidChangeSettingsNotification, this.getAllSettings());
    }

    public async onDidChangeSettings(_event: vscode.ConfigurationChangeEvent): Promise<Record<string, string>> {
        const defaultClient: Client = clients.getDefaultClient();
        const changedSettings: Record<string, string> = this.settingsTracker.getChangedSettings();

        await this.ready;

        if (Object.keys(changedSettings).length > 0) {
            const inactiveRegionReportingEnabled: boolean = new CppSettings(this.RootUri).inactiveRegionReportingEnabled;
            if (inactiveRegionReportingEnabled !== this.inactiveRegionReportingEnabled) {
                this.inactiveRegionReportingEnabled = inactiveRegionReportingEnabled;
                this.inactiveRegions.clear();
            }
            if (this === defaultClient) {
                if (changedSettings.commentContinuationPatterns2 !== undefined) {
                    updateLanguageConfigurations();
                }
                if (changedSettings.loggingLevel !== undefined) {
                    const oldLoggingLevelLogged: boolean = this.loggingLevel > 1;
                    this.loggingLevel = util.getNumericLoggingLevel(changedSettings.loggingLevel);
                    if (oldLoggingLevelLogged || this.loggingLevel > 1) {
                        getOutputChannelLogger().appendLine(localize({ key: "loggingLevel.changed", comment: ["{0} is the setting name 'loggingLevel', {1} is a string value such as 'Debug'"] }, "{0} has changed to: {1}", "loggingLevel", changedSettings.loggingLevel));
                    }
                }
                const settings: CppSettings = new CppSettings();
                if (changedSettings.enhancedColorization !== undefined) {
                    if (settings.isEnhancedColorizationEnabled && semanticTokensLegend) {
                        this.semanticTokensProvider = new SemanticTokensProvider();
                        this.semanticTokensProviderDisposable = vscode.languages.registerDocumentSemanticTokensProvider(util.documentSelector, this.semanticTokensProvider, semanticTokensLegend);
                    } else if (this.semanticTokensProviderDisposable) {
                        this.semanticTokensProviderDisposable.dispose();
                        this.semanticTokensProviderDisposable = undefined;
                        this.semanticTokensProvider = undefined;
                    }
                }

                // If an inlay hints setting has changed, force an inlay provider update on the visible documents.
                if (["inlayHints.autoDeclarationTypes.enabled",
                    "inlayHints.autoDeclarationTypes.showOnLeft",
                    "inlayHints.parameterNames.enabled",
                    "inlayHints.parameterNames.hideLeadingUnderscores",
                    "inlayHints.parameterNames.suppressWhenArgumentContainsName",
                    "inlayHints.referenceOperator.enabled",
                    "inlayHints.referenceOperator.showSpace"].some(setting => setting in changedSettings)) {
                    vscode.window.visibleTextEditors.forEach((visibleEditor: vscode.TextEditor) => {
                        // The exact range doesn't matter.
                        const visibleRange: vscode.Range | undefined = visibleEditor.visibleRanges.at(0);
                        if (visibleRange !== undefined) {
                            void vscode.commands.executeCommand<vscode.InlayHint[]>('vscode.executeInlayHintProvider',
                                visibleEditor.document.uri, visibleRange);
                        }
                    });
                }

                if (changedSettings['codeAnalysis.runAutomatically'] !== undefined || changedSettings['codeAnalysis.clangTidy.enabled'] !== undefined) {
                    ui.refreshCodeAnalysisText(this.model.isRunningCodeAnalysis.Value);
                }

                const showButtonSender: string = "settingsChanged";
                if (changedSettings["default.configurationProvider"] !== undefined) {
                    void ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.ConfigProvider, showButtonSender);
                } else if (changedSettings["default.compileCommands"] !== undefined) {
                    void ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.CompileCommands, showButtonSender);
                } if (changedSettings["default.compilerPath"] !== undefined) {
                    void ui.ShowConfigureIntelliSenseButton(false, this, ConfigurationType.CompilerPath, showButtonSender);
                }
            }
            if ((changedSettings.autoFoldInactiveRegions !== undefined || changedSettings.codeFolding !== undefined)
                && vscode.window.activeTextEditor
                && clients.getClientFor(vscode.window.activeTextEditor.document.uri) === this) {
                if (changedSettings.codeFolding !== undefined) {
                    await this.languageClient.refreshFoldingRanges(vscode.window.activeTextEditor.document);
                }
                await this.tryApplyInactiveRegionFolding(vscode.window.activeTextEditor);
            }
            if (["dimInactiveRegions",
                "inactiveRegionOpacity",
                "inactiveRegionForegroundColor",
                "inactiveRegionBackgroundColor"].some(setting => setting in changedSettings)) {
                this.refreshInactiveRegionDecorations();
            }
            if (changedSettings.legacyCompilerArgsBehavior !== undefined) {
                this.configuration.handleConfigurationChange();
            }
            if (changedSettings["default.compilerPath"] !== undefined || changedSettings["default.compileCommands"] !== undefined || changedSettings["default.configurationProvider"] !== undefined) {
                void ui.ShowConfigureIntelliSenseButton(false, this).catch(logAndReturn.undefined);
            }
            if (changedSettings.persistVsDeveloperEnvironment !== undefined) {
                if (util.extensionContext) {
                    const settings: CppSettings = new CppSettings();
                    util.extensionContext.environmentVariableCollection.persistent = settings.persistVSDeveloperEnvironment;
                }
            }
            this.configuration.onDidChangeSettings();
            telemetry.logLanguageServerEvent("CppSettingsChange", changedSettings, undefined);
        }

        return changedSettings;
    }

    private prepareVisibleEditorInfo(editors: readonly vscode.TextEditor[]): { [uri: string]: VisibleEditorInfo } {
        this.editorConfigWatcher ??= new EditorConfigWatcher(() => this.refreshEditorConfigSettings());
        if (this.editorConfigWatcher.update(editors.filter(editor => editor.document.uri.scheme === 'file')
            .map(editor => editor.document.uri.fsPath))) {
            cachedEditorConfigLookups.clear();
        }
        const visibileEditorInfo: { [uri: string]: VisibleEditorInfo } = {};
        editors.forEach(editor => {
            // Use a map, to account for multiple editors for the same file.
            // First, we just concat all ranges for the same file.
            const uri: string = editor.document.uri.toString();
            if (!visibileEditorInfo[uri]) {
                const editorConfigSettings: any = getEditorConfigSettings(editor.document.uri.fsPath);
                visibileEditorInfo[uri] = {
                    visibleRanges: [],
                    originalEncoding: editor.document.encoding,
                    includeCleanupPreferences: getIncludeCleanupPreferences(editorConfigSettings)
                };
            }
            visibileEditorInfo[uri].visibleRanges = visibileEditorInfo[uri].visibleRanges.concat(editor.visibleRanges.map(makeLspRange));
        });

        // We may need to merge visible ranges, if there are multiple editors for the same file,
        // and some of the ranges overlap.
        Object.keys(visibileEditorInfo).forEach(uri => {
            visibileEditorInfo[uri].visibleRanges = util.mergeOverlappingRanges(visibileEditorInfo[uri].visibleRanges);
        });

        return visibileEditorInfo;
    }

    // Handles changes to visible files/ranges, changes to current selection/position,
    // and changes to the active text editor. Should only be called on the primary client.
    public async onDidChangeVisibleTextEditors(editors: readonly vscode.TextEditor[]): Promise<void> {
        const defaultClient: Client = clients.getDefaultClient();
        if (this !== defaultClient) {
            return defaultClient.onDidChangeVisibleTextEditors(editors);
        }
        const params: DidChangeVisibleTextEditorsParams = {
            visibleEditorInfo: this.prepareVisibleEditorInfo(editors)
        };
        if (vscode.window.activeTextEditor) {
            if (util.isCpp(vscode.window.activeTextEditor.document)) {
                params.activeUri = vscode.window.activeTextEditor.document.uri.toString();
                params.activeSelection = makeLspRange(vscode.window.activeTextEditor.selection);
            }
        }

        await this.languageClient.sendNotification(DidChangeVisibleTextEditorsNotification, params);
    }

    public async onDidChangeTextEditorVisibleRanges(uri: vscode.Uri): Promise<void> {
        // VS Code will notify us of a particular editor, but same file may be open in
        // multiple editors, so we coalesc those visible ranges.
        const editors: vscode.TextEditor[] = vscode.window.visibleTextEditors.filter(editor => editor.document.uri === uri);

        let visibleRanges: Range[] = [];
        if (editors.length === 1) {
            visibleRanges = editors[0].visibleRanges.map(makeLspRange);
        } else {
            editors.forEach(editor => {
                // Use a map, to account for multiple editors for the same file.
                // First, we just concat all ranges for the same file.
                visibleRanges = visibleRanges.concat(editor.visibleRanges.map(makeLspRange));
            });
        }

        const params: DidChangeTextEditorVisibleRangesParams = {
            uri: uri.toString(),
            visibleRanges
        };

        await this.languageClient.sendNotification(DidChangeTextEditorVisibleRangesNotification, params);
    }

    public onDidChangeTextDocument(textDocumentChangeEvent: vscode.TextDocumentChangeEvent): void {
        if (util.isCpp(textDocumentChangeEvent.document)) {
            // If any file has changed, we need to abort the current rename operation
            if (workspaceReferences !== undefined // Occurs when a document changes before cpptools starts.
                && workspaceReferences.renamePending) {
                workspaceReferences.cancelCurrentReferenceRequest(refs.CancellationSender.User);
            }

            const oldVersion: number | undefined = openFileVersions.get(textDocumentChangeEvent.document.uri.toString());
            const newVersion: number = textDocumentChangeEvent.document.version;
            if (oldVersion === undefined || newVersion > oldVersion) {
                const uri: string = textDocumentChangeEvent.document.uri.toString();
                openFileVersions.set(uri, newVersion);
                this.inactiveRegions.delete(uri);
            }
        }
    }

    public onDidOpenTextDocument(document: vscode.TextDocument): void {
        if (document.uri.scheme === "file") {
            const uri: string = document.uri.toString();
            openFileVersions.set(uri, document.version);
            this.inactiveRegions.delete(uri);
        }
    }

    public onDidCloseTextDocument(document: vscode.TextDocument): void {
        const uri: string = document.uri.toString();
        if (this.semanticTokensProvider) {
            this.semanticTokensProvider.removeFile(uri);
        }
        if (this.inlayHintsProvider) {
            this.inlayHintsProvider.removeFile(uri);
        }
        this.inactiveRegions.delete(uri);
        this.inactiveRegionsDecorations.get(uri)?.decoration.dispose();
        this.inactiveRegionsDecorations.delete(uri);
        if (diagnosticsCollectionIntelliSense) {
            diagnosticsCollectionIntelliSense.delete(document.uri);
        }
        this.copilotCompletionProvider?.removeFile(uri);
        openFileVersions.delete(uri);
    }

    public isProviderRegistered(extensionId: string | undefined): boolean {
        if (extensionId === undefined || this.registeredProviders === undefined) {
            return false;
        }
        for (const provider of this.registeredProviders.Value) {
            if (provider === extensionId) {
                return true;
            }
        }
        return false;
    }

    private async onCustomConfigurationProviderRegistered(provider: CustomConfigurationProvider1): Promise<void> {
        // version 2 providers control the browse.path. Avoid thrashing the tag parser database by pausing parsing until
        // the provider has sent the correct browse.path value.
        if (provider.version >= Version.v2) {
            return this.pauseParsing();
        }
    }

    public async onRegisterCustomConfigurationProvider(provider: CustomConfigurationProvider1): Promise<void> {
        await this.ready;

        if (this.registeredProviders === undefined // Shouldn't happen.
            // Prevent duplicate processing.
            || this.registeredProviders.Value.includes(provider.extensionId)) {
            return;
        }
        this.registeredProviders.Value.push(provider.extensionId);
        const rootFolder: vscode.WorkspaceFolder | undefined = this.RootFolder;
        if (!rootFolder) {
            return; // There is no c_cpp_properties.json to edit because there is no folder open.
        }
        this.configuration.handleConfigurationChange();
        if (this.configStateReceived.configProviders === undefined) {
            this.configStateReceived.configProviders = [];
        }
        this.configStateReceived.configProviders.push(provider);
        const selectedProvider: string | undefined = this.configuration.CurrentConfigurationProvider;
        if (!selectedProvider || this.showConfigureIntelliSenseButton) {
            void this.handleConfigStatus("configProviders");
            if (!selectedProvider) {
                return;
            }
        }
        if (isSameProviderExtensionId(selectedProvider, provider.extensionId)) {
            void this.onCustomConfigurationProviderRegistered(provider).catch(logAndReturn.undefined);
            telemetry.logLanguageServerEvent("customConfigurationProvider", { "providerId": provider.extensionId });
        } else if (selectedProvider === provider.name) {
            void this.onCustomConfigurationProviderRegistered(provider).catch(logAndReturn.undefined);
            await this.configuration.updateCustomConfigurationProvider(provider.extensionId); // v0 -> v1 upgrade. Update the configurationProvider in c_cpp_properties.json
        }
    }

    public async updateCustomConfigurations(requestingProvider?: CustomConfigurationProvider1): Promise<void> {
        await this.ready;

        if (!this.configurationProvider) {
            return this.clearCustomConfigurations();
        }
        const currentProvider: CustomConfigurationProvider1 | undefined = getCustomConfigProviders().get(this.configurationProvider);
        if (!currentProvider) {
            return this.clearCustomConfigurations();
        }
        if (requestingProvider && requestingProvider.extensionId !== currentProvider.extensionId) {
            // If we are being called by a configuration provider other than the current one, ignore it.
            return;
        }
        if (!currentProvider.isReady) {
            return;
        }

        await this.clearCustomConfigurations();
    }

    public async updateCustomBrowseConfiguration(requestingProvider?: CustomConfigurationProvider1): Promise<void> {
        await this.ready;

        if (!this.configurationProvider) {
            return;
        }

        const currentProvider: CustomConfigurationProvider1 | undefined = getCustomConfigProviders().get(this.configurationProvider);
        if (!currentProvider || !currentProvider.isReady || (requestingProvider && requestingProvider.extensionId !== currentProvider.extensionId)) {
            return;
        }

        const tokenSource: vscode.CancellationTokenSource = new vscode.CancellationTokenSource();
        let config: WorkspaceBrowseConfiguration | null = null;
        let hasCompleted: boolean = false;
        try {
            if (this.RootUri && await currentProvider.canProvideBrowseConfigurationsPerFolder(tokenSource.token)) {
                config = await currentProvider.provideFolderBrowseConfiguration(this.RootUri, tokenSource.token);
            } else if (await currentProvider.canProvideBrowseConfiguration(tokenSource.token)) {
                config = await currentProvider.provideBrowseConfiguration(tokenSource.token);
            } else if (currentProvider.version >= Version.v2) {
                console.warn("failed to provide browse configuration");
            }
        } catch {
            if (!hasCompleted) {
                hasCompleted = true;
                if (currentProvider.version >= Version.v2) {
                    await this.resumeParsing();
                }
            }
        }

        // Initiate request for custom configuration.
        // Resume parsing on either resolve or reject, only if parsing was not resumed due to timeout

        if (config) {
            if (currentProvider.version < Version.v3) {
                // This is to get around the (fixed) CMake Tools bug: https://github.com/microsoft/vscode-cmake-tools/issues/1073
                for (const c of config.browsePath) {
                    if (vscode.workspace.getWorkspaceFolder(vscode.Uri.file(c)) === this.RootFolder) {
                        this.sendCustomBrowseConfiguration(config, currentProvider.extensionId, currentProvider.version);
                        break;
                    }
                }
            } else {
                this.sendCustomBrowseConfiguration(config, currentProvider.extensionId, currentProvider.version);
            }
            if (!hasCompleted) {
                hasCompleted = true;
                if (currentProvider.version >= Version.v2) {
                    await this.resumeParsing();
                }
            }
        }

        // Set up a timeout to use previously received configuration and resume parsing if the provider times out
        global.setTimeout(() => {
            if (!hasCompleted) {
                hasCompleted = true;
                this.sendCustomBrowseConfiguration(null, undefined, Version.v0, true);
                if (currentProvider.version >= Version.v2) {
                    console.warn(`Configuration Provider timed out in ${configProviderTimeout}ms.`);
                    void this.resumeParsing().catch(logAndReturn.undefined);
                }
            }
        }, configProviderTimeout);

    }

    public toggleReferenceResultsView(): void {
        workspaceReferences.toggleGroupView();
    }

    public async logDiagnostics(): Promise<void> {
        const response: GetDiagnosticsResult = await this.languageClient.sendRequest(GetDiagnosticsRequest, null);
        const diagnosticsChannel: vscode.OutputChannel = getDiagnosticsChannel();
        diagnosticsChannel.clear();

        const header: string = `-------- Diagnostics - ${new Date().toLocaleString()}\n`;
        const version: string = `Version: ${util.packageJson.version}\n`;
        let configJson: string = "";
        if (this.configuration.CurrentConfiguration) {
            configJson = `Current Configuration:\n${JSON.stringify(this.configuration.CurrentConfiguration, null, 4)}\n`;
        }
        const userModifiedSettings = Object.entries(this.settingsTracker.getUserModifiedSettings());
        if (userModifiedSettings.length > 0) {
            const settings: Record<string, any> = {};
            for (const [key] of userModifiedSettings) {
                // Some settings were renamed during a telemetry change, so we need to undo that here.
                const realKey = key.endsWith('2') ? key.slice(0, key.length - 1) : key;
                const fullKey = `C_Cpp.${realKey}`;
                settings[fullKey] = vscode.workspace.getConfiguration("C_Cpp").get(realKey) ?? '<error-retrieving-value>';
            }
            configJson += `Modified Settings:\n${JSON.stringify(settings, null, 4)}\n`;
        }

        {
            const editorSettings = new OtherSettings(this.RootUri);
            const settings: Record<string, any> = {};
            settings.editorTabSize = editorSettings.editorTabSize;
            settings.editorInsertSpaces = editorSettings.editorInsertSpaces;
            settings.editorAutoClosingBrackets = editorSettings.editorAutoClosingBrackets;
            settings.filesEncoding = editorSettings.filesEncoding;
            settings.filesAssociations = editorSettings.filesAssociations;
            settings.filesExclude = editorSettings.filesExclude;
            settings.filesAutoSaveAfterDelay = editorSettings.filesAutoSaveAfterDelay;
            settings.editorInlayHintsEnabled = editorSettings.editorInlayHintsEnabled;
            settings.editorParameterHintsEnabled = editorSettings.editorParameterHintsEnabled;
            settings.searchExclude = editorSettings.searchExclude;
            settings.workbenchSettingsEditor = editorSettings.workbenchSettingsEditor;
            configJson += `Additional Tracked Settings:\n${JSON.stringify(settings, null, 4)}\n`;
        }

        // Get diagnostics for configuration provider info.
        let configurationLoggingStr: string = "";
        const tuSearchStart: number = response.diagnostics.indexOf("Translation Unit Mappings:");
        if (tuSearchStart >= 0) {
            const tuSearchEnd: number = response.diagnostics.indexOf("Translation Unit Configurations:");
            if (tuSearchEnd >= 0 && tuSearchEnd > tuSearchStart) {
                let tuSearchString: string = response.diagnostics.substring(tuSearchStart, tuSearchEnd);
                let tuSearchIndex: number = tuSearchString.indexOf("[");
                while (tuSearchIndex >= 0) {
                    const tuMatch: RegExpMatchArray | null = tuSearchString.match(/\[\s(.*)\s\]/);
                    if (tuMatch && tuMatch.length > 1) {
                        const tuPath: string = vscode.Uri.file(tuMatch[1]).toString();
                        if (this.configurationLogging.has(tuPath)) {
                            if (configurationLoggingStr.length === 0) {
                                configurationLoggingStr += "Custom configurations:\n";
                            }
                            configurationLoggingStr += `[ ${tuMatch[1]} ]\n${this.configurationLogging.get(tuPath)}\n`;
                        }
                    }
                    tuSearchString = tuSearchString.substring(tuSearchIndex + 1);
                    tuSearchIndex = tuSearchString.indexOf("[");
                }
            }
        }
        diagnosticsChannel.appendLine(`${header}${version}${configJson}${this.browseConfigurationLogging}${configurationLoggingStr}${response.diagnostics}`);
        diagnosticsChannel.show(false);
    }

    public rescanFolder(): Promise<void> {
        return this.languageClient.sendNotification(RescanFolderNotification);
    }

    public async provideCustomConfigurations(docUris: vscode.Uri[], batchId: number): Promise<void> {
        let isProviderRegistered: boolean = false;
        try {
            const providerId: string | undefined = this.configurationProvider;
            if (!providerId) {
                return;
            }
            const provider: CustomConfigurationProvider1 | undefined = getCustomConfigProviders().get(providerId);
            if (!provider || !provider.isReady) {
                return;
            }
            isProviderRegistered = true;
            const resultCode = await this.provideCustomConfigurationAsync(docUris, provider);
            telemetry.logLanguageServerEvent('provideCustomConfigurations', { providerId, resultCode });
        } finally {
            void this.languageClient.sendNotification(FinishedRequestCustomConfig, { batchId, isProviderRegistered });
        }
    }

    private async provideCustomConfigurationAsync(docUris: vscode.Uri[], provider: CustomConfigurationProvider1): Promise<string> {
        const tokenSource: vscode.CancellationTokenSource = new vscode.CancellationTokenSource();

        // Wrap the provider lookup in a single task, so we can apply a timeout to the entire duration.
        const provideConfigurationAsync: () => Thenable<SourceFileConfigurationItem[] | undefined> = async () => {
            const supportedUris: vscode.Uri[] = [];
            for (const uri of docUris) {
                try {
                    if (!await provider.canProvideConfiguration(uri, tokenSource.token)) {
                        continue;
                    }
                } catch {
                    console.warn("Caught exception from canProvideConfiguration");
                }
                supportedUris.push(uri);
            }
            if (supportedUris.length === 0) {
                return undefined;
            }

            let configs: util.Mutable<SourceFileConfigurationItem>[] = [];
            try {
                configs = await provider.provideConfigurations(supportedUris, tokenSource.token);
            } catch {
                console.warn("Caught exception from provideConfigurations");
            }

            if (configs && configs.length > 0 && configs[0]) {
                const fileConfiguration: configs.Configuration | undefined = this.configuration.CurrentConfiguration;
                if (fileConfiguration?.mergeConfigurations) {
                    // deepCopy is a JSON round trip, which a vscode.Uri does not survive. The copy is
                    // a plain object that is neither a string nor a Uri, so sendCustomConfigurations
                    // discards the item. The uri field also accepts a string, so normalize it into a
                    // new item before copying, without assigning into what the provider returned or
                    // calling a method on its array.
                    if (configs instanceof Array) {
                        const normalized: util.Mutable<SourceFileConfigurationItem>[] = [];
                        const count: number = configs.length;
                        for (let i: number = 0; i < count; ++i) {
                            const config: util.Mutable<SourceFileConfigurationItem> = configs[i];
                            const uri = config?.uri;
                            normalized.push(util.isUri(uri) ? { uri: uri.toString(), configuration: config.configuration } : config);
                        }
                        configs = normalized;
                    }
                    configs = deepCopy(configs);
                }
                // Only the include paths from the provider are checked for recursive includes, so
                // this has to happen before the include paths from c_cpp_properties.json are
                // appended below, where a trailing '**' is a supported way to recurse.
                if (configs instanceof Array) {
                    configs.forEach(config => {
                        if (util.isArrayOfString(config?.configuration?.includePath) &&
                            config.configuration.includePath.some(path => path.endsWith('**'))) {
                            console.warn("custom include paths should not use recursive includes ('**')");
                        }
                    });
                }
                if (fileConfiguration?.mergeConfigurations) {
                    configs.forEach(config => {
                        if (fileConfiguration.includePath) {
                            fileConfiguration.includePath.forEach(p => {
                                if (!config.configuration.includePath.includes(p)) {
                                    config.configuration.includePath.push(p);
                                }
                            });
                        }

                        if (fileConfiguration.defines) {
                            fileConfiguration.defines.forEach(d => {
                                if (!config.configuration.defines.includes(d)) {
                                    config.configuration.defines.push(d);
                                }
                            });
                        }

                        if (!config.configuration.forcedInclude) {
                            config.configuration.forcedInclude = [];
                        }

                        if (fileConfiguration.forcedInclude) {
                            fileConfiguration.forcedInclude.forEach(i => {
                                if (config.configuration.forcedInclude) {
                                    if (!config.configuration.forcedInclude.includes(i)) {
                                        config.configuration.forcedInclude.push(i);
                                    }
                                }
                            });
                        }
                    });
                }
                return configs as SourceFileConfigurationItem[];
            }
            return undefined;
        };
        let result: string = "success";
        try {
            let configs: SourceFileConfigurationItem[] | undefined;
            // Multi-file requests are async, and do not require a timeout.
            if (docUris.length > 1) {
                configs = await provideConfigurationAsync();
            } else {
                configs = await this.callTaskWithTimeout(provideConfigurationAsync, configProviderTimeout, tokenSource);
            }
            if (configs && configs.length > 0) {
                this.sendCustomConfigurations(configs, provider.version);
            } else {
                result = "noConfigurations";
            }
        } catch (err) {
            result = "timeout";
            const settings: CppSettings = new CppSettings(this.RootUri);
            if (settings.isConfigurationWarningsEnabled && !vscode.debug.activeDebugSession) {
                const dismiss: string = localize("dismiss.button", "Dismiss");
                const disable: string = localize("disable.warnings.button", "Disable Warnings");
                const configName: string | undefined = this.configuration.CurrentConfiguration?.name;
                if (!configName) {
                    return "noConfigName";
                }
                let message: string = localize("unable.to.provide.configuration",
                    "{0} is unable to provide IntelliSense configuration information. Settings from the '{1}' configuration will be used instead.",
                    provider.name, configName);
                if (err) {
                    message += ` (${err})`;
                }

                // Do not await here, as that would prevent the function from returning until the user dismisses the message.
                void vscode.window.showInformationMessage(message, dismiss, disable).then(result => {
                    if (result === disable) {
                        settings.toggleSetting("configurationWarnings", "enabled", "disabled");
                    }
                });
            }
        }
        return result;
    }

    private handleRequestCustomConfigs(params: RequestCustomConfigsParams): void {
        const workspaceFolderUri: vscode.Uri = vscode.Uri.parse(params.workspaceFolderUri);
        const client: Client = clients.getClientFor(workspaceFolderUri);
        if (client instanceof DefaultClient) {
            const defaultClient: DefaultClient = client as DefaultClient;
            const uris: vscode.Uri[] = params.files.map(file => vscode.Uri.file(file));
            void defaultClient.provideCustomConfigurations(uris, params.batchId).catch(logAndReturn.undefined);
        }
    }

    public async getCurrentConfigName(): Promise<string | undefined> {
        await this.ready;
        return this.configuration.CurrentConfiguration?.name;
    }

    public async getCurrentConfigCustomVariable(variableName: string): Promise<string> {
        await this.ready;
        return this.configuration.CurrentConfiguration?.customConfigurationVariables?.[variableName] ?? '';
    }

    public async setCurrentConfigName(configurationName: string): Promise<void> {
        await this.ready;

        const configurations: configs.Configuration[] = this.configuration.Configurations ?? [];
        const configurationIndex: number = configurations.findIndex((config) => config.name === configurationName);

        if (configurationIndex === -1) {
            throw new Error(localize("config.not.found", "The requested configuration name is not found: {0}", configurationName));
        }
        this.configuration.select(configurationIndex);
    }

    public async getCurrentCompilerPathAndArgs(): Promise<util.CompilerPathAndArgs | undefined> {
        const settings: CppSettings = new CppSettings(this.RootUri);
        await this.ready;
        return util.extractCompilerPathAndArgs(!!settings.legacyCompilerArgsBehavior,
            this.configuration.CurrentConfiguration?.compilerPath,
            this.configuration.CurrentConfiguration?.compilerArgs);
    }

    public async getVcpkgInstalled(): Promise<boolean> {
        await this.ready;
        return this.configuration.VcpkgInstalled;
    }

    public getVcpkgEnabled(): Promise<boolean> {
        const cppSettings: CppSettings = new CppSettings(this.RootUri);
        return Promise.resolve(cppSettings.vcpkgEnabled);
    }

    public async getKnownCompilers(): Promise<configs.KnownCompiler[] | undefined> {
        await this.ready;
        return this.configuration.KnownCompiler;
    }

    /**
     * Take ownership of a document that was previously serviced by another client.
     * This process involves sending a textDocument/didOpen message to the server so
     * that it knows about the file, as well as adding it to this client's set of
     * tracked documents.
     */
    public takeOwnership(document: vscode.TextDocument): void {
        this.trackedDocuments.set(document.uri.toString(), document);
    }

    // Only used in crash recovery. Otherwise, VS Code sends didOpen directly to native process (through the protocolFilter).
    public async sendDidOpen(document: vscode.TextDocument): Promise<void> {
        const params: DidOpenTextDocumentParams = {
            textDocument: {
                uri: document.uri.toString(),
                languageId: document.languageId,
                version: document.version,
                text: document.getText()
            }
        };
        await this.languageClient.sendNotification(DidOpenNotification, params);
    }

    public async sendOpenFileOriginalEncoding(document: vscode.TextDocument): Promise<void> {
        const params: SetOpenFileOriginalEncodingParams = {
            uri: document.uri.toString(),
            originalEncoding: document.encoding
        };
        await this.languageClient.sendNotification(SetOpenFileOriginalEncodingNotification, params);
    }

    /**
     * Copilot completion-related requests (e.g. getIncludes and getProjectContext) will have their cancellation tokens cancelled
     * if the current request times out (showing the user completion results without context info),
     * but the results can still be used for future requests (due to caching) so it's better to return results instead of cancelling.
     * This is different behavior from the getChatContext, which does handle cancel requests, since the request blocks
     * the UI results and always re-requests (no caching).
    */

    public getIncludes(uri: vscode.Uri, maxDepth: number): Promise<GetIncludesResult> {
        const params: GetIncludesParams = { fileUri: uri.toString(), maxDepth };
        return this.languageClient.sendRequest(IncludesRequest, params);
    }

    public async getChatContext(uri: vscode.Uri, token: vscode.CancellationToken): Promise<ChatContextResult> {
        const params: TextDocumentIdentifier = { uri: uri.toString() };
        await withCancellation(this.ready, token);
        return DefaultClient.withLspCancellationHandling(
            () => this.languageClient.sendRequest(CppContextRequest, params, token), token);
    }

    public async getCompletionContext(file: vscode.Uri, caretOffset: number, featureFlag: CopilotCompletionContextFeatures,
        maxSnippetCount: number, maxSnippetLength: number, doAggregateSnippets: boolean,
        token: vscode.CancellationToken): Promise<CopilotCompletionContextResult> {
        await withCancellation(this.ready, token);
        return DefaultClient.withLspCancellationHandling(
            () => this.languageClient.sendRequest(CopilotCompletionContextRequest,
                { uri: file.toString(), caretOffset, featureFlag, maxSnippetCount, maxSnippetLength, doAggregateSnippets }, token), token);
    }

    /**
     * A Promise that can be awaited to know when the language client (cpptools) is up and running.
     * It also implies that `this.innerConfiguration` is set.
     */
    get ready(): Promise<void> {
        return this.languageClient.ready;
    }

    private static async withLspCancellationHandling<T>(task: () => Promise<T>, token: vscode.CancellationToken): Promise<T> {
        let result: T;

        try {
            result = await task();
        } catch (e: any) {
            if (e instanceof ResponseError && (e.code === RequestCancelled || e.code === ServerCancelled)) {
                throw new vscode.CancellationError();
            } else {
                throw e;
            }
        }
        if (token.isCancellationRequested) {
            throw new vscode.CancellationError();
        }

        return result;
    }

    private callTaskWithTimeout<T>(task: () => Thenable<T>, ms: number, cancelToken?: vscode.CancellationTokenSource): Promise<T> {
        let timer: NodeJS.Timeout;

        // Create a promise that rejects in <ms> milliseconds
        const timeout: () => Promise<T> = () => new Promise<T>((resolve, reject) => {
            timer = global.setTimeout(() => {
                clearTimeout(timer);
                if (cancelToken) {
                    cancelToken.cancel();
                }
                reject(localize("timed.out", "Timed out in {0}ms.", ms));
            }, ms);
        });

        // Returns a race between our timeout and the passed in promise
        return Promise.race([task(), timeout()]).then(
            (result: any) => {
                clearTimeout(timer);
                return result;
            },
            (error: any) => {
                clearTimeout(timer);
                throw error;
            });
    }

    /**
     * listen for notifications from the language server.
     */
    private registerNotifications(): void {
        console.assert(this.languageClient.isInitialized, "This method must not be called until the language client is initialized.");

        this.languageClient.onNotification(ReloadWindowNotification, () => void util.promptForReloadWindowDueToSettingsChange());
        this.languageClient.onNotification(UpdateTrustedCompilersNotification, (e) => void this.addTrustedCompiler(e.compilerPath));
        this.languageClient.onNotification(ReportStatusNotification, (e) => void this.updateStatus(e));
        this.languageClient.onNotification(ReportTagParseStatusNotification, (e) => this.updateTagParseStatus(e));
        this.languageClient.onNotification(CompileCommandsPathsNotification, (e) => void this.promptCompileCommands(e));
        this.languageClient.onNotification(FileTypeMappingsNotification, (mappings) => {
            updateFileTypeMappings(mappings);
            DebugConfigurationProvider.ClearDetectedBuildTasks();
            clients.ActiveClient.updateActiveDocumentTextOptions();
        });
        this.languageClient.onNotification(ReferencesNotification, (e) => this.processReferencesPreview(e));
        this.languageClient.onNotification(ReportReferencesProgressNotification, (e) => this.handleReferencesProgress(e));
        this.languageClient.onNotification(RequestCustomConfigs, (e) => this.handleRequestCustomConfigs(e));
        this.languageClient.onNotification(IntelliSenseResultNotification, (e) => this.handleIntelliSenseResult(e));
        this.languageClient.onNotification(PublishRefactorDiagnosticsNotification, publishRefactorDiagnostics);
        RegisterCodeAnalysisNotifications(this.languageClient);
        this.languageClient.onNotification(ShowWarningNotification, showWarning);
        this.languageClient.onNotification(ReportTextDocumentLanguage, (e) => this.setTextDocumentLanguage(e));
        this.languageClient.onNotification(IntelliSenseSetupNotification, (e) => this.logIntelliSenseSetupTime(e));
        this.languageClient.onNotification(SetTemporaryTextDocumentLanguageNotification, (e) => void this.setTemporaryTextDocumentLanguage(e));
        this.languageClient.onNotification(ReportCodeAnalysisProcessedNotification, (e) => this.updateCodeAnalysisProcessed(e));
        this.languageClient.onNotification(ReportCodeAnalysisTotalNotification, (e) => this.updateCodeAnalysisTotal(e));
        this.languageClient.onNotification(DoxygenCommentGeneratedNotification, (e) => void this.insertDoxygenComment(e));
        this.languageClient.onNotification(CanceledReferencesNotification, this.serverCanceledReferences);
        this.languageClient.onNotification(FilesEncodingChangedNotification, (e) => this.filesEncodingChanged(e));
    }

    private handleIntelliSenseResult(intelliSenseResult: IntelliSenseResult): void {
        const fileVersion: number | undefined = openFileVersions.get(intelliSenseResult.uri);
        if (fileVersion !== undefined && fileVersion !== intelliSenseResult.fileVersion) {
            return;
        }

        if (this.semanticTokensProvider) {
            this.semanticTokensProvider.deliverTokens(intelliSenseResult.uri, intelliSenseResult.semanticTokens, intelliSenseResult.clearExistingSemanticTokens);
        }
        if (this.inlayHintsProvider) {
            this.inlayHintsProvider.deliverInlayHints(intelliSenseResult.uri, intelliSenseResult.inlayHints, intelliSenseResult.clearExistingInlayHint);
        }

        this.updateInactiveRegions(intelliSenseResult.uri, intelliSenseResult.inactiveRegions,
            intelliSenseResult.clearExistingInactiveRegions, intelliSenseResult.isCompletePass);
        if (intelliSenseResult.clearExistingDiagnostics || intelliSenseResult.diagnostics.length > 0) {
            this.updateSquiggles(intelliSenseResult.uri, intelliSenseResult.diagnostics, intelliSenseResult.clearExistingDiagnostics);
        }
    }

    private updateSquiggles(uriString: string, diagnostics: IntelliSenseDiagnostic[], startNewSet: boolean): void {

        if (!diagnosticsCollectionIntelliSense) {
            diagnosticsCollectionIntelliSense = vscode.languages.createDiagnosticCollection(configPrefix + "IntelliSense");
        }

        // Convert from our Diagnostic objects to vscode Diagnostic objects

        const diagnosticsIntelliSense: vscode.Diagnostic[] = [];
        diagnostics.forEach((d) => {
            const message: string = getLocalizedString(d.localizeStringParams);
            const diagnostic: vscode.Diagnostic = new vscode.Diagnostic(makeVscodeRange(d.range), message, d.severity);
            diagnostic.code = d.code;
            diagnostic.source = CppSourceStr;
            diagnostic.tags = d.tags;
            if (d.relatedInformation) {
                diagnostic.relatedInformation = [];
                for (const info of d.relatedInformation) {
                    diagnostic.relatedInformation.push(new vscode.DiagnosticRelatedInformation(makeVscodeLocation(info.location), info.message));
                }
            }

            diagnosticsIntelliSense.push(diagnostic);
        });

        const realUri: vscode.Uri = vscode.Uri.parse(uriString);
        if (!startNewSet) {
            const existingDiagnostics: readonly vscode.Diagnostic[] | undefined = diagnosticsCollectionIntelliSense.get(realUri);
            if (existingDiagnostics) {
                // Note: The spread operator puts every element on the stack, so it should be avoided for large arrays.
                Array.prototype.push.apply(diagnosticsIntelliSense, existingDiagnostics as any[]);
            }
        }
        diagnosticsCollectionIntelliSense.set(realUri, diagnosticsIntelliSense);

        clients.timeTelemetryCollector.setUpdateRangeTime(realUri);
    }

    private setTextDocumentLanguage(languageStr: string): void {
        const cppSettings: CppSettings = new CppSettings();
        if (cppSettings.autoAddFileAssociations) {
            const is_c: boolean = languageStr.startsWith("c;");
            const is_cuda: boolean = languageStr.startsWith("cu;");
            languageStr = languageStr.substring(is_c ? 2 : is_cuda ? 3 : 1);
            this.addFileAssociations(languageStr, is_c ? "c" : is_cuda ? "cuda-cpp" : "cpp");
        }
    }

    private async setTemporaryTextDocumentLanguage(params: SetTemporaryTextDocumentLanguageParams): Promise<void> {
        const languageId: string = params.isC ? "c" : params.isCuda ? "cuda-cpp" : "cpp";
        const uri: vscode.Uri = vscode.Uri.parse(params.uri);
        const client: Client = clients.getClientFor(uri);
        const document: vscode.TextDocument | undefined = client.TrackedDocuments.get(params.uri);
        if (!!document && document.languageId !== languageId) {
            if (document.languageId === "cpp" && languageId === "c") {
                handleChangedFromCppToC(document);
            }
            await vscode.languages.setTextDocumentLanguage(document, languageId);
        }
    }

    private associations_for_did_change?: Set<string>;

    private refreshEditorConfigSettings(): void {
        cachedEditorConfigSettings.clear();
        cachedEditorConfigLookups.clear();
        const defaultClient: Client = clients.getDefaultClient();
        defaultClient.updateActiveDocumentTextOptions();

        const cppEditors: vscode.TextEditor[] = vscode.window.visibleTextEditors.filter(editor => util.isCpp(editor.document));
        void defaultClient.onDidChangeVisibleTextEditors(cppEditors).catch(logAndReturn.undefined);
    }

    /**
     * listen for file created/deleted events under the ${workspaceFolder} folder
     */
    private registerFileWatcher(): void {
        console.assert(this.languageClient.isInitialized, "This method must not be called until the language client is initialized.");

        if (this.rootFolder) {
            // WARNING: The default limit on Linux is 8k, so for big directories, this can cause file watching to fail.
            this.rootPathFileWatcher = vscode.workspace.createFileSystemWatcher(
                "**/*",
                false /* ignoreCreateEvents */,
                false /* ignoreChangeEvents */,
                false /* ignoreDeleteEvents */);

            this.rootPathFileWatcher.onDidCreate(async (uri) => {
                if (uri.scheme !== 'file') {
                    return;
                }
                const fileName: string = path.basename(uri.fsPath).toLowerCase();
                if (fileName === ".editorconfig") {
                    this.refreshEditorConfigSettings();
                }
                if (fileName === ".clang-format" || fileName === "_clang-format") {
                    cachedEditorConfigLookups.clear();
                }

                void this.languageClient.sendNotification(FileCreatedNotification, { uri: uri.toString() }).catch(logAndReturn.undefined);
            });

            // Fallback for custom associations when native binaries do not publish effective file type mappings.
            this.associations_for_did_change = new Set<string>();
            const assocs: any = new OtherSettings().filesAssociations;
            for (const assoc in assocs) {
                const dotIndex: number = assoc.lastIndexOf('.');
                if (dotIndex !== -1) {
                    const ext: string = assoc.substring(dotIndex + 1);
                    this.associations_for_did_change.add(ext.toLowerCase());
                }
            }
            this.rootPathFileWatcher.onDidChange(async (uri) => {
                if (uri.scheme !== 'file') {
                    return;
                }
                const dotIndex: number = uri.fsPath.lastIndexOf('.');
                const fileName: string = path.basename(uri.fsPath).toLowerCase();
                if (fileName === ".editorconfig") {
                    this.refreshEditorConfigSettings();
                }
                const ext: string | undefined = dotIndex !== -1 ? uri.fsPath.substring(dotIndex + 1) : undefined;
                const isTrackedFile: boolean = hasNativeFileTypeMappings()
                    ? isTagParsableFile(uri.fsPath)
                    : isTagParsableFile(uri.fsPath) ||
                    (ext !== undefined && this.associations_for_did_change?.has(ext.toLowerCase()) === true);
                if (isTrackedFile) {
                    // VS Code has a bug that causes onDidChange events to happen to files that aren't changed,
                    // which causes a large backlog of "files to parse" to accumulate.
                    // We workaround this via only sending the change message if the modified time is within 10 seconds.
                    const mtime: Date = fs.statSync(uri.fsPath).mtime;
                    const duration: number = Date.now() - mtime.getTime();
                    if (duration < 10000) {
                        void this.languageClient.sendNotification(FileChangedNotification, { uri: uri.toString() }).catch(logAndReturn.undefined);
                    }
                }
            });

            this.rootPathFileWatcher.onDidDelete((uri) => {
                if (uri.scheme !== 'file') {
                    return;
                }
                const fileName: string = path.basename(uri.fsPath).toLowerCase();
                if (fileName === ".editorconfig") {
                    this.refreshEditorConfigSettings();
                }
                if (fileName === ".clang-format" || fileName === "_clang-format") {
                    cachedEditorConfigLookups.clear();
                }
                void this.languageClient.sendNotification(FileDeletedNotification, { uri: uri.toString() }).catch(logAndReturn.undefined);
            });

            this.disposables.push(this.rootPathFileWatcher);
        } else {
            this.rootPathFileWatcher = undefined;
        }
        this.registerModuleFileWatcher();
    }

    /**
     * Watch the module interface units and the headers of this workspace
     * folder: when one of them changes, (re)generate the affected module
     * interface files (see scheduleModuleFileRegeneration). The watcher is
     * created even when no module interface compiler is configured yet: the
     * setting is read asynchronously during language server creation, which
     * may still be in progress when the watcher is registered.
     */
    private registerModuleFileWatcher(): void {
        if (!this.rootFolder) {
            this.moduleFileWatcher = undefined;
            return;
        }
        // A single flat brace pattern (nested braces like {a{b},c{d}} are not
        // supported by the glob matcher): the module interface extensions
        // and the header extensions are combined into one alternation. The
        // dots are kept in the alternatives: without them the pattern would
        // also match arbitrary filenames merely ending in "h", "hp", etc.
        const watchedGlob: string = `**/*{${[...moduleInterfaceExtensions, ...headerFileExtensions].join(",")}}`;
        const relativePattern: vscode.RelativePattern = new vscode.RelativePattern(this.rootFolder, watchedGlob);
        this.moduleFileWatcher = vscode.workspace.createFileSystemWatcher(
            relativePattern,
            false /* ignoreCreateEvents */,
            false /* ignoreChangeEvents */,
            false /* ignoreDeleteEvents */);
        const scheduleRegeneration: () => void = () => this.scheduleModuleFileRegeneration();
        this.moduleFileWatcher.onDidCreate(scheduleRegeneration);
        this.moduleFileWatcher.onDidChange(scheduleRegeneration);
        this.moduleFileWatcher.onDidDelete(scheduleRegeneration);
        this.disposables.push(this.moduleFileWatcher);
    }

    /**
     * "files.watcherExclude" changed for this client's folder. VS Code
     * applies the new exclusions to its recursive watchers by itself, but
     * everything the module interface file generation derives from them --
     * which dependencies it treats as covered, their per-file watchers, and
     * the polls (see updateModuleFileDependencyWatchers) -- is re-evaluated
     * by a generation only. Schedule one, so that a newly excluded dependency
     * does not stay unwatched until an unrelated edit: the generation itself
     * usually has nothing to compile.
     */
    public onDidChangeWatcherExclusions(): void {
        this.scheduleModuleFileRegeneration();
    }

    /**
     * Debounce module interface file regeneration: changes arrive in bursts
     * (a save rewrites several files), so wait a moment before regenerating.
     */
    private scheduleModuleFileRegeneration(): void {
        if (!this.moduleFileGeneration) {
            return;
        }
        DefaultClient.moduleFileRegenerationPending = true;
        // A request is a change: the next generation cannot take the inputs
        // as unchanged since the generation with the stopped server (see
        // moduleFileInputsUnchangedSinceStoppedGeneration).
        this.moduleFileInputsUnchangedSinceStoppedGeneration = false;
        if (this.moduleFileRegenerationTimer) {
            clearTimeout(this.moduleFileRegenerationTimer);
        }
        this.moduleFileRegenerationTimer = setTimeout(() => {
            this.moduleFileRegenerationTimer = undefined;
            if (this.moduleFileGenerationInFlight) {
                // A generation is already running: coalesce this request
                // into a single follow-up run when it completes (every
                // queued run would process the latest state redundantly,
                // and unresolved dependencies would recompile in each).
                this.moduleFileGenerationDirty = true;
                return;
            }
            this.moduleFileGenerationInFlight = true;
            // The generation itself runs on the shared generation chain (see
            // generateModuleInterfaceFilesOnChain): it is serialized with the
            // startup generation and the runs of restarting clients. The
            // IntelliSense refresh afterwards depends on the language server,
            // which may be restarting, so it stays OUTSIDE the chain: it does
            // not block the next queued generation.
            const generationSettings: ModuleFileGenerationSettings | undefined = this.moduleFileGeneration;
            this.generateModuleInterfaceFilesOnChain()
                .then(async (generationResult: ModuleFileGenerationResult) => {
                    if (this.moduleFileGeneration !== generationSettings) {
                        // This client was disposed while its run was queued
                        // or running (the clients were recreated after a
                        // generation with the language server stopped, or
                        // after a crash): nothing of the run's is applied
                        // here. The recreated client examines the outputs
                        // itself, and what is remembered about them -- the
                        // external locks and the restart backoff -- is its
                        // to build on: a disposed client's run reporting
                        // "nothing in use" (it examined nothing) used to
                        // clear that, and the recreated client then stopped
                        // the language server again for a file another
                        // process holds.
                        return;
                    }
                    if (generationResult.lockContended === true) {
                        // Another extension host process owned the target
                        // directory (the lock wait timed out or the lock was
                        // taken over): retry the generation later instead of
                        // dropping it for the rest of the session.
                        setTimeout(() => this.scheduleModuleFileRegeneration(), generationLockTimeouts.acquireMs);
                    }
                    // A run that did not examine the outputs (see
                    // ModuleFileGenerationResult.outputsInUse) leaves what is
                    // remembered about the outputs in use as it is -- the
                    // external locks and the restart backoff: clearing them
                    // would request a stop again right away.
                    if (this.moduleFileOutputsReplaced.length > 0 && process.platform !== "win32") {
                        // Another window's generation replaced module
                        // interface files this window's language server may
                        // have read (see moduleFileMappedOutputsReplaced):
                        // its mappings outlive the files, so it is stopped
                        // once to read the new ones -- through the restart
                        // that an output in use requests, and one that a
                        // later generation finding nothing in use keeps.
                        DefaultClient.moduleFileMappedOutputsReplaced = [...this.moduleFileOutputsReplaced];
                        getOutputChannelLogger().appendLine(`module interface files were replaced by another generation while the language server may have read them: ${this.moduleFileOutputsReplaced.map((file: string): string => path.basename(file)).join(", ")}. The language server is stopped to read the new files if no further change arrives within ${Math.round(DefaultClient.moduleFileServerRestartQuietPeriodMs / 1000)} seconds.`);
                    }
                    if (generationResult.outputsInUse !== undefined) {
                        this.handleModuleFileOutputsInUse(generationResult.outputsInUse);
                    } else if (DefaultClient.moduleFileMappedOutputsReplaced.length > 0) {
                        // The run did not examine the outputs (another
                        // process owned the lock), but module interface
                        // files were replaced meanwhile: the stop that reads
                        // the new ones is requested all the same, without
                        // touching what is remembered about outputs in use.
                        this.moduleFileOutputsInUse = [...DefaultClient.moduleFileMappedOutputsReplaced];
                        this.armModuleFileServerRestart(DefaultClient.moduleFileMappedOutputsReplaced);
                    }
                    // Detect an EXTERNALLY completed generation: another
                    // window may have generated the modules while this run
                    // waited for the lock, leaving this run with nothing to
                    // compile. The metadata content hash changes whenever
                    // outputs or records change (an all-skip run writes back
                    // an identical content), so a changed hash means the
                    // other window's outputs arrived -- the open documents
                    // must be refreshed even though this run compiled
                    // nothing.
                    const targetDir: string | undefined = this.moduleFileGeneration?.targetDir;
                    let outputsChangedExternally: boolean = false;
                    if (targetDir !== undefined) {
                        const metadataHash: string = await getGenerationMetadataHash(targetDir);
                        outputsChangedExternally = metadataHash !== this.moduleFileGenerationMetadataHash;
                        this.moduleFileGenerationMetadataHash = metadataHash;
                    }
                    return this.refreshIntelliSenseAfterModuleFileGeneration(
                        this.moduleFileGeneration,
                        // Failures also change what the open documents see
                        // (a failed rebuild can delete a previously loaded
                        // module interface file), so they trigger the
                        // refresh too.
                        generationResult.generated.length + generationResult.removed.length + generationResult.failed.length,
                        outputsChangedExternally);
                })
                .catch(logAndReturn.undefined)
                .finally(() => {
                    this.moduleFileGenerationInFlight = false;
                    if (this.moduleFileGenerationDirty && this.moduleFileGeneration) {
                        // Something changed while a generation was running:
                        // run exactly one follow-up generation.
                        this.moduleFileGenerationDirty = false;
                        this.scheduleModuleFileRegeneration();
                    }
                });
        }, 2000);
    }

    /**
     * Run a module interface file generation on the shared generation chain
     * (static, so it spans client instances): the startup generation and the
     * watcher-triggered regenerations are all queued on it, so a restarting
     * client's startup generation waits for an in-flight generation of the
     * previous client instead of running a second generator against the same
     * directory (which could overwrite outputs and metadata or delete files
     * the other run just wrote). The chain is never rejected, so a failed
     * run cannot block the queued ones.
     */
    private generateModuleInterfaceFilesOnChain(): Promise<ModuleFileGenerationResult> {
        const run: Promise<ModuleFileGenerationResult> = DefaultClient.moduleFileGenerationChain
            .then(() => this.generateModuleInterfaceFiles());
        DefaultClient.moduleFileGenerationChain = run.then(() => undefined, () => undefined);
        return run;
    }

    /**
     * @param languageServerStopped Whether the language server is stopped for
     * this generation (see regenerateModuleFilesWithStoppedLanguageServer):
     * a module interface file that is in use even then is held by another
     * process, and the dependency watchers are not updated -- this client is
     * about to be replaced by the recreated one, which creates its own.
     */
    private async generateModuleInterfaceFiles(languageServerStopped: boolean = false): Promise<ModuleFileGenerationResult> {
        const generationSettings: ModuleFileGenerationSettings | undefined = this.moduleFileGeneration;
        if (!generationSettings) {
            // Not a client that generates -- disposed (its successor took
            // over: the clients were recreated), or one that cannot: a run
            // of it examined NOTHING, the outputs included (no
            // outputsInUse: an empty list would be taken for "none is in
            // use" and clear what is remembered about the outputs).
            return { generated: [], skipped: [], failed: [], removed: [] };
        }
        if (!this.rootRealPath) {
            // No workspace folder is open (e.g. a single file window): there
            // are no workspace module interface units to generate. This
            // also bounds the discovery scope: an empty root must never be
            // turned into a search of the filesystem root.
            return { generated: [], skipped: [], failed: [], removed: [], outputsInUse: [] };
        }
        // The standard is read from the CURRENT configuration and default
        // setting on every run, exactly as the change detector
        // (checkModuleFileGenerationStandard) reads it -- never from a
        // startup snapshot: after the default setting is cleared, a snapshot
        // would keep the generation on the standard captured at startup
        // while the detector, seeing no effective standard, requested a
        // regeneration on every configuration change. The value is recorded
        // so configuration changes can detect a standard change and
        // re-schedule the generation. With no effective standard the front
        // end's floor (C++20) is used (see getEdgStandardArgs).
        const effectiveStandard: string | undefined = this.getEffectiveCppStandard();
        this.moduleFileGenerationStandard = effectiveStandard;
        this.moduleFileGenerationStarted = true;
        // This run consumes every regeneration requested so far.
        DefaultClient.moduleFileRegenerationPending = false;
        // ...and it is the one run that may take the inputs of the units
        // with unknowable dependencies as unchanged since the generation
        // with the stopped language server (see init).
        const inputsUnchangedSinceStoppedGeneration: boolean = this.moduleFileInputsUnchangedSinceStoppedGeneration && !languageServerStopped;
        this.moduleFileInputsUnchangedSinceStoppedGeneration = false;
        const stoppedGenerationPolledStamps: ReadonlyMap<string, FileStamp | undefined> | undefined =
            inputsUnchangedSinceStoppedGeneration ? DefaultClient.moduleFileStoppedGenerationPolledStamps : undefined;
        if (!languageServerStopped) {
            DefaultClient.moduleFileStoppedGenerationPolledStamps = undefined;
        }
        const out: Logger = getOutputChannelLogger();
        // A generation is in flight from here until the run is over: an
        // event about a module interface file in the output directory
        // arriving in the meantime is taken for the generator's own write
        // until the run's list of touched files proves otherwise (see
        // isModuleFileOwnWrite).
        DefaultClient.moduleFileGenerationRunning = true;
        let touchedOutputs: string[] | undefined;
        try {
            const interfaceFiles: string[] = await findModuleInterfaceFiles(this.rootRealPath);
            // Recognize the files this run is about to write -- the recorded
            // outputs, and those of a module added or renamed since the last
            // generation -- from their very first event: the events of the
            // run's own writes can arrive before the run has completed and
            // refreshed the set.
            await this.refreshModuleFileGeneratorArtifacts(generationSettings, interfaceFiles);
            // BEFORE anything is compiled, bring the dependency watchers and
            // the poll in line with the units' current dependencies, and
            // take the stamps of the files that no watcher reports (see
            // updateModuleFileDependencyWatchers): whatever this generation
            // consumes is observed from the first unit on -- a dependency
            // the units acquired since the last generation (a newly included
            // header outside the workspace, say) is watched from now, not
            // only once the generation is over, and a file under a
            // "files.watcherExclude" pattern is compared with the state it
            // had before the generation rather than with whatever the poll
            // happened to record last.
            const stampsBeforeCompilation: ReadonlyMap<string, FileStamp | undefined> | undefined = languageServerStopped ? undefined
                : await this.updateModuleFileDependencyWatchers(generationSettings, interfaceFiles);
            const polledChangedSinceStoppedGeneration: boolean = stoppedGenerationPolledStamps !== undefined
                && changedFileStamps(stoppedGenerationPolledStamps, this.snapshotFileStamps(stoppedGenerationPolledStamps.keys())).length > 0;
            // Always run generateModuleFiles so every unit's actual inputs
            // (including external, non-excluded headers edited between
            // recreateClients() disposing the old dependency watchers and
            // the new client installing replacements) are validated against
            // disk. Only assume unknowable dependencies and previously failed
            // units are unchanged when neither a watcher request, a polled
            // input change, nor a C++ standard change occurred since the
            // stopped-server generation.
            const assumeUnchangedSinceStoppedGeneration: boolean = inputsUnchangedSinceStoppedGeneration
                && !polledChangedSinceStoppedGeneration
                && effectiveStandard === DefaultClient.moduleFileStoppedGenerationStandard;
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                {
                    ...generationSettings,
                    cppStandard: effectiveStandard,
                    assumeUnknownDependenciesUnchanged: assumeUnchangedSinceStoppedGeneration,
                    // ...but not for the units that generation left deferred:
                    // their regeneration is still pending, and the startup
                    // generation must examine them so that they are deferred
                    // again, with the retry that regenerates them once the
                    // other process lets go.
                    deferredUnits: assumeUnchangedSinceStoppedGeneration ? DefaultClient.moduleFileStoppedGenerationDeferredUnits : undefined,
                    // On Linux and macOS, POSIX permits overwriting a mapped
                    // .eifc in place, which truncates the file under the
                    // running language server's live mapping (partial reads
                    // or SIGBUS): defer existing outputs while the language
                    // server is running so they are regenerated with the
                    // language server stopped, like mapped outputs on
                    // Windows.
                    deferExistingOutputs: !languageServerStopped && process.platform !== "win32"
                },
                interfaceFiles, generationSettings.targetDir, (message: string) => out.appendLine(message));
            touchedOutputs = result.touchedOutputs ?? [];
            // What changed in the output directory besides this run (see
            // moduleFilesReplacedSinceLastLook). A run with the language
            // server stopped has released every mapping already: nothing it
            // finds replaced asks for a stop.
            const replacedSinceLastLook: string[] = await this.moduleFilesReplacedSinceLastLook(generationSettings.targetDir, result.touchedOutputs);
            this.moduleFileOutputsReplaced = languageServerStopped ? [] : replacedSinceLastLook;
            if (this.moduleFileGeneration === generationSettings) {
                // The outputs are observed from now on (see pollModuleFileChanges).
                this.updateModuleFilePollTimer();
            }
            if (result.outputsInUse !== undefined && result.outputsInUse.length > 0) {
                // The IntelliSense engine keeps a module interface file it
                // has read memory-mapped for the lifetime of its process, so
                // the file cannot be safely replaced while the language
                // server runs (see
                // regenerateModuleFilesWithStoppedLanguageServer).
                const fileNames: string = result.outputsInUse.map((file: string): string => path.basename(file)).join(", ");
                if (languageServerStopped) {
                    out.appendLine(`module interface files are in use even with the language server stopped (another process keeps them open): ${fileNames}. They are regenerated once they can be replaced again; the language server is not stopped for them again before that.`);
                } else {
                    out.appendLine(`module interface files are in use by the language server: ${fileNames}. They are regenerated with the language server stopped if no further change arrives within ${Math.round(DefaultClient.moduleFileServerRestartQuietPeriodMs / 1000)} seconds.`);
                }
            }
            if (stampsBeforeCompilation !== undefined) {
                // The generator is through: from now on the artifact set
                // also covers the outputs the run adopted or recorded, and
                // the files that no watcher reports are compared with their
                // state before the generation.
                await this.refreshModuleFileGeneratorArtifacts(generationSettings, interfaceFiles);
                this.checkPolledInputsAfterGeneration(stampsBeforeCompilation);
                if (result.recordedImplicitHeaderStamps !== undefined) {
                    // The run learned of inputs only while it compiled: the
                    // files the compiler read through paths of its own (see
                    // ModuleUnitGenerationRecord.implicitHeaders) are
                    // recorded by the compilation, so the refresh before the
                    // generation could not know them. Such a file is outside
                    // the workspace and every configured include directory
                    // -- nothing else reports it. Without a watcher from
                    // THIS run, an edit to one would not schedule a
                    // regeneration until an unrelated event did. The
                    // watchers and the poll are brought in line with the
                    // completed state -- after the comparison above, which
                    // needs the stamps taken before the generation.
                    const changedSinceRecorded: string[] = changedDuringGeneration(
                        result.recordedImplicitHeaderStamps, this.snapshotFileStamps(result.recordedImplicitHeaderStamps.keys()));
                    if (changedSinceRecorded.length > 0) {
                        // One of them differs from the state its unit's
                        // compilation consumed: it changed after the
                        // generator's last look at it, before anything
                        // observed it. The next generation consumes that.
                        out.appendLine(`a header the compiler found through a path of its own changed during the generation: ${changedSinceRecorded.map((filePath: string): string => path.basename(filePath)).join(", ")}`);
                        this.scheduleModuleFileRegeneration();
                    }
                    await this.updateModuleFileDependencyWatchers(generationSettings, interfaceFiles, result.recordedImplicitHeaderStamps);
                }
            }
            return result;
        } catch (error) {
            out.appendLine(`module interface file generation failed: ${error instanceof Error ? error.message : String(error)}`);
            // No output was examined (see ModuleFileGenerationResult.outputsInUse).
            return { generated: [], skipped: [], failed: [], removed: [] };
        } finally {
            this.finishModuleFileGeneration(touchedOutputs);
        }
    }

    /**
     * A generation run is over (see generateModuleInterfaceFiles): decide
     * the events about module interface files in the output directory that
     * arrived while it was in flight. Those about files the run wrote or
     * removed were the generator's own writes and are dropped; every other
     * one was somebody else's change and schedules a regeneration after
     * all. The files the run touched without recording them as its outputs
     * are remembered for a grace period, during which the file system can
     * still report their writes a second time (see
     * moduleFileTransientOutputs).
     */
    private finishModuleFileGeneration(touchedOutputs: string[] | undefined): void {
        DefaultClient.moduleFileGenerationRunning = false;
        const touched: Set<string> = new Set<string>();
        for (const touchedOutput of touchedOutputs ?? []) {
            touched.add(moduleOutputEventKey(touchedOutput));
        }
        const queued: string[] = DefaultClient.moduleFileQueuedOutputEvents;
        DefaultClient.moduleFileQueuedOutputEvents = [];
        for (const key of queued) {
            if (!touched.has(key)) {
                if (this.moduleFileGeneration !== undefined) {
                    this.scheduleModuleFileRegeneration();
                } else {
                    // The client was disposed while the run was in flight:
                    // its successor requests the regeneration (see
                    // moduleFileRegenerationPending), as a handed-over
                    // watcher does for an owner that does not generate yet.
                    DefaultClient.moduleFileRegenerationPending = true;
                }
            }
        }
        if (touched.size === 0) {
            return;
        }
        DefaultClient.moduleFileTransientOutputs = touched;
        if (DefaultClient.moduleFileTransientOutputsTimer !== undefined) {
            clearTimeout(DefaultClient.moduleFileTransientOutputsTimer);
        }
        DefaultClient.moduleFileTransientOutputsTimer = setTimeout(() => {
            DefaultClient.moduleFileTransientOutputsTimer = undefined;
            DefaultClient.moduleFileTransientOutputs = new Set<string>();
        }, DefaultClient.moduleFileTransientOutputsGraceMs);
    }

    /**
     * Whether a change to the given file is the generator's own write, which
     * must not schedule another run (see updateModuleFileDependencyWatchers).
     *
     * A RECURSIVE watcher of a searched directory may cover the output
     * directory: every generator artifact is filtered there (see
     * isGeneratorArtifact). A PER-FILE watcher is filtered for module
     * interface files in the output directory only -- its other subjects are
     * never the generator's. Such a file is the generator's own when it is
     * one of its recorded outputs, or one of the transient writes the last
     * run is still being reported about -- or when the event arrives while a
     * generation is in flight: the event is queued then and decided when the
     * run is over, since an unrecorded file may be the compiler's partial
     * output, a candidate of a conditionally ambiguous declaration being
     * adopted, or a user-supplied file that the run did not touch at all.
     */
    private isModuleFileOwnWrite(filePath: string, directoryWatcher: boolean): boolean {
        const generationSettings: ModuleFileGenerationSettings | undefined = this.moduleFileGeneration;
        if (!generationSettings) {
            return false;
        }
        if (directoryWatcher) {
            if (this.isModuleFileGeneratorArtifact(filePath)) {
                return true;
            }
        } else if (/\.eifc$/i.test(filePath) && this.isModuleFileGeneratorArtifact(filePath)) {
            return true;
        }
        // Only module interface files directly in the output directory can
        // be the generator's transient writes.
        if (!/\.eifc$/i.test(filePath)
            || path.dirname(realPathOf(filePath)) !== realPathOf(generationSettings.targetDir)) {
            return false;
        }
        const key: string = moduleOutputEventKey(filePath);
        if (DefaultClient.moduleFileTransientOutputs.has(key)) {
            return true;
        }
        if (DefaultClient.moduleFileGenerationRunning) {
            if (!DefaultClient.moduleFileQueuedOutputEvents.includes(key)) {
                DefaultClient.moduleFileQueuedOutputEvents.push(key);
            }
            return true;
        }
        return false;
    }

    /**
     * A generation found module interface files that cannot be safely
     * replaced while the language server runs, or none any more. The
     * IntelliSense engine keeps a module interface file it has read
     * memory-mapped for the lifetime of its process -- closing the importing
     * documents or restarting their IntelliSense does not release it. On
     * Windows such a file rejects writes; on Linux and macOS overwriting it
     * in place truncates the file under the live mapping (partial reads or
     * SIGBUS). A generation that finds such files reports them (outputsInUse)
     * instead of overwriting them, and they are regenerated with the language
     * server STOPPED, which releases every mapping: the server is stopped,
     * the files are regenerated, and the clients are recreated (the new
     * language server reads the regenerated files).
     */
    private handleModuleFileOutputsInUse(outputsInUse: readonly string[]): void {
        const outputs: readonly string[] = outputsInUse.length > 0 ? outputsInUse : DefaultClient.moduleFileMappedOutputsReplaced;
        if (outputs.length === 0) {
            // No output is in use, and none was replaced from under the
            // server: no output is held by another process either.
            DefaultClient.moduleFileOutputsLockedExternally.clear();
            DefaultClient.moduleFileFutileOutputStops = 0;
            this.disarmModuleFileServerRestart();
            this.disarmModuleFileExternalLockRetry();
            this.updateModuleFilePollTimer();
            return;
        }
        // An output in use, or a module interface file replaced from
        // outside while the server may have had it read (see
        // moduleFileMappedOutputsReplaced): the stop requested for it
        // stands, whatever a generation that finds nothing in use thinks.
        this.moduleFileOutputsInUse = [...outputs];
        this.armModuleFileServerRestart(outputs);
    }

    /**
     * The module interface files of the output directory as they are now,
     * by path (undefined: gone). The generator's own housekeeping files in
     * the directory -- the metadata, the lock, staging and backup files --
     * have no place here: they are dot-prefixed, and not outputs.
     */
    private async snapshotModuleFiles(targetDir: string): Promise<Map<string, FileStamp | undefined>> {
        const seen: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
        for (const name of await fs.promises.readdir(targetDir).catch((): string[] => [])) {
            if (name.toLowerCase().endsWith(".eifc") && !name.startsWith(".")) {
                const file: string = path.join(targetDir, name);
                seen.set(file, statFileStamp(file));
            }
        }
        return seen;
    }

    /**
     * The module interface files that were REPLACED between two snapshots
     * of the output directory (see snapshotModuleFiles): ones that existed
     * in both with other contents now. What the run in between touched
     * itself (see ModuleFileGenerationResult.touchedOutputs) is not among
     * them: a file this client's own generation wrote is its own write,
     * not a replacement from outside.
     */
    private moduleFilesReplaced(previous: ReadonlyMap<string, FileStamp | undefined>, current: ReadonlyMap<string, FileStamp | undefined>,
        touchedOutputs?: readonly string[]): string[] {
        const touched: Set<string> = new Set<string>((touchedOutputs ?? []).map(moduleOutputEventKey));
        const replaced: string[] = [];
        for (const [file, stamp] of current) {
            const before: FileStamp | undefined = previous.get(file);
            if (before !== undefined && stamp !== undefined && !sameFileStamp(before, stamp) && !touched.has(moduleOutputEventKey(file))) {
                replaced.push(file);
            }
        }
        return replaced;
    }

    /**
     * The module interface files of the output directory that were
     * replaced since this client's last generation by anything but its own
     * run (see moduleFilesReplaced): another window's generation does that.
     * The state of every file, and of the metadata, is taken now, for the
     * next look -- the next generation's, and the poll's between
     * generations (see pollModuleFileChanges). The first generation of a
     * client has nothing to compare with, and a run that did not track what
     * it touched (it failed) neither.
     */
    private async moduleFilesReplacedSinceLastLook(targetDir: string, touchedOutputs: readonly string[] | undefined): Promise<string[]> {
        const seen: Map<string, FileStamp | undefined> = await this.snapshotModuleFiles(targetDir);
        const metadataSeen: FileStamp | undefined = statFileStamp(path.join(targetDir, metadataFileName));
        const previous: Map<string, FileStamp | undefined> | undefined = this.moduleFileOutputsSeen;
        this.moduleFileOutputsSeen = seen;
        this.moduleFileMetadataSeen = metadataSeen;
        if (previous === undefined || touchedOutputs === undefined) {
            return [];
        }
        return this.moduleFilesReplaced(previous, seen, touchedOutputs);
    }

    /**
     * Request the regeneration with the language server stopped. The restart
     * waits for a quiet period: the timer is re-armed by every generation
     * that still finds files in use, so the language server is not restarted
     * after each save of an editing session, but once no generation has
     * found any for a whole period.
     *
     * An output held by ANOTHER process (it was in use even with the
     * language server stopped, see moduleFileOutputsLockedExternally) holds
     * the stop back until its retry period has passed: stopping the language
     * server cannot release such a file, and since the clients are recreated
     * after a stop -- the recreated client's startup generation finds the
     * file in use too -- it would restart the language server again and
     * again without any further edit. The file is polled for becoming
     * writable instead, and an ordinary generation is requested when its
     * retry period has passed.
     */
    private armModuleFileServerRestart(outputsInUse: readonly string[]): void {
        const now: number = Date.now();
        // An output that is no longer in use is not held by another process
        // any more.
        for (const output of DefaultClient.moduleFileOutputsLockedExternally.keys()) {
            if (!outputsInUse.includes(output)) {
                DefaultClient.moduleFileOutputsLockedExternally.delete(output);
            }
        }
        const plan: OutputLockPlan = planOutputLockRetry(
            outputsInUse, DefaultClient.moduleFileOutputsLockedExternally, now, externallyLockedOutputRetryMs(DefaultClient.moduleFileFutileOutputStops));
        this.updateModuleFilePollTimer();
        if (plan.stopFor.length === 0) {
            this.disarmModuleFileServerRestart();
            if (plan.retryInMs !== undefined && this.moduleFileExternalLockRetryTimer === undefined) {
                this.moduleFileExternalLockRetryTimer = setTimeout(() => {
                    this.moduleFileExternalLockRetryTimer = undefined;
                    this.scheduleModuleFileRegeneration();
                }, plan.retryInMs);
            }
            return;
        }
        this.disarmModuleFileExternalLockRetry();
        if (this.moduleFileServerRestartTimer !== undefined) {
            clearTimeout(this.moduleFileServerRestartTimer);
        }
        this.moduleFileServerRestartTimer = setTimeout(() => {
            this.moduleFileServerRestartTimer = undefined;
            void this.regenerateModuleFilesWithStoppedLanguageServer();
        }, DefaultClient.moduleFileServerRestartQuietPeriodMs);
    }

    /** Cancel a pending regeneration with the language server stopped. */
    private disarmModuleFileServerRestart(): void {
        if (this.moduleFileServerRestartTimer !== undefined) {
            clearTimeout(this.moduleFileServerRestartTimer);
            this.moduleFileServerRestartTimer = undefined;
        }
    }

    /** Cancel the pending re-examination of the outputs held by another process. */
    private disarmModuleFileExternalLockRetry(): void {
        if (this.moduleFileExternalLockRetryTimer !== undefined) {
            clearTimeout(this.moduleFileExternalLockRetryTimer);
            this.moduleFileExternalLockRetryTimer = undefined;
        }
    }

    /**
     * Regenerate the module interface files that are in use, with the
     * language server stopped so that they can be replaced (see
     * armModuleFileServerRestart). Runs on the shared generation chain, like
     * every generation.
     */
    private regenerateModuleFilesWithStoppedLanguageServer(): Promise<void> {
        const run: Promise<void> = DefaultClient.moduleFileGenerationChain.then(async () => {
            if (!this.moduleFileGeneration) {
                // The client was disposed while the restart was pending.
                return;
            }
            // The language server is stopped for this generation: whatever
            // it had read is released with it, and no replaced module
            // interface file asks for a stop any more.
            DefaultClient.moduleFileMappedOutputsReplaced = [];
            const out: Logger = getOutputChannelLogger();
            out.appendLine("regenerating the module interface files that are in use: stopping the language server to release them");
            const polledStampsBeforeStoppedGeneration: Map<string, FileStamp | undefined> =
                this.snapshotFileStamps(this.moduleFilePolledInputs.keys());
            // Requests and notifications issued meanwhile wait for the new
            // language server instead of failing against the stopped one
            // (see LanguageClient.ready): the recreated clients start it.
            languageClient.isStarted = false;
            // Wait (bounded) for the language server process to actually
            // exit, not just for the LSP shutdown/exit handshake: on Linux
            // and macOS, waitForFilesReleased cannot observe live mappings.
            await Promise.resolve(languageClient ? languageClient.stopAndWaitForExit(moduleFileServerReleaseTimeoutMs) : undefined).catch(logAndReturn.undefined);
            try {
                // On Windows, a child IntelliSense process (cpptools-srv) may
                // still be closing its file handles briefly after the server
                // exits.
                if (process.platform === "win32") {
                    await waitForFilesReleased(this.moduleFileOutputsInUse, moduleFileServerReleaseTimeoutMs);
                }
                const result: ModuleFileGenerationResult = await this.generateModuleInterfaceFiles(true /* languageServerStopped */);
                // An output that is in use even now is held by another
                // process: it holds back a further stop (see
                // moduleFileOutputsLockedExternally), which the recreated
                // client's startup generation would otherwise request. (A
                // run that did not examine the outputs leaves the remembered
                // locks and the backoff as they are, see
                // ModuleFileGenerationResult.outputsInUse.)
                if (result.outputsInUse !== undefined) {
                    const stoppedAt: number = Date.now();
                    for (const output of result.outputsInUse) {
                        DefaultClient.moduleFileOutputsLockedExternally.set(output, stoppedAt);
                    }
                    // Each futile stop attempt lengthens the retry period; a
                    // generation that finds nothing in use resets it.
                    DefaultClient.moduleFileFutileOutputStops = result.outputsInUse.length > 0 ? DefaultClient.moduleFileFutileOutputStops + 1 : 0;
                }
                // Whether the recreated client's startup generation may take
                // the inputs as unchanged since this one (see init): so when
                // this generation got through and nothing has been requested
                // since it began -- then everything is up to date, and the
                // startup generation must not rebuild the units that are
                // stale on the first check of every run, for the new
                // language server to find their outputs in use. NOT taken
                // as unchanged: the units this generation left deferred, if
                // any -- their output was in use even now (another process
                // holds it), so they were not regenerated and still wait for
                // it (see moduleFileStoppedGenerationDeferredUnits).
                const stoppedGenerationSucceeded: boolean = result.lockContended !== true && result.outputsInUse !== undefined;
                DefaultClient.moduleFileGeneratedWithStoppedServer = stoppedGenerationSucceeded;
                DefaultClient.moduleFileStoppedGenerationStandard = stoppedGenerationSucceeded ? this.moduleFileGenerationStandard : undefined;
                DefaultClient.moduleFileStoppedGenerationPolledStamps = stoppedGenerationSucceeded ? polledStampsBeforeStoppedGeneration : undefined;
                DefaultClient.moduleFileStoppedGenerationDeferredUnits = stoppedGenerationSucceeded ? result.deferredUnits : undefined;
                if (result.lockContended === true) {
                    // Another extension host process owned the target
                    // directory: nothing was regenerated. The recreated
                    // client's startup generation retries right away -- a
                    // timer of this client's would never fire, since this
                    // client is about to be disposed -- and finds the files
                    // in use again, which re-arms the restart.
                    DefaultClient.moduleFileRegenerationPending = true;
                }
            } finally {
                // The stopped language server must come back up, whatever
                // became of the generation. The clients are recreated as
                // after a crash: with languageClientCrashedNeedsRestart set,
                // the first recreated client starts a new language server
                // (which reads the regenerated files) in place of the
                // stopped one, and this client is disposed by the
                // recreation. The restart is not counted as a crash.
                languageClientCrashedNeedsRestart = true;
                await Promise.resolve(clients.recreateClients()).catch((error: Error) => {
                    // Without a new language server, the requests waiting for
                    // it must not wait forever.
                    languageClient.isStarted = true;
                    // No recreated client will take this generation as its own.
                    DefaultClient.moduleFileGeneratedWithStoppedServer = false;
                    DefaultClient.moduleFileStoppedGenerationStandard = undefined;
                    DefaultClient.moduleFileStoppedGenerationPolledStamps = undefined;
                    DefaultClient.moduleFileStoppedGenerationDeferredUnits = undefined;
                    logAndReturn.undefined(error);
                });
            }
        });
        DefaultClient.moduleFileGenerationChain = run.then(() => undefined, () => undefined);
        return run;
    }

    /**
     * Before a generation, watch the tracked dependencies of the module
     * interface units that the workspace module file watcher does not cover:
     * headers resolved through include directories outside the workspace, or
     * files whose extensions the workspace watcher (module interface and
     * header extensions) does not watch. Watchers for dependencies that are
     * no longer tracked are disposed, and a watcher whose path must now be
     * watched with another kind (file versus directory) is replaced.
     *
     * Called before anything is compiled, so that the generation consumes its
     * inputs while they are observed: an edit of a dependency the units
     * acquired since the last generation is reported from the first unit
     * compiled on, instead of being lost until another event happens to
     * trigger a generation.
     *
     * Called again AFTER a generation that recorded implicit headers (see
     * generateModuleInterfaceFiles), with the states the run consumed them in
     * (`recordedImplicitHeaderStamps`): the files the compiler read through
     * paths of its own are known only once the run compiled. That refresh is
     * the same, except for the files that no watcher reports: their stamps
     * are not taken anew, but kept (see retainModuleFilePolledInputs).
     *
     * Returns the stamps of the files that no watcher reports, for the
     * comparison once the generation is through
     * (checkPolledInputsAfterGeneration): as they are now when called before
     * the generation (see updateModuleFilePolledInputs), the retained ones
     * when called after it; undefined when the client was disposed
     * meanwhile.
     */
    private async updateModuleFileDependencyWatchers(generationSettings: ModuleFileGenerationSettings, interfaceFiles: string[],
        recordedImplicitHeaderStamps?: ReadonlyMap<string, FileStamp | undefined>): Promise<Map<string, FileStamp | undefined> | undefined> {
        if (!this.rootRealPath) {
            return undefined;
        }
        // The directories searched for includes, independent of the
        // dependency scan: the CONFIGURED INCLUDE DIRECTORIES (relative ones
        // resolve against the target directory, the compiler's working
        // directory), and -- since a quoted include resolves beside the
        // INCLUDING file first -- the directories of the interface sources
        // (the workspace extension glob covers only known header extensions,
        // so e.g. a macro-included "api.inc" beside a .cppm has no other
        // watcher). They are watched recursively when some units have
        // UNKNOWABLE dependencies, and as the conservative fallback when the
        // dependency scan fails (both below).
        const searchedDirectories: Set<string> = new Set<string>();
        const includeDirs: string[] = extractIncludeDirs(generationSettings.extraArgs);
        const preincludeFiles: string[] = extractPreincludeFiles(generationSettings.extraArgs);
        const moduleDirs: string[] = extractModuleDirs(generationSettings.extraArgs);
        for (const dir of includeDirs) {
            searchedDirectories.add(path.resolve(generationSettings.targetDir, dir));
        }
        for (const dir of moduleDirs) {
            searchedDirectories.add(path.resolve(generationSettings.targetDir, dir));
        }
        for (const interfaceFile of interfaceFiles) {
            searchedDirectories.add(path.dirname(interfaceFile));
        }
        let dependencies: string[] = [];
        let hasUnknownDependencies: boolean = false;
        let dependencyScanFailed: boolean = false;
        try {
            const tracked: TrackedDependencies = await collectTrackedDependencies(
                interfaceFiles, generationSettings.targetDir, { includeDirs, preincludeFiles, moduleDirs });
            dependencies = tracked.dependencies;
            hasUnknownDependencies = tracked.hasUnknownDependencies;
        } catch {
            // The dependency scan failed: keep the per-file watchers that
            // exist and watch the searched directories conservatively (see
            // below) until a generation's scan succeeds again. Keeping ONLY
            // the current watchers could leave the dependencies of a unit
            // added or changed since the last successful scan unwatched, so
            // editing them would not schedule the regeneration that retries
            // the scan -- and the generated modules would go stale.
            dependencyScanFailed = true;
        }
        // The client may have been disposed while the scans were awaited
        // (dispose clears this.moduleFileGeneration): do not recreate
        // watchers on the disposed client.
        if (this.moduleFileGeneration !== generationSettings) {
            return undefined;
        }
        const wanted: Set<string> = new Set<string>();
        // VS Code excludes the "files.watcherExclude" paths of the workspace
        // folder from every RECURSIVE watcher (see WatcherExclusions): the
        // workspace module file watcher does not report the dependencies --
        // and not even the module interface units -- under them. They get
        // per-file watchers, and they are polled (see
        // updateModuleFilePolledInputs): a watcher on such a path is not
        // reported either on every VS Code version.
        const polledInputs: Set<string> = new Set<string>();
        this.moduleFileWatcherExclusions = new WatcherExclusions(
            vscode.workspace.getConfiguration('files', this.rootFolder?.uri).get<{ [pattern: string]: boolean }>('watcherExclude'),
            this.rootFolder?.uri.fsPath,
            process.platform !== "linux");
        // The symbolic links on the paths of the dependencies and of the
        // units, as entries of their own (see symbolicLinksOnPath): a file
        // reached through a link is watched at its REAL path below, which
        // reports the edits of the file it leads to -- not the link's
        // replacement. Pointed at another file, the link denotes different
        // contents without any watched file changing, so the link itself is
        // watched: its replacement, or its deletion, schedules a
        // regeneration, whose scan sees the new contents. Judged by the
        // link's OWN path: the workspace watcher reports the replacement of
        // a link inside the workspace whose name has a watched extension
        // (the event names the link), not that of a link of another
        // extension, of a link outside the workspace, nor that of a
        // DIRECTORY link (no extension) -- although the file it leads to
        // may be covered by its own name.
        const linkEntries: Set<string> = new Set<string>();
        const watchLinksOnPathOf: (filePath: string) => void = (filePath: string): void => {
            for (const link of symbolicLinksOnPath(filePath)) {
                const watcherExcluded: boolean = this.isWatcherExcluded(link);
                if (watcherExcluded) {
                    polledInputs.add(link);
                }
                if (!this.isLinkEntryCoveredByWorkspaceWatcher(link, watcherExcluded)) {
                    linkEntries.add(link);
                    wanted.add(link);
                }
            }
        };
        for (const dependency of dependencies) {
            watchLinksOnPathOf(dependency);
            const watcherExcluded: boolean = this.isWatcherExcluded(dependency);
            if (watcherExcluded) {
                polledInputs.add(dependency);
            }
            if (!this.isModuleDependencyCoveredByWorkspaceWatcher(dependency, watcherExcluded)) {
                // The watcher is installed on the dependency's REAL path: a
                // dependency reached through a symbolic link ("linked/api.h"
                // with "linked" a link to a directory outside the workspace)
                // is watched at its actual location, which VS Code's
                // watchers observe -- a watcher rooted at a link's spelling
                // may not report the edits of the real file (VS Code's
                // watchers do not follow directory symlinks).
                wanted.add(realPathOf(dependency));
            }
        }
        for (const interfaceFile of interfaceFiles) {
            watchLinksOnPathOf(interfaceFile);
            const watcherExcluded: boolean = this.isWatcherExcluded(interfaceFile);
            if (watcherExcluded) {
                polledInputs.add(interfaceFile);
            }
            // The same coverage check as for header dependencies: a unit
            // that the recursive workspace watcher does not report -- under
            // a "files.watcherExclude" pattern, or discovered by the file
            // search through an in-workspace directory symbolic link, which
            // the workspace watcher does not follow -- gets a per-file
            // watcher at its real path, so editing it schedules a
            // regeneration. Remembered beyond this generation: see below.
            if (!this.isModuleDependencyCoveredByWorkspaceWatcher(interfaceFile, watcherExcluded)) {
                wanted.add(realPathOf(interfaceFile));
                DefaultClient.moduleFileUncoveredInterfaceUnits.add(interfaceFile);
            }
        }
        // A module interface unit that the recursive workspace watcher does
        // not report and that was DELETED is not discovered by the next
        // generation, and so would drop out of the wanted set -- its
        // per-file watcher with it -- and since nothing else reports its
        // path, restoring it would never be noticed (its module interface
        // file would stay missing until an unrelated edit). The paths of the
        // uncovered units seen so far are therefore retained, missing ones
        // included. Which workspace retains a unit is decided by the path
        // the file search reported -- lexically inside the workspace folder
        // -- independently of where its real path lies: a unit behind an
        // in-workspace link to a directory OUTSIDE the workspace belongs to
        // this workspace just the same.
        for (const retainedUnit of DefaultClient.moduleFileUncoveredInterfaceUnits) {
            if (!this.isDiscoveredInWorkspace(retainedUnit)) {
                // A unit of another workspace folder: its client retains it.
                continue;
            }
            if (fs.existsSync(retainedUnit)
                && this.isModuleDependencyCoveredByWorkspaceWatcher(retainedUnit, this.isWatcherExcluded(retainedUnit))) {
                // The unit exists and the workspace watcher reports it
                // again (the exclusion pattern is gone): nothing to retain.
                DefaultClient.moduleFileUncoveredInterfaceUnits.delete(retainedUnit);
                continue;
            }
            // Keep the unit's per-file watcher, at its real path. While the
            // unit is missing -- or under a watcher-excluded path, where a
            // per-file watcher is not reported on every VS Code version --
            // it is polled for its (re)creation as well.
            wanted.add(realPathOf(retainedUnit));
            if (this.isWatcherExcluded(retainedUnit) || !fs.existsSync(retainedUnit)) {
                polledInputs.add(retainedUnit);
            }
        }
        if (dependencyScanFailed) {
            // Keep the per-file watchers created by earlier, successful
            // scans (their paths may no longer be derivable)...
            for (const [watchedPath, watcher] of this.moduleFileDependencyWatchers) {
                if (!watcher.isDirectory) {
                    wanted.add(watchedPath);
                }
            }
            // ...and the poll of the files no watcher reports: the paths
            // polled so far stay polled until a scan succeeds again. Their
            // per-file watchers alone do not cover them -- a path under a
            // "files.watcherExclude" pattern is reported by no watcher at
            // all on some VS Code versions, which is why it is polled --
            // and an edit of such a header must still schedule the
            // generation that retries the scan.
            for (const polled of this.moduleFilePolledInputs.keys()) {
                polledInputs.add(polled);
            }
        }
        const stampsBeforeCompilation: Map<string, FileStamp | undefined> = recordedImplicitHeaderStamps === undefined
            ? this.updateModuleFilePolledInputs(polledInputs)
            : this.retainModuleFilePolledInputs(polledInputs, recordedImplicitHeaderStamps);
        if (hasUnknownDependencies || dependencyScanFailed) {
            // Some units have dependencies whose actual identity is
            // unknowable (a macro include, an #include_next, or a
            // depth-limited scan), or the scan that would resolve them
            // failed: the underlying headers cannot be watched
            // individually, so the directories searched for includes are
            // watched (recursively) -- editing a header there must schedule
            // a regeneration, not only recompile at the next scheduled run.
            // (These recursive watchers are themselves subject to the
            // "files.watcherExclude" patterns, and the header behind a macro
            // include is not known in advance: a change to one under an
            // excluded path is picked up by the next scheduled generation
            // rather than triggering one.)
            for (const directory of searchedDirectories) {
                wanted.add(realPathOf(directory));
            }
            // The directories of every resolved header dependency likewise
            // (through their real paths, like the per-file watchers above).
            for (const dependency of dependencies) {
                if (fs.existsSync(dependency) && fs.statSync(dependency).isFile()) {
                    wanted.add(realPathOf(path.dirname(dependency)));
                }
            }
        }
        // Bring the watchers in line with the wanted set (see
        // planDependencyWatchers): the watchers of paths that are no longer
        // tracked are disposed, and so are the watchers whose path must now
        // be watched with another kind. An entry that did not exist when its
        // watcher was created is watched as a FILE; once it has become a
        // directory (a configured include directory that a build creates
        // later), a recursive watcher must replace it, or the files that
        // appear inside are never seen and the generated modules go stale.
        // A symbolic link is watched as the ENTRY it is even where it leads
        // to a directory (see linkEntries): a recursive watcher at the
        // link's spelling would not report the link's replacement.
        const plan: { dispose: string[]; create: Map<string, boolean> } = planDependencyWatchers(
            wanted,
            new Map<string, boolean>(Array.from(this.moduleFileDependencyWatchers,
                ([watchedPath, watcher]: [string, ModuleDependencyWatcher]): [string, boolean] => [watchedPath, watcher.isDirectory])),
            (watchedPath: string): boolean => !linkEntries.has(watchedPath) && fs.existsSync(watchedPath) && fs.statSync(watchedPath).isDirectory());
        for (const watchedPath of plan.dispose) {
            this.moduleFileDependencyWatchers.get(watchedPath)?.watcher.dispose();
            this.moduleFileDependencyWatchers.delete(watchedPath);
        }
        // Watch the newly tracked dependencies. The generator's own writes
        // into the output directory never schedule a regeneration (see
        // isModuleFileGeneratorArtifact): a recursive directory watcher that
        // covers the output directory would otherwise feed them back into
        // the generation.
        for (const [dependency, isDirectory] of plan.create) {
            // A per-file watcher (the base is the dependency's directory, so
            // directories outside the workspace are supported; its pattern
            // is the file name with glob metacharacters escaped, see
            // fileWatchPattern), or -- when
            // the entry is a DIRECTORY (a configured include directory
            // watched because some units have unknowable dependencies) --
            // a recursive watcher of its contents.
            const watcher: vscode.FileSystemWatcher = isDirectory
                ? vscode.workspace.createFileSystemWatcher(
                    new vscode.RelativePattern(vscode.Uri.file(dependency), "**/*"),
                    false /* ignoreCreateEvents */,
                    false /* ignoreChangeEvents */,
                    false /* ignoreDeleteEvents */)
                : vscode.workspace.createFileSystemWatcher(
                    new vscode.RelativePattern(vscode.Uri.file(path.dirname(dependency)), fileWatchPattern(path.basename(dependency))),
                    false /* ignoreCreateEvents */,
                    false /* ignoreChangeEvents */,
                    false /* ignoreDeleteEvents */);
            // Whose events these are: the client that created the watchers,
            // or -- once that was disposed -- the client that took them
            // over (see handOverModuleFileWatchers). Its decision about its
            // own writes applies, and a change is its to act on. (The cell,
            // not the client: the watchers must not keep a disposed client
            // alive.)
            const ownerCell: WatcherOwner<DefaultClient> = this.moduleFileWatcherOwner;
            const scheduleRegeneration: (uri?: vscode.Uri) => void = (uri?: vscode.Uri): void => {
                const owner: DefaultClient = ownerCell.current;
                if (uri !== undefined && owner.isModuleFileOwnWrite(uri.fsPath, isDirectory)) {
                    // The recursive watcher of a searched directory may
                    // cover the generation's own output directory (e.g. the
                    // directory of the interface sources, with an
                    // in-workspace output directory): the generation's own
                    // writes -- its module interface files, the compiler
                    // by-products, the metadata, the lock and staging
                    // directories -- must not schedule another run (units
                    // with unknowable dependencies recompile on every run,
                    // so this would be an endless compile/refresh loop).
                    // Every OTHER file under the output directory (e.g. a
                    // compilation input such as a macro-included header
                    // living there) still schedules one, and so does the
                    // replacement of a user-supplied module interface file
                    // an importer depends on. The decision uses the owner's
                    // CURRENT artifact set (moduleFileGeneratorArtifacts),
                    // not a snapshot taken when this watcher was created.
                    return;
                }
                if (owner.moduleFileGeneration === undefined) {
                    // No client of this folder generates at the moment: the
                    // successor was not created yet, or the language server
                    // was restarted by another folder's client. Remember the
                    // change until one does -- it cancels the assumption
                    // that nothing changed since the generation with the
                    // stopped language server (see
                    // moduleFileRegenerationPending).
                    DefaultClient.moduleFileRegenerationPending = true;
                    return;
                }
                owner.scheduleModuleFileRegeneration();
            };
            watcher.onDidCreate(scheduleRegeneration);
            watcher.onDidChange(scheduleRegeneration);
            watcher.onDidDelete(scheduleRegeneration);
            this.moduleFileDependencyWatchers.set(dependency, { watcher, isDirectory });
        }
        return stampsBeforeCompilation;
    }

    /**
     * Refresh the generator's artifact set (moduleFileGeneratorArtifacts)
     * for the given units: before a generation -- so the files the run is
     * about to write are recognized from their first event -- and after it
     * (from generateModuleInterfaceFiles) -- so the outputs the run adopted
     * or recorded are included. The keys are REAL paths: the events they are
     * compared with are resolved the same way (see isModuleFileGeneratorArtifact).
     * When the settings were superseded while the files were being read
     * (dispose clears moduleFileGeneration), the current set is left alone.
     */
    private async refreshModuleFileGeneratorArtifacts(generationSettings: ModuleFileGenerationSettings, interfaceFiles: string[]): Promise<void> {
        let artifactFiles: Set<string>;
        try {
            artifactFiles = await getGeneratorArtifactFiles(interfaceFiles, realPathOf(generationSettings.targetDir));
        } catch {
            // Best effort: without the set, only the metadata and the lock
            // artifacts are filtered.
            return;
        }
        if (this.moduleFileGeneration !== generationSettings) {
            return;
        }
        this.moduleFileGeneratorArtifacts.clear();
        for (const artifactFile of artifactFiles) {
            this.moduleFileGeneratorArtifacts.add(artifactFile);
        }
    }

    /**
     * Whether a change to the given file is one of the generator's own
     * writes into the module output directory (see isGeneratorArtifact): the
     * directory watchers ignore these, so the generation cannot feed on its
     * own output. Uses the client's current settings and artifact set.
     *
     * The event's path and the output directory are compared as REAL paths
     * (see realPathOf): the directory watchers are rooted at the paths the
     * units were discovered through, which is the real path when the
     * workspace was opened through a symbolic link, while the output
     * directory keeps the spelling of the workspace folder or of the search
     * path setting. In the spelling of one, the other's artifacts are not
     * recognized: every generated file would then schedule another
     * generation -- and with a unit that recompiles on every run, endlessly
     * so. A deleted file is resolved through its directory, so deletion
     * events are recognized as well.
     */
    private isModuleFileGeneratorArtifact(filePath: string): boolean {
        const generationSettings: ModuleFileGenerationSettings | undefined = this.moduleFileGeneration;
        if (!generationSettings) {
            return false;
        }
        return isGeneratorArtifact(realPathOf(filePath), realPathOf(generationSettings.targetDir), this.moduleFileGeneratorArtifacts);
    }

    /**
     * Whether the workspace module file watcher already covers the given
     * tracked dependency: it watches the module interface and header
     * extensions under the workspace root. The extension is compared with
     * its original case (VS Code's watcher matcher is case-sensitive on
     * case-sensitive filesystems, so a "Config.H" next to a lowercase ".h"
     * glob is not covered), and both the extension and the containment are
     * checked on the file's REAL path, with the platform's native path
     * semantics (path.relative compares case-insensitively on Windows and
     * case-sensitively on Linux, matching the filesystem).
     */
    private isModuleDependencyCoveredByWorkspaceWatcher(dependencyPath: string, watcherExcluded: boolean): boolean {
        const watchedExtensions: string[] = [...moduleInterfaceExtensions, ...headerFileExtensions];
        // The file system reports a change under the file's REAL path: an
        // in-workspace symbolic link "api.h" whose target is "api.inc"
        // raises its event for "api.inc", which the workspace watcher's
        // extension glob does not cover. The extension is therefore checked
        // on the real path, like the containment.
        const realPath: string = realPathOf(dependencyPath);
        const extension: string = path.extname(realPath);
        if (!watchedExtensions.some((watchedExtension: string) => watchedExtension === extension)) {
            return false;
        }
        // VS Code excludes "files.watcherExclude" paths from its recursive
        // watchers: such a file raises no event in the workspace watcher.
        return this.isPathInWorkspace(realPath) && !watcherExcluded;
    }

    /**
     * Whether the workspace module file watcher reports a change to a
     * symbolic link ENTRY itself (see updateModuleFileDependencyWatchers) --
     * unlike isModuleDependencyCoveredByWorkspaceWatcher, this is decided
     * by the link's own path, since the event of its replacement names the
     * link, not what it leads to: by the link's extension (a directory link
     * has none) and by its lexical containment in the workspace (VS Code's
     * watcher is rooted at the workspace folder, which a link outside it is
     * not reported from).
     */
    private isLinkEntryCoveredByWorkspaceWatcher(link: string, watcherExcluded: boolean): boolean {
        const watchedExtensions: string[] = [...moduleInterfaceExtensions, ...headerFileExtensions];
        if (!watchedExtensions.some((watchedExtension: string): boolean => watchedExtension === path.extname(link))) {
            return false;
        }
        return this.isDiscoveredInWorkspace(link) && !watcherExcluded;
    }

    /**
     * Whether VS Code excludes the given file from the RECURSIVE watchers of
     * the workspace folder (see WatcherExclusions). The patterns are matched
     * against the path an event is reported with -- the workspace folder's
     * spelling of the path, which differs from the real path this client
     * discovers its files through when the folder is a symbolic link -- and,
     * for a symbolic link itself, against the real path. A file that does
     * not exist (any more) is resolved through its nearest existing
     * directory (see realPathOf): a header behind "linked" -- an in-workspace
     * link to a directory outside the workspace named "excluded", say --
     * keeps its exclusion while it is missing, so it stays polled and its
     * restoration is noticed.
     */
    private isWatcherExcluded(filePath: string): boolean {
        const spellings: string[] = [filePath];
        const rootRealPath: string | undefined = this.rootRealPath;
        const rootFolderPath: string | undefined = this.rootFolder?.uri.fsPath;
        if (rootRealPath && rootFolderPath) {
            const relativePath: string = path.relative(rootRealPath, filePath);
            if (relativePath !== "" && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath)) {
                spellings.push(path.join(rootFolderPath, relativePath));
            }
        }
        spellings.push(realPathOf(filePath));
        return spellings.some((spelling: string): boolean => this.moduleFileWatcherExclusions.excludes(spelling));
    }

    /**
     * Track the files that no watcher can be relied on to report -- the ones
     * under a "files.watcherExclude" pattern. The exclusions apply to every
     * recursive watcher, and a per-file watcher does not report a path under
     * a pattern that was added while the window was open (verified with VS
     * Code 1.131); it does report paths under the patterns VS Code applied
     * at startup. So the files are polled for a change regardless; the
     * per-file watchers are kept as well, so that the regeneration starts
     * without waiting for the poll wherever they do report.
     *
     * Called BEFORE each generation, with the current set: nothing is
     * compiled yet, so the state of these files as it is now is what the
     * generation consumes. The poll continues from this snapshot, and the
     * generation compares against it once it is through
     * (checkPolledInputsAfterGeneration). A MISSING file stays part of the
     * set, with an undefined stamp: e.g. the path an unresolved include
     * resolves to once it exists, or a deleted header that may be restored.
     * Its appearance is a change.
     *
     * Returns the snapshot, for that comparison.
     */
    private updateModuleFilePolledInputs(polledInputs: ReadonlySet<string>): Map<string, FileStamp | undefined> {
        const snapshot: Map<string, FileStamp | undefined> = this.snapshotFileStamps(polledInputs);
        this.moduleFilePolledInputs = snapshot;
        this.updateModuleFilePollTimer();
        return snapshot;
    }

    /**
     * The poll's files after a generation (see
     * updateModuleFileDependencyWatchers): the observed set is the given
     * one, but a file that was observed before keeps the stamp later
     * changes are compared with -- the one the check after the generation
     * left (see checkPolledInputsAfterGeneration). A file observed from now
     * on starts from the state the generation consumed it in, when the run
     * recorded it (`recordedStamps`: a header the compiler found through a
     * path of its own), and from its state now otherwise: nothing looked at
     * it earlier. Returns the stamps.
     */
    private retainModuleFilePolledInputs(polledInputs: ReadonlySet<string>, recordedStamps: ReadonlyMap<string, FileStamp | undefined>): Map<string, FileStamp | undefined> {
        const snapshot: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
        for (const polledInput of polledInputs) {
            snapshot.set(polledInput, this.moduleFilePolledInputs.has(polledInput) ? this.moduleFilePolledInputs.get(polledInput)
                : recordedStamps.has(polledInput) ? recordedStamps.get(polledInput)
                : statFileStamp(polledInput));
        }
        this.moduleFilePolledInputs = snapshot;
        this.updateModuleFilePollTimer();
        return snapshot;
    }

    /**
     * The end of a generation's observation of the files that no watcher
     * reports: the state of these files now is compared with the one taken
     * before anything was compiled (see updateModuleFilePolledInputs). The
     * generation consumed the state a file had at its last look at the unit
     * that includes it -- not necessarily its state now: the file may have
     * been edited, or deleted, after that look (e.g. while the remaining
     * units were examined). No watcher reports such a file, and the poll
     * sees the change only if one of its intervals happens to cover it, so
     * replacing the snapshot silently could record the change without ever
     * acting on it: the module kept the old revision, and every later poll
     * compared against the new stamp. A file whose state differs therefore
     * requests a follow-up generation (see changedDuringGeneration), which
     * finds nothing left to do when the generation had already consumed the
     * change. An edit that TRIGGERED the generation does not request one: it
     * is in both snapshots.
     */
    private checkPolledInputsAfterGeneration(stampsBeforeCompilation: ReadonlyMap<string, FileStamp | undefined>): void {
        if (this.moduleFileGeneration === undefined) {
            // The client was disposed while the generation ran.
            return;
        }
        const snapshot: Map<string, FileStamp | undefined> = this.snapshotFileStamps(stampsBeforeCompilation.keys());
        const changed: string[] = changedDuringGeneration(stampsBeforeCompilation, snapshot);
        this.moduleFilePolledInputs = snapshot;
        if (changed.length > 0) {
            getOutputChannelLogger().appendLine(`a file that no watcher reports changed during the generation: ${changed.map((filePath: string): string => path.basename(filePath)).join(", ")}`);
            this.scheduleModuleFileRegeneration();
        }
    }

    /** Start or stop the poll: it runs while there is something to observe. */
    private updateModuleFilePollTimer(): void {
        // The module interface files of the output directory are observed as long as there are any: whether another window's generation replaced them (see pollModuleFileChanges).
        const outputsToObserve: boolean = this.moduleFileOutputsSeen !== undefined && this.moduleFileOutputsSeen.size > 0;
        const needed: boolean = this.moduleFilePolledInputs.size > 0 || DefaultClient.moduleFileOutputsLockedExternally.size > 0 || outputsToObserve;
        if (!needed) {
            this.stopModuleFilePolling();
        } else if (this.moduleFilePolledInputsTimer === undefined) {
            this.moduleFilePolledInputsTimer = setInterval(
                () => {
                    void this.pollModuleFileChanges().catch(logAndReturn.undefined);
                }, DefaultClient.moduleFilePolledInputsIntervalMs);
        }
    }

    private async pollModuleFileChanges(): Promise<void> {
        // The files that no watcher reports.
        const snapshot: Map<string, FileStamp | undefined> = this.snapshotFileStamps(this.moduleFilePolledInputs.keys());
        const changed: string[] = changedFileStamps(this.moduleFilePolledInputs, snapshot);
        this.moduleFilePolledInputs = snapshot;
        if (changed.length > 0) {
            getOutputChannelLogger().appendLine(`a file that no watcher reports changed: ${changed.map((filePath: string): string => path.basename(filePath)).join(", ")}`);
            this.scheduleModuleFileRegeneration();
        }
        // The module interface files this client's generations produced,
        // and the metadata, as they were after the last of them (see
        // moduleFilesReplacedSinceLastLook). While this client is idle,
        // another window's generation may replace them: their events are
        // no announcement of it, since everything about a generator artifact
        // is filtered as this host's own write -- and no generation runs
        // whose end would notice. So they are compared with their state
        // after the last generation, which holds this host's confirmed
        // writes: only what changed since is seen. (Not while a generation
        // of this client is in flight: its own writes are no replacement,
        // and its end takes the next state.)
        const generationSettings: ModuleFileGenerationSettings | undefined = this.moduleFileGeneration;
        if (generationSettings !== undefined && this.moduleFileOutputsSeen !== undefined && this.moduleFileOutputsSeen.size > 0
            && !DefaultClient.moduleFileGenerationRunning) {
            const replaced: string[] = this.moduleFilesReplaced(this.moduleFileOutputsSeen, await this.snapshotModuleFiles(generationSettings.targetDir));
            const metadataSeenBefore: FileStamp | undefined = this.moduleFileMetadataSeen;
            const metadataReplaced: boolean = metadataSeenBefore !== undefined
                && !sameFileStamp(metadataSeenBefore, statFileStamp(path.join(generationSettings.targetDir, metadataFileName)));
            if (replaced.length > 0 || metadataReplaced) {
                getOutputChannelLogger().appendLine(`module interface files were replaced by another generation while no generation was running: ${replaced.map((file: string): string => path.basename(file)).join(", ")}${metadataReplaced ? `${replaced.length > 0 ? " and the" : "the"} generation metadata` : ""}`);
                this.scheduleModuleFileRegeneration();
            }
        }
        // The outputs held by another process: one that can be written
        // again no longer holds back the language server stop.
        const released: string[] = [];
        for (const output of DefaultClient.moduleFileOutputsLockedExternally.keys()) {
            if (!await isFileInUse(output)) {
                released.push(output);
            }
        }
        if (released.length > 0) {
            for (const output of released) {
                DefaultClient.moduleFileOutputsLockedExternally.delete(output);
            }
            getOutputChannelLogger().appendLine(`a module interface file that another process kept open can be replaced again: ${released.map((output: string): string => path.basename(output)).join(", ")}`);
            this.scheduleModuleFileRegeneration();
        }
    }

    /** The stamps of the given files; a missing one stays in the snapshot with an undefined stamp. */
    private snapshotFileStamps(filePaths: Iterable<string>): Map<string, FileStamp | undefined> {
        const snapshot: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
        for (const filePath of filePaths) {
            snapshot.set(filePath, statFileStamp(filePath));
        }
        return snapshot;
    }

    private stopModuleFilePolling(): void {
        if (this.moduleFilePolledInputsTimer !== undefined) {
            clearInterval(this.moduleFilePolledInputsTimer);
            this.moduleFilePolledInputsTimer = undefined;
        }
    }

    /**
     * Whether the given path is inside this client's workspace folder, using
     * the platform's native path semantics (path.relative compares
     * case-insensitively on Windows and case-sensitively on Linux, matching
     * the filesystem). The containment is checked through the file's REAL
     * path (see realPathOf): a path inside the workspace folder that reaches
     * through a symbolic LINK to a directory outside it ("linked/api.h",
     * with "linked" a link) is lexically inside the workspace, but VS
     * Code's recursive workspace watcher does not follow directory
     * symlinks, so the file it denotes is NOT covered -- the caller must
     * watch (or poll) it individually.
     */
    private isPathInWorkspace(filePath: string): boolean {
        const rootRealPath: string | undefined = this.rootRealPath;
        if (!rootRealPath) {
            return false;
        }
        const relativePath: string = path.relative(path.resolve(rootRealPath), path.resolve(realPathOf(filePath)));
        return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
    }

    /**
     * Whether the given path lies inside this client's workspace folder as
     * the file search reports it -- LEXICALLY, symbolic links not resolved.
     * This decides which workspace a discovered file belongs to (whose
     * client retains a deleted unit, see updateModuleFileDependencyWatchers),
     * independently of whether the workspace watcher covers it (see
     * isPathInWorkspace): a unit behind an in-workspace directory link to a
     * directory outside the workspace is this workspace's unit, although
     * its real path lies elsewhere.
     */
    private isDiscoveredInWorkspace(filePath: string): boolean {
        const rootRealPath: string | undefined = this.rootRealPath;
        if (!rootRealPath) {
            return false;
        }
        const relativePath: string = path.relative(path.resolve(rootRealPath), path.resolve(filePath));
        return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
    }

    /**
     * The module interface file generation bakes the effective C++ standard
     * of the selected configuration into the generated files. When the
     * configuration (or its selection) changes and the effective standard
     * differs from the one the last generation used, schedule another
     * generation.
     */
    private checkModuleFileGenerationStandard(): void {
        if (!this.moduleFileGeneration) {
            return;
        }
        if (!this.moduleFileGenerationStarted) {
            // No generation has been started yet: the startup generation is
            // already scheduled (debounced) -- nothing to do. (Whether a
            // generation has run is tracked separately from the standard it
            // used, because the effective standard itself is optional.)
            return;
        }
        const effectiveStandard: string | undefined = this.getEffectiveCppStandard();
        if (effectiveStandard !== this.moduleFileGenerationStandard) {
            this.scheduleModuleFileRegeneration();
        }
    }

    /**
     * The C++ standard of the active c_cpp_properties.json configuration,
     * falling back to the C_Cpp.default.cppStandard setting. Returns
     * undefined when neither is set.
     */
    private getEffectiveCppStandard(): string | undefined {
        const currentConfig: configs.Configuration | undefined = this.innerConfiguration?.CurrentConfiguration;
        if (currentConfig?.cppStandard && currentConfig.cppStandard !== "${default}") {
            return currentConfig.cppStandard;
        }
        return new CppSettings(this.RootUri).defaultCppStandard;
    }

    /**
     * After new module interface files were generated (or orphaned files
     * were removed), ask the language server to re-evaluate the
     * configurations of the open documents so that importers pick up the
     * changes.
     */
    private async refreshIntelliSenseAfterModuleFileGeneration(generationSettings: ModuleFileGenerationSettings | undefined,
        changedCount: number, outputsChangedExternally: boolean): Promise<void> {
        if (!generationSettings || (changedCount === 0 && !outputsChangedExternally)) {
            return;
        }
        // The extension's hover provider caches the last hover content for
        // Copilot re-invocations at the same document/position: the cached
        // content predates the restarted parses, so it must be discarded
        // before the restart -- otherwise an unchanged importer keeps
        // showing the old signature after its module changed.
        this.hoverProvider?.invalidateCachedContent();
        // The Copilot summary of that hover is cached the same way, and for
        // the same reason: when a generation resolves a missing import
        // without recreating the clients, the importer document and the
        // position are unchanged, and the next hover there would be shown
        // the summary made before the import resolved.
        this.copilotHoverProvider?.reset();
        // Explicitly restart IntelliSense for the open C++ documents served
        // by the language server: re-sending unchanged configurations does
        // not reliably re-parse an already-open document, so importers
        // would keep their missing-module diagnostics and unresolved hovers
        // after the module interface files appeared (or disappeared). The
        // module search directory belongs to the SHARED language server,
        // so importers in any workspace folder (or a loose open file)
        // consume the generated modules: every open C++ document is
        // refreshed, not just the generating folder's.
        const documents: vscode.TextDocument[] = vscode.workspace.textDocuments.filter(
            (document: vscode.TextDocument): boolean => util.isCpp(document));
        await Promise.all(documents.map((document: vscode.TextDocument) => this.restartIntelliSenseForFile(document)));
    }

    /**
     * handle notifications coming from the language server
     */

    public addFileAssociations(fileAssociations: string, languageId: string): void {
        const settings: OtherSettings = new OtherSettings();
        const assocs: any = settings.filesAssociations;

        let foundNewAssociation: boolean = false;
        const filesAndPaths: string[] = fileAssociations.split(";");
        for (let i: number = 0; i < filesAndPaths.length; ++i) {
            const fileAndPath: string[] = filesAndPaths[i].split("@");
            // Skip empty or malformed
            if (fileAndPath.length === 2) {
                const file: string = fileAndPath[0];
                const filePath: string = fileAndPath[1];
                if ((file in assocs) || (("**/" + file) in assocs)) {
                    continue; // File already has an association.
                }
                const j: number = file.lastIndexOf('.');
                if (j !== -1) {
                    const ext: string = file.substring(j);
                    if ((("*" + ext) in assocs) || (("**/*" + ext) in assocs)) {
                        continue; // Extension already has an association.
                    }
                }
                let foundGlobMatch: boolean = false;
                for (const assoc in assocs) {
                    const matcher = new minimatch.Minimatch(assoc);
                    if (matcher.match(filePath)) {
                        foundGlobMatch = true;
                        break; // Assoc matched a glob pattern.
                    }
                }
                if (foundGlobMatch) {
                    continue;
                }
                assocs[file] = languageId;
                foundNewAssociation = true;
            }
        }
        if (foundNewAssociation) {
            settings.filesAssociations = assocs;
        }
    }

    private excessiveFilesWarningShown: boolean = false;
    private async logTelemetry(notificationBody: TelemetryPayload): Promise<void> {
        if (notificationBody.event === "includeSquiggles" && this.configurationProvider && notificationBody.properties) {
            notificationBody.properties["providerId"] = this.configurationProvider;
        }

        const showExcessiveFilesWarning = new PersistentWorkspaceState<boolean>('CPP.showExcessiveFilesWarning', true);
        if (!this.excessiveFilesWarningShown && showExcessiveFilesWarning.Value && notificationBody.event === 'ParsingStats') {
            const filesDiscovered = notificationBody.metrics?.filesDiscovered ?? 0;
            const parsableFiles = notificationBody.metrics?.parsableFiles ?? 0;
            if (filesDiscovered > 250000 || parsableFiles > 100000) {
                // According to telemetry, less than 3% of workspaces have this many files so it seems like a reasonable threshold.

                const message = localize(
                    "parsing.stats.large.project",
                    'Enumerated {0} files with {1} C/C++ source files detected. You may want to consider excluding some files for better performance.',
                    filesDiscovered,
                    parsableFiles);
                const learnMore = localize('learn.more', 'Learn More');
                const dontShowAgain = localize('dont.show.again', 'Don\'t Show Again');

                // We only want to show this once per session.
                this.excessiveFilesWarningShown = true;
                const response = await vscode.window.showInformationMessage(message, learnMore, dontShowAgain);

                if (response === dontShowAgain) {
                    showExcessiveFilesWarning.Value = false;
                } else if (response === learnMore) {
                    void vscode.commands.executeCommand('vscode.open', vscode.Uri.parse('https://go.microsoft.com/fwlink/?linkid=2333292'));
                }
            }
        }
        telemetry.logLanguageServerEvent(notificationBody.event, notificationBody.properties, notificationBody.metrics);
    }

    private async updateStatus(notificationBody: ReportStatusNotificationBody): Promise<void> {
        const message: string = notificationBody.status;
        util.setProgress(util.getProgressExecutableSuccess());
        const testHook: TestHook = getTestHook();
        if (message.startsWith("C_Cpp: ")) {
            if (message.endsWith("Idle")) {
                const status: IntelliSenseStatus = { status: Status.Idle };
                testHook.updateStatus(status);
            } else if (message.endsWith("Parsing")) {
                this.model.isParsingWorkspace.Value = true;
                this.model.isInitializingWorkspace.Value = false;
                this.model.isIndexingWorkspace.Value = false;
                const status: IntelliSenseStatus = { status: Status.TagParsingBegun };
                testHook.updateStatus(status);
            } else if (message.endsWith("Initializing")) {
                this.model.isInitializingWorkspace.Value = true;
                this.model.isIndexingWorkspace.Value = false;
                this.model.isParsingWorkspace.Value = false;
            } else if (message.endsWith("Indexing")) {
                this.model.isIndexingWorkspace.Value = true;
                this.model.isInitializingWorkspace.Value = false;
                this.model.isParsingWorkspace.Value = false;
            } else if (message.endsWith("Failed")) {
                this.model.isInitializingWorkspace.Value = false;
                this.model.isIndexingWorkspace.Value = false;
                this.model.isParsingWorkspace.Value = false;
                this.model.isParsingFiles.Value = false;
            } else if (message.endsWith("files")) {
                this.model.isParsingFiles.Value = true;
            } else if (message.endsWith("IntelliSense")) {
                timeStamp = Date.now();
                this.model.isUpdatingIntelliSense.Value = true;
                const status: IntelliSenseStatus = { status: Status.IntelliSenseCompiling };
                testHook.updateStatus(status);
            } else if (message.endsWith("IntelliSense done")) {
                getOutputChannelLogger().appendLineAtLevel(6, localize("update.intellisense.time", "Update IntelliSense time (sec): {0}", (Date.now() - timeStamp) / 1000));
                this.model.isUpdatingIntelliSense.Value = false;
                const status: IntelliSenseStatus = { status: Status.IntelliSenseReady };
                testHook.updateStatus(status);
            } else if (message.endsWith("Parsing done")) { // Tag Parser Ready
                this.model.isParsingWorkspace.Value = false;
                const status: IntelliSenseStatus = { status: Status.TagParsingDone };
                testHook.updateStatus(status);
                util.setProgress(util.getProgressParseRootSuccess());
            } else if (message.endsWith("files done")) {
                this.model.isParsingFiles.Value = false;
            } else if (message.endsWith("Analysis")) {
                this.model.isRunningCodeAnalysis.Value = true;
                this.model.codeAnalysisTotal.Value = 1;
                this.model.codeAnalysisProcessed.Value = 0;
            } else if (message.endsWith("Analysis done")) {
                this.model.isRunningCodeAnalysis.Value = false;
            } else if (message.includes("Squiggles Finished - File name:")) {
                const index: number = message.lastIndexOf(":");
                const name: string = message.substring(index + 2);
                const status: IntelliSenseStatus = { status: Status.IntelliSenseReady, filename: name };
                testHook.updateStatus(status);
            } else if (message.endsWith("No Squiggles")) {
                util.setIntelliSenseProgress(util.getProgressIntelliSenseNoSquiggles());
            }
        } else if (message.includes("/")) {
            this.lastInvokedLspMessage = message;
        }

        this.resolvePendingTagParsingCallsIfReady();
    }

    private updateTagParseStatus(tagParseStatus: TagParseStatus): void {
        this.model.parsingWorkspaceStatus.Value = getLocalizedString(tagParseStatus.localizeStringParams);
        this.model.isParsingWorkspacePaused.Value = tagParseStatus.isPaused;
    }

    private updateInactiveRegions(uriString: string, inactiveRegions: InactiveRegion[], startNewSet: boolean, isCompletePass: boolean): void {
        const client: Client = clients.getClientFor(vscode.Uri.parse(uriString));
        if (!(client instanceof DefaultClient) || (!startNewSet && inactiveRegions.length === 0 && !isCompletePass)) {
            return;
        }
        client.inactiveRegions.update(uriString, inactiveRegions, startNewSet, isCompletePass);

        const settings: CppSettings = new CppSettings(client.RootUri);
        client.updateInactiveRegionDecorations(uriString, inactiveRegions, startNewSet, settings);

        const activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (isCompletePass && activeEditor?.document.uri.toString() === uriString) {
            void client.tryApplyInactiveRegionFolding(activeEditor).catch(logAndReturn.undefined);
        }
    }

    private updateInactiveRegionDecorations(uriString: string, inactiveRegions: readonly InactiveRegion[],
        startNewSet: boolean, settings: CppSettings): void {
        const dimInactiveRegions: boolean = settings.dimInactiveRegions;
        let currentSet: DecorationRangesPair | undefined = this.inactiveRegionsDecorations.get(uriString);
        if (startNewSet || !dimInactiveRegions) {
            if (currentSet) {
                currentSet.decoration.dispose();
                this.inactiveRegionsDecorations.delete(uriString);
            }
            currentSet = undefined;
        }
        if (dimInactiveRegions) {
            if (currentSet === undefined) {
                const opacity: number | undefined = settings.inactiveRegionOpacity;
                currentSet = {
                    decoration: vscode.window.createTextEditorDecorationType({
                        opacity: (opacity === undefined) ? "0.55" : opacity.toString(),
                        backgroundColor: settings.inactiveRegionBackgroundColor,
                        color: settings.inactiveRegionForegroundColor,
                        rangeBehavior: vscode.DecorationRangeBehavior.OpenOpen
                    }),
                    ranges: []
                };
                this.inactiveRegionsDecorations.set(uriString, currentSet);
            }

            Array.prototype.push.apply(currentSet.ranges, inactiveRegions.map(element =>
                new vscode.Range(element.startLine, element.startColumn, element.endLine, element.endColumn)));

            // Apply the decorations to all *visible* text editors
            const editors: vscode.TextEditor[] = vscode.window.visibleTextEditors.filter(e => e.document.uri.toString() === uriString);
            for (const e of editors) {
                e.setDecorations(currentSet.decoration, currentSet.ranges);
            }
        }
    }

    private refreshInactiveRegionDecorations(): void {
        const settings: CppSettings = new CppSettings(this.RootUri);
        if (!settings.dimInactiveRegions) {
            this.inactiveRegionsDecorations.forEach(currentSet => currentSet.decoration.dispose());
            this.inactiveRegionsDecorations.clear();
            return;
        }

        this.inactiveRegions.forEach((inactiveRegions, uriString) =>
            this.updateInactiveRegionDecorations(uriString, inactiveRegions, true, settings));
    }

    public foldAllInactiveRegions(): Promise<void> {
        return this.applyInactiveRegionFolding('fold');
    }

    public unfoldAllInactiveRegions(): Promise<void> {
        return this.applyInactiveRegionFolding('unfold');
    }

    private async applyInactiveRegionFolding(operation: InactiveRegionFoldingOperation): Promise<void> {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (!editor || !util.isCpp(editor.document)) {
            return;
        }

        this.pendingInactiveRegionFoldingOperations.set(editor, operation);
        await this.tryApplyInactiveRegionFolding(editor);
    }

    private async tryApplyInactiveRegionFolding(editor: vscode.TextEditor): Promise<void> {
        if (vscode.window.activeTextEditor !== editor || !util.isCpp(editor.document)) {
            return;
        }

        const uri: string = editor.document.uri.toString();
        const inactiveRegions: readonly InactiveRegion[] | undefined = this.inactiveRegions.getComplete(uri);
        if (inactiveRegions === undefined) {
            return;
        }

        const settings: CppSettings = new CppSettings(editor.document.uri);
        const autoFold: boolean = settings.autoFoldInactiveRegions && !DefaultClient.autoFoldedEditors.has(editor);
        const pendingOperation: InactiveRegionFoldingOperation | undefined =
            this.pendingInactiveRegionFoldingOperations.get(editor);
        const operation: InactiveRegionFoldingOperation | undefined = pendingOperation ?? (autoFold ? 'fold' : undefined);
        if (operation === undefined) {
            return;
        }

        this.pendingInactiveRegionFoldingOperations.delete(editor);

        if (autoFold) {
            DefaultClient.autoFoldedEditors.add(editor);
        }

        const selectionLines: number[] = getInactiveRegionStartLines(inactiveRegions);
        if (selectionLines.length === 0) {
            return;
        }

        try {
            await this.languageClient.refreshFoldingRanges(editor.document);
            await vscode.commands.executeCommand(`editor.${operation}`, {
                selectionLines,
                direction: 'down'
            });
        } catch (error) {
            if (autoFold) {
                DefaultClient.autoFoldedEditors.delete(editor);
            }
            if (pendingOperation) {
                this.pendingInactiveRegionFoldingOperations.set(editor, pendingOperation);
            }
            throw error;
        }
    }

    public logIntelliSenseSetupTime(notification: IntelliSenseSetup): void {
        clients.timeTelemetryCollector.setSetupTime(vscode.Uri.parse(notification.uri));
    }

    private compileCommandsPaths: string[] = [];
    private async promptCompileCommands(params: CompileCommandsPaths): Promise<void> {
        if (!params.workspaceFolderUri) {
            return;
        }
        const potentialClient: Client = clients.getClientFor(vscode.Uri.file(params.workspaceFolderUri));
        const client: DefaultClient = potentialClient as DefaultClient;
        if (!client) {
            return;
        }
        if (client.configStateReceived.compileCommands) {
            return;
        }

        client.compileCommandsPaths = params.paths;
        client.configStateReceived.compileCommands = true;
        await client.handleConfigStatus("compileCommands");
    }

    public async handleConfigStatus(sender?: string): Promise<void> {
        if (!this.configStateReceived.timeout
            && (!this.configStateReceived.compilers || !this.configStateReceived.compileCommands || !this.configStateReceived.configProviders)) {
            return; // Wait till the config state is recevied or timed out.
        }

        const rootFolder: vscode.WorkspaceFolder | undefined = this.RootFolder;
        const settings: CppSettings = new CppSettings(this.RootUri);
        const configProviderNotSet: boolean = !settings.defaultConfigurationProvider && !this.configuration.CurrentConfiguration?.configurationProvider &&
            !this.configuration.CurrentConfiguration?.configurationProviderInCppPropertiesJson;
        const configProviderNotSetAndNoCache: boolean = configProviderNotSet && this.lastCustomBrowseConfigurationProviderId?.Value === undefined;
        const compileCommandsNotSet: boolean = !settings.defaultCompileCommands && !this.configuration.CurrentConfiguration?.compileCommands && !this.configuration.CurrentConfiguration?.compileCommandsInCppPropertiesJson;

        // Handle config providers
        const provider: CustomConfigurationProvider1 | undefined =
            !this.configStateReceived.configProviders ? undefined :
                this.configStateReceived.configProviders.length === 0 ? undefined : this.configStateReceived.configProviders[0];
        let showConfigStatus: boolean = false;
        if (rootFolder && configProviderNotSetAndNoCache && provider && (sender === "configProviders")) {
            const ask: PersistentFolderState<boolean> = new PersistentFolderState<boolean>("Client.registerProvider", true, rootFolder);
            showConfigStatus = ask.Value;
        }

        // Handle compile commands
        if (rootFolder && configProviderNotSetAndNoCache && !this.configStateReceived.configProviders &&
            compileCommandsNotSet && this.compileCommandsPaths.length > 0 && (sender === "compileCommands")) {
            const ask: PersistentFolderState<boolean> = new PersistentFolderState<boolean>("CPP.showCompileCommandsSelection", true, rootFolder);
            showConfigStatus = ask.Value;
        }

        const compilerPathNotSet: boolean = settings.defaultCompilerPath === null && this.configuration.CurrentConfiguration?.compilerPath === undefined && this.configuration.CurrentConfiguration?.compilerPathInCppPropertiesJson === undefined;
        const configurationNotSet: boolean = configProviderNotSetAndNoCache && compileCommandsNotSet && compilerPathNotSet;

        showConfigStatus = showConfigStatus || (configurationNotSet &&
            !!compilerDefaults && !compilerDefaults.trustedCompilerFound && trustedCompilerPaths && (trustedCompilerPaths.length !== 1 || trustedCompilerPaths[0] !== ""));

        const configProviderType: ConfigurationType = this.configuration.ConfigProviderAutoSelected ? ConfigurationType.AutoConfigProvider : ConfigurationType.ConfigProvider;
        const compilerType: ConfigurationType = this.configuration.CurrentConfiguration?.compilerPathIsExplicit ? ConfigurationType.CompilerPath : ConfigurationType.AutoCompilerPath;
        const configType: ConfigurationType =
            !configProviderNotSet ? configProviderType :
                !compileCommandsNotSet ? ConfigurationType.CompileCommands :
                    !compilerPathNotSet ? compilerType :
                        ConfigurationType.NotConfigured;

        this.showConfigureIntelliSenseButton = showConfigStatus;
        return ui.ShowConfigureIntelliSenseButton(showConfigStatus, this, configType, "handleConfig");
    }

    /**
     * requests to the language server
     */
    public async requestSwitchHeaderSource(rootUri: vscode.Uri, fileName: string, token: vscode.CancellationToken): Promise<string> {
        const params: SwitchHeaderSourceParams = {
            switchHeaderSourceFileName: fileName,
            workspaceFolderUri: rootUri.toString()
        };
        // Don't use withLspCancellationHandling() or withCancellation() here. If the switch target is already known,
        // the caller should still be able to use it even if the progress notification was just cancelled.
        try {
            return await this.languageClient.sendRequest(SwitchHeaderSourceRequest, params, token);
        } catch (e: any) {
            if (e instanceof ResponseError && (e.code === RequestCancelled || e.code === ServerCancelled)) {
                throw new vscode.CancellationError();
            }
            throw e;
        }
    }

    public async getTranslationUnitSourceCandidates(uri: vscode.Uri, token: vscode.CancellationToken): Promise<GetTranslationUnitSourceCandidatesResult> {
        const params: TextDocumentIdentifier = { uri: uri.toString() };
        await withCancellation(this.ready, token);
        return DefaultClient.withLspCancellationHandling(
            () => this.languageClient.sendRequest(GetTranslationUnitSourceCandidatesRequest, params, token), token);
    }

    public async selectTranslationUnit(uri: vscode.Uri, translationUnit: string): Promise<void> {
        const params: SelectTranslationUnitParams = { uri: uri.toString(), translationUnit };
        await this.ready;
        return this.languageClient.sendNotification(SelectTranslationUnitNotification, params).catch(logAndReturn.undefined);
    }

    public async requestCompiler(newCompilerPath?: string): Promise<configs.CompilerDefaults> {
        const params: QueryDefaultCompilerParams = {
            newTrustedCompilerPath: newCompilerPath ?? ""
        };
        const results: configs.CompilerDefaults = await this.languageClient.sendRequest(QueryCompilerDefaultsRequest, params);
        void SessionState.scanForCompilersDone.set(true);
        void SessionState.scanForCompilersEmpty.set(results.knownCompilers === undefined || !results.knownCompilers.length);
        void SessionState.trustedCompilerFound.set(results.trustedCompilerFound);
        return results;
    }

    public updateActiveDocumentTextOptions(): void {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (editor && util.isCpp(editor.document)) {
            void SessionState.buildAndDebugIsSourceFile.set(util.isCppOrCFile(editor.document.uri, editor.document.languageId));
            void SessionState.buildAndDebugIsFolderOpen.set(util.isFolderOpen(editor.document.uri));
            // If using vcFormat, check for a ".editorconfig" file, and apply those text options to the active document.
            const settings: CppSettings = new CppSettings(editor.document.uri);
            if (settings.useVcFormat(editor.document)) {
                const editorConfigSettings: any = getEditorConfigSettings(editor.document.uri.fsPath);
                if (editorConfigSettings.indent_style === "tab") {
                    editor.options.insertSpaces = false;
                } else if (editorConfigSettings.indent_style === "space") {
                    editor.options.insertSpaces = true;
                }
                if (editorConfigSettings.indent_size !== undefined) {
                    if (editorConfigSettings.indent_size === "tab") {
                        editor.options.indentSize = "tabSize";
                    } else {
                        editor.options.indentSize = editorConfigSettings.indent_size;
                        editor.options.tabSize = editorConfigSettings.indent_size;
                    }
                }
                if (editorConfigSettings.tab_width !== undefined) {
                    editor.options.tabSize = editorConfigSettings.tab_width;
                }
                if (editorConfigSettings.end_of_line !== undefined) {
                    void editor.edit((edit) => {
                        edit.setEndOfLine(editorConfigSettings.end_of_line === "lf" ? vscode.EndOfLine.LF : vscode.EndOfLine.CRLF);
                    }).then(undefined, logAndReturn.undefined);
                }
            }
        } else {
            void SessionState.buildAndDebugIsSourceFile.set(false);
        }
    }

    /**
     * notifications to the language server
     */
    public async didChangeActiveEditor(editor?: vscode.TextEditor): Promise<void> {
        // For now, we ignore deactivation events.
        // VS will refresh IntelliSense on activation, as a catch-all for file changes in
        // other applications. But VS Code will deactivate the document when focus is moved
        // to another control, such as the Output window. So, to avoid costly updates, we
        // only trigger that update when focus moves from one C++ document to another.
        // Fortunately, VS Code generates file-change notifications for all files
        // in the workspace, so we should trigger appropriate updates for most changes
        // made in other applications.
        if (!editor || !util.isCpp(editor.document)) {
            return;
        }

        void this.tryApplyInactiveRegionFolding(editor).catch(logAndReturn.undefined);
        this.updateActiveDocumentTextOptions();

        const params: DidChangeActiveEditorParams = {
            uri: editor?.document?.uri.toString(),
            selection: editor ? makeLspRange(editor.selection) : undefined
        };

        return this.languageClient.sendNotification(DidChangeActiveEditorNotification, params).catch(logAndReturn.undefined);
    }

    /**
     * send notifications to the language server to restart IntelliSense for the selected file.
     */
    public async restartIntelliSenseForFile(document: vscode.TextDocument): Promise<void> {
        const code2ProtocolConverter = await this.languageClient.getCode2ProtocolConverter();
        return this.languageClient.sendNotification(RestartIntelliSenseForFileNotification, code2ProtocolConverter.asTextDocumentIdentifier(document)).catch(logAndReturn.undefined);
    }

    /**
     * enable UI updates from this client and resume tag parsing on the server.
     */
    public activate(): void {
        this.model.activate();
        void this.resumeParsing().catch(logAndReturn.undefined);
    }

    public async selectionChanged(selection: Range): Promise<void> {
        return this.languageClient.sendNotification(DidChangeTextEditorSelectionNotification, selection);
    }

    public async resetDatabase(): Promise<void> {
        return this.languageClient.sendNotification(ResetDatabaseNotification);
    }

    /**
     * disable UI updates from this client and pause tag parsing on the server.
     */
    public deactivate(): void {
        this.model.deactivate();
    }

    public async pauseParsing(): Promise<void> {
        return this.languageClient.sendNotification(PauseParsingNotification);
    }

    public async resumeParsing(): Promise<void> {
        return this.languageClient.sendNotification(ResumeParsingNotification);
    }

    public async PauseCodeAnalysis(): Promise<void> {
        this.model.isCodeAnalysisPaused.Value = true;
        return this.languageClient.sendNotification(PauseCodeAnalysisNotification);
    }

    public async ResumeCodeAnalysis(): Promise<void> {
        this.model.isCodeAnalysisPaused.Value = false;
        return this.languageClient.sendNotification(ResumeCodeAnalysisNotification);
    }

    public async CancelCodeAnalysis(): Promise<void> {
        return this.languageClient.sendNotification(CancelCodeAnalysisNotification);
    }

    private updateCodeAnalysisProcessed(processed: number): void {
        this.model.codeAnalysisProcessed.Value = processed;
    }

    private updateCodeAnalysisTotal(total: number): void {
        this.model.codeAnalysisTotal.Value = total;
    }

    private async insertDoxygenComment(result: GenerateDoxygenCommentResult): Promise<void> {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        const currentFileVersion: number | undefined = openFileVersions.get(editor.document.uri.toString());
        // Insert the comment only if the cursor has not moved
        if (result.fileVersion === currentFileVersion &&
            result.initPosition.line === editor.selection.start.line &&
            result.initPosition.character === editor.selection.start.character &&
            result.contents.length > 1) {
            const workspaceEdit: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
            const edits: vscode.TextEdit[] = [];
            const maxColumn: number = 99999999;
            const newRange: vscode.Range = new vscode.Range(editor.selection.start.line, 0, editor.selection.end.line, maxColumn);
            edits.push(new vscode.TextEdit(newRange, result.contents));
            workspaceEdit.set(editor.document.uri, edits);
            await vscode.workspace.applyEdit(workspaceEdit);

            // Set the cursor position after @brief
            const newPosition: vscode.Position = new vscode.Position(result.finalCursorPosition.line, result.finalCursorPosition.character);
            const newSelection: vscode.Selection = new vscode.Selection(newPosition, newPosition);
            editor.selection = newSelection;
        }
    }

    private doneInitialCustomBrowseConfigurationCheck: boolean = false;

    private async onConfigurationsChanged(cppProperties: configs.CppProperties): Promise<void> {
        if (!cppProperties.Configurations) {
            return;
        }
        // The effective C++ standard of the module file generation may have
        // changed with the configurations: re-schedule the generation when
        // it did.
        this.checkModuleFileGenerationStandard();
        const configurations: configs.Configuration[] = cppProperties.Configurations;
        const params: CppPropertiesParams = {
            configurations: [],
            currentConfiguration: this.configuration.CurrentConfigurationIndex,
            workspaceFolderUri: this.RootUri?.toString(),
            isReady: true
        };
        const settings: CppSettings = new CppSettings(this.RootUri);
        // Clone each entry, as we make modifications before sending it, and don't
        // want to add those modifications to the original objects.
        configurations.forEach((c) => {
            const modifiedConfig: configs.Configuration = deepCopy(c);
            // Separate compiler path and args before sending to language client
            const compilerPathAndArgs: util.CompilerPathAndArgs =
                util.extractCompilerPathAndArgs(!!settings.legacyCompilerArgsBehavior, c.compilerPath, c.compilerArgs);
            modifiedConfig.compilerPath = compilerPathAndArgs.compilerPath;
            if (settings.legacyCompilerArgsBehavior) {
                modifiedConfig.compilerArgsLegacy = compilerPathAndArgs.allCompilerArgs;
                modifiedConfig.compilerArgs = undefined;
            } else {
                modifiedConfig.compilerArgs = compilerPathAndArgs.allCompilerArgs;
            }

            params.configurations.push(modifiedConfig);
        });

        await this.languageClient.sendNotification(ChangeCppPropertiesNotification, params);
        if (!!this.lastCustomBrowseConfigurationProviderId && !!this.lastCustomBrowseConfiguration && !!this.lastCustomBrowseConfigurationProviderVersion) {
            if (!this.doneInitialCustomBrowseConfigurationCheck) {
                // Send the last custom browse configuration we received from this provider.
                // This ensures we don't start tag parsing without it, and undo'ing work we have to re-do when the (likely same) browse config arrives
                // Should only execute on launch, for the initial delivery of configurations
                if (this.lastCustomBrowseConfiguration.Value) {
                    this.sendCustomBrowseConfiguration(this.lastCustomBrowseConfiguration.Value, this.lastCustomBrowseConfigurationProviderId.Value, this.lastCustomBrowseConfigurationProviderVersion.Value);
                    params.isReady = false;
                }
                this.doneInitialCustomBrowseConfigurationCheck = true;
            }
        }
        const configName: string | undefined = configurations[params.currentConfiguration].name ?? "";
        this.model.activeConfigName.setValueIfActive(configName);
        const newProvider: string | undefined = this.configuration.CurrentConfigurationProvider;
        const previousProvider: string | undefined = this.configurationProvider;
        let updateCustomConfigs: boolean = false;
        if (!isSameProviderExtensionId(previousProvider, newProvider)) {
            this.configurationProvider = newProvider;
            updateCustomConfigs = true;
        }
        if (newProvider !== undefined) {
            const newMergeConfigurations: boolean = this.configuration.CurrentMergeConfigurations;
            if (this.mergeConfigurations !== newMergeConfigurations) {
                this.mergeConfigurations = newMergeConfigurations;
                updateCustomConfigs = true;
            }
            if (newMergeConfigurations) {
                const newIncludePath: string[] | undefined = this.configuration.CurrentIncludePath;
                if (!util.equals(this.includePath, newIncludePath)) {
                    this.includePath = newIncludePath;
                    updateCustomConfigs = true;
                }
                const newDefines: string[] | undefined = this.configuration.CurrentDefines;
                if (!util.equals(this.defines, newDefines)) {
                    this.defines = newDefines;
                    updateCustomConfigs = true;
                }
                const newForcedInclude: string[] | undefined = this.configuration.CurrentForcedInclude;
                if (!util.equals(this.forcedInclude, newForcedInclude)) {
                    this.forcedInclude = newForcedInclude;
                    updateCustomConfigs = true;
                }
                const newBrowsePath: string[] | undefined = this.configuration.CurrentBrowsePath;
                if (!util.equals(this.browsePath, newBrowsePath)) {
                    this.browsePath = newBrowsePath;
                    updateCustomConfigs = true;
                }
            }
        }
        if (updateCustomConfigs) {
            if (previousProvider) {
                void this.clearCustomBrowseConfiguration().catch(logAndReturn.undefined);
            }
            void this.updateCustomBrowseConfiguration().catch(logAndReturn.undefined);
            void this.updateCustomConfigurations().catch(logAndReturn.undefined);
        }
    }

    private async onSelectedConfigurationChanged(index: number): Promise<void> {
        // The selected configuration's C++ standard feeds the module file
        // generation: re-schedule the generation when it changed.
        this.checkModuleFileGenerationStandard();
        const params: FolderSelectedSettingParams = {
            currentConfiguration: index,
            workspaceFolderUri: this.RootUri?.toString()
        };
        await this.languageClient.sendNotification(ChangeSelectedSettingNotification, params);

        let configName: string = "";
        if (this.configuration.ConfigurationNames) {
            configName = this.configuration.ConfigurationNames[index];
        }
        this.model.activeConfigName.Value = configName;
        this.configuration.onDidChangeSettings();
    }

    private async onCompileCommandsChanged(path: string): Promise<void> {
        const params: FileChangedParams = {
            uri: vscode.Uri.file(path).toString(),
            workspaceFolderUri: this.RootUri?.toString()
        };
        return this.languageClient.sendNotification(ChangeCompileCommandsNotification, params);
    }

    private isSourceFileConfigurationItem(input: any, providerVersion: Version): input is SourceFileConfigurationItem {
        // IntelliSenseMode and standard are optional for version 5+.
        let areOptionalsValid: boolean = false;
        if (providerVersion < Version.v5) {
            areOptionalsValid = util.isString(input.configuration.intelliSenseMode) && util.isString(input.configuration.standard);
        } else {
            areOptionalsValid = util.isOptionalString(input.configuration.intelliSenseMode) && util.isOptionalString(input.configuration.standard);
        }
        return input && (util.isString(input.uri) || util.isUri(input.uri)) &&
            input.configuration &&
            areOptionalsValid &&
            util.isArrayOfString(input.configuration.includePath) &&
            util.isArrayOfString(input.configuration.defines) &&
            util.isOptionalArrayOfString(input.configuration.compilerArgs) &&
            util.isOptionalArrayOfString(input.configuration.forcedInclude);
    }

    private sendCustomConfigurations(configs: any, providerVersion: Version): void {
        // configs is marked as 'any' because it is untrusted data coming from a 3rd-party. We need to sanitize it before sending it to the language server.
        if (!configs || !(configs instanceof Array)) {
            console.warn("discarding invalid SourceFileConfigurationItems[]: " + configs);
            return;
        }

        const out: Logger = getOutputChannelLogger();
        out.appendLineAtLevel(6, localize("configurations.received", "Custom configurations received:"));
        const sanitized: SourceFileConfigurationItemAdapter[] = [];
        configs.forEach(item => {
            if (this.isSourceFileConfigurationItem(item, providerVersion)) {
                let uri: string;
                if (util.isString(item.uri) && !item.uri.startsWith("file://")) {
                    // If the uri field is a string, it may actually contain an fsPath.
                    uri = vscode.Uri.file(item.uri).toString();
                } else {
                    uri = item.uri.toString();
                }
                this.configurationLogging.set(uri, JSON.stringify(item.configuration, null, 4));
                out.appendLineAtLevel(6, `  uri: ${uri}`);
                out.appendLineAtLevel(6, `  config: ${JSON.stringify(item.configuration, null, 2)}`);
                // Separate compiler path and args before sending to language client
                const itemConfig: util.Mutable<InternalSourceFileConfiguration> = deepCopy(item.configuration);
                if (util.isString(itemConfig.compilerPath)) {
                    const compilerPathAndArgs: util.CompilerPathAndArgs = util.extractCompilerPathAndArgs(
                        providerVersion < Version.v6,
                        itemConfig.compilerPath,
                        util.isArrayOfString(itemConfig.compilerArgs) ? itemConfig.compilerArgs : undefined);
                    itemConfig.compilerPath = compilerPathAndArgs.compilerPath ?? undefined;
                    if (itemConfig.compilerPath !== undefined) {
                        void this.addTrustedCompiler(itemConfig.compilerPath).catch(logAndReturn.undefined);
                    }
                    if (providerVersion < Version.v6) {
                        itemConfig.compilerArgsLegacy = compilerPathAndArgs.allCompilerArgs;
                        itemConfig.compilerArgs = undefined;
                    } else {
                        itemConfig.compilerArgs = compilerPathAndArgs.allCompilerArgs;
                    }
                }
                sanitized.push({
                    uri,
                    configuration: itemConfig
                });
            } else {
                console.warn("discarding invalid SourceFileConfigurationItem: " + JSON.stringify(item));
            }
        });

        if (sanitized.length === 0) {
            return;
        }

        const params: CustomConfigurationParams = {
            configurationItems: sanitized,
            workspaceFolderUri: this.RootUri?.toString()
        };

        // We send the higher priority notification to ensure we don't deadlock if the request is blocking the queue.
        // We send the normal priority notification to avoid a race that could result in a redundant request when racing with
        // the reset of custom configurations.
        void this.languageClient.sendNotification(CustomConfigurationHighPriorityNotification, params).catch(logAndReturn.undefined);
        void this.languageClient.sendNotification(CustomConfigurationNotification, params).catch(logAndReturn.undefined);
    }

    private browseConfigurationLogging: string = "";
    private configurationLogging: Map<string, string> = new Map<string, string>();

    private isWorkspaceBrowseConfiguration(input: any): boolean {
        return util.isArrayOfString(input.browsePath) &&
            util.isOptionalString(input.compilerPath) &&
            util.isOptionalString(input.standard) &&
            util.isOptionalArrayOfString(input.compilerArgs) &&
            util.isOptionalString(input.windowsSdkVersion);
    }

    private sendCustomBrowseConfiguration(config: any, providerId: string | undefined, providerVersion: Version, timeoutOccured?: boolean): void {
        const rootFolder: vscode.WorkspaceFolder | undefined = this.RootFolder;
        if (!rootFolder
            || !this.lastCustomBrowseConfiguration
            || !this.lastCustomBrowseConfigurationProviderId) {
            return;
        }

        let sanitized: util.Mutable<InternalWorkspaceBrowseConfiguration>;

        this.browseConfigurationLogging = "";

        // This while (true) is here just so we can break out early if the config is set on error
        while (true) {
            // config is marked as 'any' because it is untrusted data coming from a 3rd-party. We need to sanitize it before sending it to the language server.
            if (timeoutOccured || !config || config instanceof Array) {
                if (!timeoutOccured) {
                    console.log("Received an invalid browse configuration from configuration provider.");
                }
                const configValue: WorkspaceBrowseConfiguration | undefined = this.lastCustomBrowseConfiguration.Value;
                if (configValue) {
                    sanitized = configValue;
                    if (sanitized.browsePath.length === 0) {
                        sanitized.browsePath = ["${workspaceFolder}/**"];
                    }
                    break;
                }
                return;
            }

            const browseConfig: InternalWorkspaceBrowseConfiguration = config as InternalWorkspaceBrowseConfiguration;
            sanitized = deepCopy(browseConfig);
            if (!this.isWorkspaceBrowseConfiguration(sanitized) || sanitized.browsePath.length === 0) {
                console.log("Received an invalid browse configuration from configuration provider: " + JSON.stringify(sanitized));
                const configValue: WorkspaceBrowseConfiguration | undefined = this.lastCustomBrowseConfiguration.Value;
                if (configValue) {
                    sanitized = configValue;
                    if (sanitized.browsePath.length === 0) {
                        sanitized.browsePath = ["${workspaceFolder}/**"];
                    }
                    break;
                }
                return;
            }

            getOutputChannelLogger().appendLineAtLevel(6, localize("browse.configuration.received", "Custom browse configuration received: {0}", JSON.stringify(sanitized, null, 2)));

            // Separate compiler path and args before sending to language client
            if (util.isString(sanitized.compilerPath)) {
                const compilerPathAndArgs: util.CompilerPathAndArgs = util.extractCompilerPathAndArgs(
                    providerVersion < Version.v6,
                    sanitized.compilerPath,
                    util.isArrayOfString(sanitized.compilerArgs) ? sanitized.compilerArgs : undefined);
                sanitized.compilerPath = compilerPathAndArgs.compilerPath ?? undefined;
                if (sanitized.compilerPath !== undefined) {
                    void this.addTrustedCompiler(sanitized.compilerPath).catch(logAndReturn.undefined);
                }
                if (providerVersion < Version.v6) {
                    sanitized.compilerArgsLegacy = compilerPathAndArgs.allCompilerArgs;
                    sanitized.compilerArgs = undefined;
                } else {
                    sanitized.compilerArgs = compilerPathAndArgs.allCompilerArgs;
                }
            }

            this.lastCustomBrowseConfiguration.Value = sanitized;
            if (!providerId) {
                this.lastCustomBrowseConfigurationProviderId.setDefault();
            } else {
                this.lastCustomBrowseConfigurationProviderId.Value = providerId;
            }
            break;
        }

        this.browseConfigurationLogging = `Custom browse configuration: \n${JSON.stringify(sanitized, null, 4)}\n`;

        const params: CustomBrowseConfigurationParams = {
            browseConfiguration: sanitized,
            workspaceFolderUri: this.RootUri?.toString()
        };

        void this.languageClient.sendNotification(CustomBrowseConfigurationNotification, params).catch(logAndReturn.undefined);
    }

    private async clearCustomConfigurations(): Promise<void> {
        this.configurationLogging.clear();
        const params: WorkspaceFolderParams = {
            workspaceFolderUri: this.RootUri?.toString()
        };
        return this.languageClient.sendNotification(ClearCustomConfigurationsNotification, params);
    }

    private async clearCustomBrowseConfiguration(): Promise<void> {
        this.browseConfigurationLogging = "";
        const params: WorkspaceFolderParams = {
            workspaceFolderUri: this.RootUri?.toString()
        };
        return this.languageClient.sendNotification(ClearCustomBrowseConfigurationNotification, params);
    }

    /**
     * command handlers
     */
    public async handleConfigurationSelectCommand(config?: string): Promise<void> {
        await this.ready;
        const configNames: string[] | undefined = this.configuration.ConfigurationNames;
        if (configNames) {
            const index: number = config ? configNames.indexOf(config) : await ui.showConfigurations(configNames);
            if (index < 0) {
                return;
            }
            this.configuration.select(index);
        }
    }

    public async handleConfigurationProviderSelectCommand(): Promise<void> {
        await this.ready;
        const extensionId: string | undefined = await ui.showConfigurationProviders(this.configuration.CurrentConfigurationProvider);
        if (extensionId === undefined) {
            // operation was canceled.
            return;
        }
        await this.configuration.updateCustomConfigurationProvider(extensionId);
        if (extensionId) {
            const provider: CustomConfigurationProvider1 | undefined = getCustomConfigProviders().get(extensionId);
            void this.updateCustomBrowseConfiguration(provider).catch(logAndReturn.undefined);
            void this.updateCustomConfigurations(provider).catch(logAndReturn.undefined);
            telemetry.logLanguageServerEvent("customConfigurationProvider", { "providerId": extensionId });
        } else {
            void this.clearCustomConfigurations().catch(logAndReturn.undefined);
            void this.clearCustomBrowseConfiguration().catch(logAndReturn.undefined);
        }
    }

    public async handleShowActiveCodeAnalysisCommands(): Promise<void> {
        await this.ready;
        const index: number = await ui.showActiveCodeAnalysisCommands();
        switch (index) {
            case 0: return this.CancelCodeAnalysis();
            case 1: return this.PauseCodeAnalysis();
            case 2: return this.ResumeCodeAnalysis();
            case 3: return this.handleShowIdleCodeAnalysisCommands();
        }
    }

    public async handleShowIdleCodeAnalysisCommands(): Promise<void> {
        await this.ready;
        const index: number = await ui.showIdleCodeAnalysisCommands();
        switch (index) {
            case 0: return this.handleRunCodeAnalysisOnActiveFile();
            case 1: return this.handleRunCodeAnalysisOnAllFiles();
            case 2: return this.handleRunCodeAnalysisOnOpenFiles();
        }
    }

    public async handleConfigurationEditCommand(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): Promise<void> {
        await this.ready;
        return this.configuration.handleConfigurationEditCommand(undefined, vscode.window.showTextDocument, viewColumn);
    }

    public async handleConfigurationEditJSONCommand(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): Promise<void> {
        await this.ready;
        return this.configuration.handleConfigurationEditJSONCommand(undefined, vscode.window.showTextDocument, viewColumn);
    }

    public async handleConfigurationEditUICommand(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): Promise<void> {
        await this.ready;
        return this.configuration.handleConfigurationEditUICommand(undefined, vscode.window.showTextDocument, viewColumn);
    }

    public async handleAddToIncludePathCommand(path: string): Promise<void> {
        await this.ready;
        return this.configuration.addToIncludePathCommand(path);
    }

    public async handleGoToDirectiveInGroup(next: boolean): Promise<void> {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (editor) {
            const params: GoToDirectiveInGroupParams = {
                uri: editor.document.uri.toString(),
                position: editor.selection.active,
                next: next
            };
            const response: Position | undefined = await this.languageClient.sendRequest(GoToDirectiveInGroupRequest, params);
            if (response) {
                const p: vscode.Position = new vscode.Position(response.line, response.character);
                const r: vscode.Range = new vscode.Range(p, p);

                // Check if still the active document.
                const currentEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
                if (currentEditor && editor.document.uri === currentEditor.document.uri) {
                    currentEditor.selection = new vscode.Selection(r.start, r.end);
                    currentEditor.revealRange(r);
                }
            }
        }
    }

    public async handleGenerateDoxygenComment(args: DoxygenCodeActionCommandArguments | vscode.Uri | undefined): Promise<void> {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (!editor || !util.isCpp(editor.document)) {
            return;
        }

        let codeActionArguments: DoxygenCodeActionCommandArguments | undefined;
        if (args !== undefined && !(args instanceof vscode.Uri)) {
            codeActionArguments = args;
        }
        const initCursorPosition: vscode.Position = (codeActionArguments !== undefined) ? new vscode.Position(codeActionArguments.initialCursor.line, codeActionArguments.initialCursor.character) : editor.selection.start;
        const params: GenerateDoxygenCommentParams = {
            uri: editor.document.uri.toString(),
            position: (codeActionArguments !== undefined) ? new vscode.Position(codeActionArguments.adjustedCursor.line, codeActionArguments.adjustedCursor.character) : editor.selection.start,
            isCodeAction: codeActionArguments !== undefined,
            isCursorAboveSignatureLine: codeActionArguments?.isCursorAboveSignatureLine
        };
        const currentFileVersion: number | undefined = openFileVersions.get(params.uri);
        if (currentFileVersion === undefined) {
            return;
        }
        const result: GenerateDoxygenCommentResult | undefined = await this.languageClient.sendRequest(GenerateDoxygenCommentRequest, params);
        // Insert the comment only if the comment has contents and the cursor has not moved
        if (result !== undefined &&
            initCursorPosition.line === editor.selection.start.line &&
            initCursorPosition.character === editor.selection.start.character &&
            result.fileVersion !== undefined &&
            result.fileVersion === currentFileVersion &&
            result.contents && result.contents.length > 1) {
            const workspaceEdit: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
            const edits: vscode.TextEdit[] = [];
            const maxColumn: number = 99999999;
            let newRange: vscode.Range;
            const cursorOnEmptyLineAboveSignature: boolean = result.isCursorAboveSignatureLine;
            // The reason why we need to set different range is because if cursor is immediately above the signature line, we want the comments to be inserted at the line of cursor and to replace everything on the line.
            // If the cursor is on the signature line or is inside the boby, the comment will be inserted on the same line of the signature and it shouldn't replace the content of the signature line.
            if (cursorOnEmptyLineAboveSignature) {
                if (codeActionArguments !== undefined) {
                    // The reason why we cannot use finalInsertionLine is because the line number sent from the result is not correct.
                    // In most cases, the finalInsertionLine is the line of the signature line.
                    newRange = new vscode.Range(initCursorPosition.line, 0, initCursorPosition.line, maxColumn);
                } else {
                    newRange = new vscode.Range(result.finalInsertionLine, 0, result.finalInsertionLine, maxColumn);
                }
            } else {
                newRange = new vscode.Range(result.finalInsertionLine, 0, result.finalInsertionLine, 0);
            }
            edits.push(new vscode.TextEdit(newRange, result.contents));
            workspaceEdit.set(editor.document.uri, edits);
            await vscode.workspace.applyEdit(workspaceEdit);
            // Set the cursor position after @brief
            let newPosition: vscode.Position;
            if (cursorOnEmptyLineAboveSignature && codeActionArguments !== undefined) {
                newPosition = new vscode.Position(result.finalCursorPosition.line - 1, result.finalCursorPosition.character);
            } else {
                newPosition = new vscode.Position(result.finalCursorPosition.line, result.finalCursorPosition.character);
            }
            const newSelection: vscode.Selection = new vscode.Selection(newPosition, newPosition);
            editor.selection = newSelection;
        }
    }

    public handleRunCodeAnalysisOnActiveFile(): Promise<void> {
        return this.languageClient.sendNotification(CodeAnalysisNotification, { scope: CodeAnalysisScope.ActiveFile });
    }

    public handleRunCodeAnalysisOnOpenFiles(): Promise<void> {
        return this.languageClient.sendNotification(CodeAnalysisNotification, { scope: CodeAnalysisScope.OpenFiles });
    }

    public handleRunCodeAnalysisOnAllFiles(): Promise<void> {
        return this.languageClient.sendNotification(CodeAnalysisNotification, { scope: CodeAnalysisScope.AllFiles });
    }

    public async handleRemoveAllCodeAnalysisProblems(): Promise<void> {
        if (removeAllCodeAnalysisProblems()) {
            return this.languageClient.sendNotification(CodeAnalysisNotification, { scope: CodeAnalysisScope.ClearSquiggles });
        }
    }

    public async handleFixCodeAnalysisProblems(workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
        if (await vscode.workspace.applyEdit(workspaceEdit)) {
            const settings: CppSettings = new CppSettings(this.RootUri);
            if (settings.clangTidyCodeActionFormatFixes) {
                const editedFiles: Set<vscode.Uri> = new Set<vscode.Uri>();
                for (const entry of workspaceEdit.entries()) {
                    editedFiles.add(entry[0]);
                }
                const formatEdits: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
                for (const uri of editedFiles) {
                    const formatTextEdits: vscode.TextEdit[] | undefined = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
                        "vscode.executeFormatDocumentProvider", uri, { onChanges: true, preserveFocus: false });
                    if (formatTextEdits && formatTextEdits.length > 0) {
                        formatEdits.set(uri, formatTextEdits);
                    }
                }
                if (formatEdits.size > 0) {
                    await vscode.workspace.applyEdit(formatEdits);
                }
            }
            return this.handleRemoveCodeAnalysisProblems(refreshSquigglesOnSave, identifiersAndUris);
        }
    }

    public async handleRemoveCodeAnalysisProblems(refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
        // A deep copy is needed because the call to identifiers.splice below can
        // remove elements in identifiersAndUris[...].identifiers.
        const identifiersAndUrisCopy: CodeAnalysisDiagnosticIdentifiersAndUri[] = [];
        for (const identifiersAndUri of identifiersAndUris) {
            identifiersAndUrisCopy.push({ uri: identifiersAndUri.uri, identifiers: [...identifiersAndUri.identifiers] });
        }

        if (removeCodeAnalysisProblems(identifiersAndUris)) {
            // Need to notify the language client of the removed diagnostics so it doesn't re-send them.
            return this.languageClient.sendNotification(RemoveCodeAnalysisProblemsNotification, {
                identifiersAndUris: identifiersAndUrisCopy, refreshSquigglesOnSave: refreshSquigglesOnSave
            });
        }
    }

    public async handleDisableAllTypeCodeAnalysisProblems(code: string,
        identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> {
        const settings: CppSettings = new CppSettings(this.RootUri);
        const codes: string[] = code.split(',');
        for (const code of codes) {
            settings.addClangTidyChecksDisabled(code);
        }
        return this.handleRemoveCodeAnalysisProblems(false, identifiersAndUris);
    }

    public async handleCreateDeclarationOrDefinition(isCopyToClipboard: boolean, codeActionRange?: Range): Promise<void> {
        let range: vscode.Range | undefined;
        let uri: vscode.Uri | undefined;
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;

        const editorSettings: OtherSettings = new OtherSettings(uri);
        const cppSettings: CppSettings = new CppSettings(uri);

        if (editor) {
            uri = editor.document.uri;
            if (codeActionRange !== undefined) {
                // Request is from a code action command which provides range from code actions args.
                range = makeVscodeRange(codeActionRange);
            } else {
                // Request is from context menu or command palette. Use range from cursor position.
                if (editor.selection.isEmpty) {
                    range = new vscode.Range(editor.selection.active, editor.selection.active);
                } else if (editor.selection.isReversed) {
                    range = new vscode.Range(editor.selection.active, editor.selection.anchor);
                } else {
                    range = new vscode.Range(editor.selection.anchor, editor.selection.active);
                }
            }
        }

        if (uri === undefined || range === undefined || editor === undefined) {
            return;
        }

        let formatParams: FormatParams | undefined;
        if (cppSettings.useVcFormat(editor.document)) {
            const editorConfigSettings: any = getEditorConfigSettings(uri.fsPath);
            formatParams = {
                editorConfigSettings: editorConfigSettings,
                useVcFormat: true,
                insertSpaces: editorConfigSettings.indent_style !== undefined ? editorConfigSettings.indent_style === "space" ? true : false : true,
                tabSize: editorConfigSettings.tab_width !== undefined ? editorConfigSettings.tab_width : 4,
                character: "",
                range: {
                    start: {
                        character: 0,
                        line: 0
                    },
                    end: {
                        character: 0,
                        line: 0
                    }
                },
                onChanges: false,
                uri: ''
            };
        } else {
            formatParams = {
                editorConfigSettings: {},
                useVcFormat: false,
                insertSpaces: editorSettings.editorInsertSpaces !== undefined ? editorSettings.editorInsertSpaces : true,
                tabSize: editorSettings.editorTabSize !== undefined ? editorSettings.editorTabSize : 4,
                character: "",
                range: {
                    start: {
                        character: 0,
                        line: 0
                    },
                    end: {
                        character: 0,
                        line: 0
                    }
                },
                onChanges: false,
                uri: ''
            };
        }

        const params: CreateDeclarationOrDefinitionParams = {
            uri: uri.toString(),
            range: {
                start: {
                    character: range.start.character,
                    line: range.start.line
                },
                end: {
                    character: range.end.character,
                    line: range.end.line
                }
            },
            formatParams: formatParams,
            copyToClipboard: isCopyToClipboard
        };

        const result: CreateDeclarationOrDefinitionResult = await this.languageClient.sendRequest(CreateDeclarationOrDefinitionRequest, params);
        // Create/Copy returned no result.
        if (result.workspaceEdits === undefined) {
            // The only condition in which result.edit would be undefined is a
            // server-initiated cancellation, in which case the object is actually
            // a ResponseError. https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#responseMessage
            return;
        }

        // Handle CDD error messaging
        if (result.errorText) {
            let copiedToClipboard: boolean = false;
            if (result.clipboardText && !params.copyToClipboard) {
                await vscode.env.clipboard.writeText(result.clipboardText);
                copiedToClipboard = true;
            }
            void vscode.window.showInformationMessage(result.errorText + (copiedToClipboard ? localize("fallback.clipboard", " Declaration/definition was copied.") : ""));
            return;
        }

        if (result.clipboardText && params.copyToClipboard) {
            return vscode.env.clipboard.writeText(result.clipboardText);
        }

        let workspaceEdits: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
        let modifiedDocument: vscode.Uri | undefined;
        let lastEdit: vscode.TextEdit | undefined;
        for (const workspaceEdit of result.workspaceEdits) {
            const uri: vscode.Uri = vscode.Uri.file(workspaceEdit.file);
            // At most, there will only be two text edits:
            // 1.) an edit for: #include header file
            // 2.) an edit for: definition or declaration
            for (const edit of workspaceEdit.edits) {
                let range: vscode.Range = makeVscodeRange(edit.range);
                // Get new lines from an edit for: #include header file.
                if (lastEdit && lastEdit.newText.length < 300 && lastEdit.newText.includes("#include") && lastEdit.range.isEqual(range)) {
                    // Destination file is empty.
                    // The edit positions for #include header file and definition or declaration are the same.
                    const selectionPositionAdjustment = (lastEdit.newText.match(/\n/g) ?? []).length;
                    range = new vscode.Range(new vscode.Position(range.start.line + selectionPositionAdjustment, range.start.character),
                        new vscode.Position(range.end.line + selectionPositionAdjustment, range.end.character));
                }
                lastEdit = new vscode.TextEdit(range, edit.newText);
                workspaceEdits.insert(uri, range.start, edit.newText);
                if (edit.newText.length < 300 && edit.newText.includes("#pragma once")) {
                    // Commit this so that it can be undone separately, to avoid leaving an empty file,
                    // which causes the next refactor to not add the #pragma once.
                    await vscode.workspace.applyEdit(workspaceEdits);
                    workspaceEdits = new vscode.WorkspaceEdit();
                }
            }
            modifiedDocument = uri;
        }

        if (modifiedDocument === undefined || lastEdit === undefined) {
            return;
        }

        // Apply the create declaration/definition text edits.
        await vscode.workspace.applyEdit(workspaceEdits);

        // Move the cursor to the new declaration/definition edit, accounting for \n or \n\n at the start.
        let startLine: number = lastEdit.range.start.line;
        let numNewlines: number = (lastEdit.newText.match(/\n/g) ?? []).length;
        if (lastEdit.newText.startsWith("\r\n\r\n") || lastEdit.newText.startsWith("\n\n")) {
            startLine += 2;
            numNewlines -= 2;
        } else if (lastEdit.newText.startsWith("\r\n") || lastEdit.newText.startsWith("\n")) {
            startLine += 1;
            numNewlines -= 1;
        }
        if (!lastEdit.newText.endsWith("\n")) {
            numNewlines++; // Increase the format range.
        }

        const selectionPosition: vscode.Position = new vscode.Position(startLine, 0);
        const selectionRange: vscode.Range = new vscode.Range(selectionPosition, selectionPosition);
        await vscode.window.showTextDocument(modifiedDocument, { selection: selectionRange });

        // Format the new text edits.
        const formatEdits: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
        const formatRange: vscode.Range = new vscode.Range(selectionRange.start, new vscode.Position(selectionRange.start.line + numNewlines, 0));
        const settings: OtherSettings = new OtherSettings(vscode.workspace.getWorkspaceFolder(modifiedDocument)?.uri);
        const formatOptions: vscode.FormattingOptions = {
            insertSpaces: settings.editorInsertSpaces ?? true,
            tabSize: settings.editorTabSize ?? 4
        };
        const versionBeforeFormatting: number | undefined = openFileVersions.get(modifiedDocument.toString());
        if (versionBeforeFormatting === undefined) {
            return;
        }
        const formatTextEdits: vscode.TextEdit[] | undefined = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>("vscode.executeFormatRangeProvider", modifiedDocument, formatRange, formatOptions);
        if (formatTextEdits && formatTextEdits.length > 0) {
            formatEdits.set(modifiedDocument, formatTextEdits);
        }
        if (formatEdits.size === 0 || versionBeforeFormatting === undefined) {
            return;
        }
        // Only apply formatting if the document version hasn't changed to prevent
        // stale formatting results from being applied.
        const versionAfterFormatting: number | undefined = openFileVersions.get(modifiedDocument.toString());
        if (versionAfterFormatting === undefined || versionAfterFormatting > versionBeforeFormatting) {
            return;
        }
        await vscode.workspace.applyEdit(formatEdits);
    }

    public async handleExtractToFunction(extractAsGlobal: boolean): Promise<void> {
        const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
        if (!editor || editor.selection.isEmpty) {
            return;
        }

        let functionName: string | undefined = await vscode.window.showInputBox({
            title: localize('handle.extract.name', 'Name the extracted function'),
            placeHolder: localize('handle.extract.new.function', 'NewFunction')
        });

        if (functionName === undefined || functionName === "") {
            functionName = "NewFunction";
        }

        const params: ExtractToFunctionParams = {
            uri: editor.document.uri.toString(),
            range: {
                start: {
                    character: editor.selection.start.character,
                    line: editor.selection.start.line
                },
                end: {
                    character: editor.selection.end.character,
                    line: editor.selection.end.line
                }
            },
            extractAsGlobal,
            name: functionName
        };

        const result: WorkspaceEditResult = await this.languageClient.sendRequest(ExtractToFunctionRequest, params);
        if (result.workspaceEdits === undefined) {
            // The only condition in which result.edit would be undefined is a
            // server-initiated cancellation, in which case the object is actually
            // a ResponseError. https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#responseMessage
            return;
        }

        // Handle error messaging
        if (result.errorText) {
            void vscode.window.showErrorMessage(`${localize("handle.extract.error",
                "Extract to function failed: {0}", result.errorText)}`);
            return;
        }

        let workspaceEdits: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();

        // NOTE: References to source/header are in reference to the more common case when it's
        // invoked on the source file (alternatively named the first file). When invoked on the header file,
        // the header file operates as if it were the source file (isSourceFile stays true).
        let sourceReplaceEditRange: vscode.Range | undefined;
        let headerReplaceEditRange: vscode.Range | undefined;
        let hasProcessedReplace: boolean = false;
        const sourceFormatUriAndRanges: VsCodeUriAndRange[] = [];
        const headerFormatUriAndRanges: VsCodeUriAndRange[] = [];
        let lineOffset: number = 0;
        let headerFileLineOffset: number = 0;
        let isSourceFile: boolean = true;
        // There will be 4-5 text edits:
        // - A #pragma once added to a new header file (optional)
        // - Add #include for header file (optional)
        // - Add the new function declaration (in the source or header file)
        // - Replace the selected code with the new function call,
        //   plus possibly extra declarations beforehand,
        //   plus possibly extra return value handling afterwards.
        // - Add the new function definition (below the selection)
        for (const workspaceEdit of result.workspaceEdits) {
            if (hasProcessedReplace) {
                isSourceFile = false;
                lineOffset = 0;
            }
            const uri: vscode.Uri = vscode.Uri.file(workspaceEdit.file);
            let nextLineOffset: number = 0;
            for (const edit of workspaceEdit.edits) {
                let range: vscode.Range = makeVscodeRange(edit.range);
                if (!isSourceFile && headerFileLineOffset) {
                    range = new vscode.Range(new vscode.Position(range.start.line + headerFileLineOffset, range.start.character),
                        new vscode.Position(range.end.line + headerFileLineOffset, range.end.character));
                }
                const isReplace: boolean = !range.isEmpty && isSourceFile;
                lineOffset += nextLineOffset;
                nextLineOffset = (edit.newText.match(/\n/g) ?? []).length;

                // Find the editType.
                if (isReplace) {
                    hasProcessedReplace = true;
                    workspaceEdits.replace(uri, range, edit.newText);
                } else {
                    workspaceEdits.insert(uri, range.start, edit.newText);
                    if (edit.newText.length < 300) { // Avoid searching large code edits
                        if (isSourceFile && !hasProcessedReplace && edit.newText.includes("#include")) {
                            continue;
                        }
                        if (edit.newText.includes("#pragma once")) {
                            // Commit this so that it can be undone separately, to avoid leaving an empty file,
                            // which causes the next refactor to not add the #pragma once.
                            await vscode.workspace.applyEdit(workspaceEdits, { isRefactoring: true });
                            headerFileLineOffset = nextLineOffset;
                            workspaceEdits = new vscode.WorkspaceEdit();
                            continue;
                        }
                    }
                }
                const formatRangeStartLine: number = range.start.line + lineOffset;
                let rangeStartLine: number = formatRangeStartLine;
                let rangeStartCharacter: number = 0;
                let startWithNewLine: boolean = true;
                if (edit.newText.startsWith("\r\n\r\n")) {
                    rangeStartCharacter = 4;
                    rangeStartLine += 2;
                } else if (edit.newText.startsWith("\n\n")) {
                    rangeStartCharacter = 2;
                    rangeStartLine += 2;
                } else if (edit.newText.startsWith("\r\n")) {
                    rangeStartCharacter = 2;
                    rangeStartLine += 1;
                } else if (edit.newText.startsWith("\n")) {
                    rangeStartCharacter = 1;
                    rangeStartLine += 1;
                } else {
                    startWithNewLine = false;
                }
                const newFormatRange: vscode.Range = new vscode.Range(
                    new vscode.Position(formatRangeStartLine + (nextLineOffset < 0 ? nextLineOffset : 0), range.start.character),
                    new vscode.Position(formatRangeStartLine + (nextLineOffset < 0 ? 0 : nextLineOffset),
                        isReplace ? range.end.character :
                            ((startWithNewLine ? 0 : range.end.character) + (edit.newText.endsWith("\n") ? 0 : edit.newText.length - rangeStartCharacter))
                    )
                );
                if (isSourceFile) {
                    sourceFormatUriAndRanges.push({ uri, range: newFormatRange });
                } else {
                    headerFormatUriAndRanges.push({ uri, range: newFormatRange });
                }
                if (isReplace || !isSourceFile) {
                    // Handle additional declaration lines added before the new function call.
                    let currentText: string = edit.newText.substring(rangeStartCharacter);
                    let currentTextNextLineStart: number = currentText.indexOf("\n");
                    let currentTextNewFunctionStart: number = currentText.indexOf(functionName);
                    let currentTextNextLineStartUpdated: boolean = false;
                    while (currentTextNextLineStart !== -1 && currentTextNextLineStart < currentTextNewFunctionStart) {
                        ++rangeStartLine;
                        currentText = currentText.substring(currentTextNextLineStart + 1);
                        currentTextNextLineStart = currentText.indexOf("\n");
                        currentTextNewFunctionStart = currentText.indexOf(functionName);
                        currentTextNextLineStartUpdated = true;
                    }
                    rangeStartCharacter = (rangeStartCharacter === 0 && !currentTextNextLineStartUpdated ? range.start.character : 0) +
                        currentTextNewFunctionStart;
                    if (rangeStartCharacter < 0) {
                        // functionName is missing -- unexpected error.
                        void vscode.window.showErrorMessage(`${localize("invalid.edit",
                            "Extract to function failed. An invalid edit was generated: '{0}'", edit.newText)}`);
                        continue;
                    }
                    const replaceEditRange = new vscode.Range(
                        new vscode.Position(rangeStartLine, rangeStartCharacter),
                        new vscode.Position(rangeStartLine, rangeStartCharacter + functionName.length));
                    if (isSourceFile) {
                        sourceReplaceEditRange = replaceEditRange;
                    } else {
                        headerReplaceEditRange = replaceEditRange;
                    }
                    nextLineOffset -= range.end.line - range.start.line;
                }
            }
        }

        if (sourceReplaceEditRange === undefined || sourceFormatUriAndRanges.length === 0) {
            return;
        }

        // Apply the extract to function text edits.
        await vscode.workspace.applyEdit(workspaceEdits, { isRefactoring: true });

        if (headerFormatUriAndRanges.length > 0 && headerReplaceEditRange !== undefined) {
            // The header needs to be open and shown or the formatting will fail
            // (due to issues/requirements in the cpptools process).
            // It also seems strange and undesirable to have the header modified
            // without being opened because otherwise users may not realize that
            // the header had changed (unless they view source control differences).
            await vscode.window.showTextDocument(headerFormatUriAndRanges[0].uri, {
                selection: headerReplaceEditRange, preserveFocus: false
            });
        }

        // Format the new text edits.
        let formatEdits: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
        const formatRanges = async (formatUriAndRanges: VsCodeUriAndRange[]) => {
            if (formatUriAndRanges.length === 0) {
                return;
            }
            const formatUriAndRange: VsCodeUriAndRange = formatUriAndRanges[0];
            const isMultipleFormatRanges: boolean = formatUriAndRanges.length > 1;
            const settings: OtherSettings = new OtherSettings(vscode.workspace.getWorkspaceFolder(formatUriAndRange.uri)?.uri);
            const formatOptions: vscode.FormattingOptions = {
                insertSpaces: settings.editorInsertSpaces ?? true,
                tabSize: settings.editorTabSize ?? 4,
                onChanges: isMultipleFormatRanges,
                preserveFocus: true
            };

            const tryFormat = async () => {
                const versionBeforeFormatting: number | undefined = openFileVersions.get(formatUriAndRange.uri.toString());
                if (versionBeforeFormatting === undefined) {
                    return true;
                }

                // Only use document (onChange) formatting when there are multiple ranges.
                const formatTextEdits: vscode.TextEdit[] | undefined = isMultipleFormatRanges ?
                    await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
                        "vscode.executeFormatDocumentProvider", formatUriAndRange.uri, formatOptions) :
                    await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
                        "vscode.executeFormatRangeProvider", formatUriAndRange.uri, formatUriAndRange.range, formatOptions);

                if (!formatTextEdits || formatTextEdits.length === 0 || versionBeforeFormatting === undefined) {
                    return true;
                }
                // Only apply formatting if the document version hasn't changed to prevent
                // stale formatting results from being applied.
                const versionAfterFormatting: number | undefined = openFileVersions.get(formatUriAndRange.uri.toString());
                if (versionAfterFormatting === undefined || versionAfterFormatting > versionBeforeFormatting) {
                    return false;
                }
                formatEdits.set(formatUriAndRange.uri, formatTextEdits);
                return true;
            };
            if (!await tryFormat()) {
                await tryFormat(); // Try again;
            }
        };

        if (headerFormatUriAndRanges.length > 0 && headerReplaceEditRange !== undefined) {
            await formatRanges(headerFormatUriAndRanges);
            if (formatEdits.size > 0) {
                // This showTextDocument is required in order to get the selection to be
                // correct after the formatting edit is applied. It could be a VS Code bug.
                await vscode.window.showTextDocument(headerFormatUriAndRanges[0].uri, {
                    selection: headerReplaceEditRange, preserveFocus: false
                });
                await vscode.workspace.applyEdit(formatEdits, { isRefactoring: true });
                formatEdits = new vscode.WorkspaceEdit();
            }
        }

        // Select the replaced code.
        await vscode.window.showTextDocument(sourceFormatUriAndRanges[0].uri, {
            selection: sourceReplaceEditRange, preserveFocus: false
        });

        await formatRanges(sourceFormatUriAndRanges);
        if (formatEdits.size > 0) {
            await vscode.workspace.applyEdit(formatEdits, { isRefactoring: true });
        }
    }

    public onInterval(): void {
        // These events can be discarded until the language client is ready. Don't queue them up.
        if (this.isInitialized()) {
            void this.languageClient.sendNotification(IntervalTimerNotification).catch(logAndReturn.undefined);
            this.configuration.checkCppProperties();
            this.configuration.checkCompileCommands();
        }
    }

    public dispose(): void {
        this.editorConfigWatcher?.dispose();
        if (this.moduleFileRegenerationTimer) {
            clearTimeout(this.moduleFileRegenerationTimer);
            this.moduleFileRegenerationTimer = undefined;
        }
        this.disarmModuleFileServerRestart();
        this.disarmModuleFileExternalLockRetry();
        this.stopModuleFilePolling();
        this.moduleFilePolledInputs.clear();
        this.moduleFileWatcher?.dispose();
        this.moduleFileWatcher = undefined;
        this.moduleFileGeneration = undefined;
        this.moduleFileGenerationStandard = undefined;
        this.moduleFileGenerationStarted = false;
        this.moduleFileGenerationInFlight = false;
        this.moduleFileGenerationDirty = false;
        this.moduleFileGenerationMetadataHash = undefined;
        // The dependency watchers are this client's to dispose only while
        // their events still are: a successor announced for this client took
        // them over (see handOverModuleFileWatchers) -- no dependency goes
        // unobserved while the clients are replaced. An offer nobody can
        // take over any more (the replacement clients cannot generate: the
        // failsafe mode) is withdrawn, and the watchers go with this client.
        if (this.moduleFileWatcherOwner.current === this) {
            DefaultClient.moduleFileWatchersInHandover.cancel(this.watcherHandoverKey(), this);
            this.disposeModuleFileDependencyWatchers();
        }
        this.moduleFileGeneratorArtifacts.clear();
        this.inactiveRegionsDecorations.forEach(currentSet => currentSet.decoration.dispose());
        this.inactiveRegionsDecorations.clear();
        this.pendingTagParsingCalls.forEach(pendingCall => {
            if (pendingCall.timer) {
                clearTimeout(pendingCall.timer);
            }
            pendingCall.cancellationListener.dispose();
            pendingCall.promise.resolve(false);
        });
        this.pendingTagParsingCalls = [];
        this.disposables.forEach((d) => d.dispose());
        this.disposables = [];
        if (this.documentFormattingProviderDisposable) {
            this.documentFormattingProviderDisposable.dispose();
            this.documentFormattingProviderDisposable = undefined;
        }
        if (this.formattingRangeProviderDisposable) {
            this.formattingRangeProviderDisposable.dispose();
            this.formattingRangeProviderDisposable = undefined;
        }
        if (this.onTypeFormattingProviderDisposable) {
            this.onTypeFormattingProviderDisposable.dispose();
            this.onTypeFormattingProviderDisposable = undefined;
        }
        if (this.semanticTokensProviderDisposable) {
            this.semanticTokensProviderDisposable.dispose();
            this.semanticTokensProviderDisposable = undefined;
        }
        this.model.dispose();
    }

    public static stopLanguageClient(): Thenable<void> {
        return languageClient ? languageClient.stop() : Promise.resolve();
    }

    public async handleReferencesIcon(): Promise<void> {
        workspaceReferences.UpdateProgressUICounter(this.model.referencesCommandMode.Value);

        // If the search is find all references, preview partial results.
        // This will cause the language server to send partial results to display
        // in the "Other References" view or channel. Doing a preview should not complete
        // an in-progress request until it is finished or canceled.
        if (this.ReferencesCommandMode === refs.ReferencesCommandMode.Find) {
            void this.languageClient.sendNotification(PreviewReferencesNotification);
        }
    }

    private serverCanceledReferences(): void {
        workspaceReferences.cancelCurrentReferenceRequest(refs.CancellationSender.LanguageServer);
    }

    private handleReferencesProgress(notificationBody: refs.ReportReferencesProgressNotification): void {
        workspaceReferences.handleProgress(notificationBody);
    }

    private processReferencesPreview(referencesResult: refs.ReferencesResult): void {
        workspaceReferences.showResultsInPanelView(referencesResult);
    }

    public setReferencesCommandMode(mode: refs.ReferencesCommandMode): void {
        this.model.referencesCommandMode.Value = mode;
    }

    public async addTrustedCompiler(path: string): Promise<void> {
        if (path === null || path === undefined) {
            return;
        }
        if (trustedCompilerPaths.includes(path)) {
            DebugConfigurationProvider.ClearDetectedBuildTasks();
            return;
        }
        trustedCompilerPaths.push(path);
        compilerDefaults = await this.requestCompiler(path);
        DebugConfigurationProvider.ClearDetectedBuildTasks();
    }

    public getHoverProvider(): HoverProvider | undefined {
        return this.hoverProvider;
    }

    public getCopilotHoverProvider(): CopilotHoverProvider | undefined {
        return this.copilotHoverProvider;
    }

    public filesEncodingChanged(filesEncodingChanged: FilesEncodingChanged): void {
        if (filesEncodingChanged.workspaceFallbackEncoding !== undefined) {
            const lastWorkspaceFallbackEncoding: PersistentState<string> = new PersistentState<string>("CPP.lastWorkspaceFallbackEncoding", "");
            lastWorkspaceFallbackEncoding.Value = filesEncodingChanged.workspaceFallbackEncoding;
        }
        for (const folderFilesEncoding of filesEncodingChanged.foldersFilesEncoding) {
            const workspaceFolder: vscode.WorkspaceFolder | undefined = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(folderFilesEncoding.uri));
            if (workspaceFolder !== undefined) {
                const lastFilesEncoding: PersistentFolderState<string> = new PersistentFolderState<string>("CPP.lastFilesEncoding", "", workspaceFolder);
                lastFilesEncoding.Value = folderFilesEncoding.filesEncoding;
            }
        }
    }
}

function getLanguageServerFileName(): string {
    let extensionProcessName: string = 'cpptools';
    const plat: NodeJS.Platform = process.platform;
    if (plat === 'win32') {
        extensionProcessName += '.exe';
    } else if (plat !== 'linux' && plat !== 'darwin') {
        throw "Invalid Platform";
    }
    return path.resolve(util.getExtensionFilePath("bin"), extensionProcessName);
}

// Opt-in helper for capturing sanitizer (TSan/ASan/UBSan) diagnostics from a sanitizer build of
// the language server. The sanitizers print their reports to stderr, which the language-server
// stdio can swallow. When the CPPTOOLS_SANITIZER_LOG_DIR environment variable is set, this routes
// each sanitizer's log_path into that directory so every process -- cpptools and its
// cpptools-srv/-srv2 children, which inherit this environment -- writes its own
// "<dir>/<sanitizer>.<pid>" file. Any *SAN_OPTIONS the developer already set are preserved.
// Returns undefined when the variable is unset, leaving the child environment inherited unchanged,
// so this is a no-op for normal builds and safe to leave checked in. To use it, build a sanitizer
// preset of the language server, set CPPTOOLS_SANITIZER_LOG_DIR before launching VS Code (or add it
// to the launch config's "env"), reproduce, then read the "<dir>/<sanitizer>.<pid>" files.
/** Find the module interface units of the given workspace folder (by file extension), in path order. */
async function findModuleInterfaceFiles(rootPath: string): Promise<string[]> {
    if (!rootPath) {
        // No workspace folder: an empty root would be resolved to the
        // filesystem root by the search service. There is nothing to find.
        return [];
    }
    const relativePattern: vscode.RelativePattern = new vscode.RelativePattern(vscode.Uri.file(rootPath), moduleInterfaceGlob);
    const uris: vscode.Uri[] = await vscode.workspace.findFiles(relativePattern);
    // In a DEFINED order, by path: the search service reports the files in
    // the order its parallel walker happens to reach them -- neither
    // alphabetical, nor the same from one call to the next. The generation
    // examines the units in this order (e.g. the first declaration in it is
    // the one generated when two units declare the same module), so the
    // order must not depend on that.
    return uris.map((uri: vscode.Uri): string => uri.fsPath)
        .sort((left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0);
}

/**
 * The module interface file generation settings of a workspace folder. The
 * C++ standard is deliberately NOT part of them: it is read from the
 * current configuration and default setting on every generation (see
 * generateModuleInterfaceFiles).
 */
interface ModuleFileGenerationSettings extends Omit<ModuleCompilerOptions, "cppStandard"> {
    /** The directory the .eifc module interface files are generated into. */
    targetDir: string;
}

/** A dependency watcher of the client: the watcher, and whether it watches its path as a directory (recursively). */
/**
 * What goes with a client's dependency watchers when they are handed over to
 * its successor (see WatcherHandover): the watchers themselves, and what was
 * the generator's own output as the client knew it -- the file system may
 * still report the last run's writes when the successor's events are already
 * its own, and they must not pass for a change there.
 */
interface HandedOverModuleFileWatchers {
    watchers: Map<string, ModuleDependencyWatcher>;
    artifacts: ReadonlySet<string>;
}

interface ModuleDependencyWatcher {
    watcher: vscode.FileSystemWatcher;
    isDirectory: boolean;
}

function getSanitizerServerEnv(): NodeJS.ProcessEnv | undefined {
    const logDirectoryEnv: string | undefined = process.env.CPPTOOLS_SANITIZER_LOG_DIR;
    if (!logDirectoryEnv) {
        return undefined;
    }
    // The language server is spawned with cwd set to the "bin" directory (see the ServerOptions
    // above), so the sanitizer runtime would interpret a relative log_path relative to "bin".
    // Resolve against that same directory here so the directory we create and the path we hand the
    // sanitizer always agree, and so a relative CPPTOOLS_SANITIZER_LOG_DIR still works.
    const logDirectory: string = path.resolve(util.getExtensionFilePath("bin"), logDirectoryEnv);
    // The sanitizer runtime opens "<log_path>.<pid>" and does not create missing directories, so
    // ensure the directory exists (best effort). If it can't be created the sanitizer just falls
    // back to stderr.
    try {
        fs.mkdirSync(logDirectory, { recursive: true });
    } catch {
        // Not fatal -- reports will go to stderr instead.
    }
    const withLogPath = (existingOptions: string | undefined, sanitizer: string): string =>
        // The sanitizer runtime flag parser treats a space (as well as ',', ':', tab, and newline)
        // as a delimiter between key=value pairs, so a single space is a valid, cross-platform
        // separator here. Do not use path.delimiter (';' on Windows), which the parser does NOT
        // treat as a delimiter and which would break parsing for the Windows ASan preset.
        //
        // The colon delimiter also matters *inside* the value: a Windows absolute path begins with a
        // drive letter and colon (e.g. C:\...), so an unquoted log_path=C:\... parses as log_path=C
        // followed by a stray \... token, and the runtime aborts at startup with
        // "expected '=' in ASAN_OPTIONS" (exit 1) before any code runs. Wrap the value in single
        // quotes: the flag parser reads a quoted value verbatim up to the closing quote, so the
        // embedded colon is preserved. Quoting is harmless on Linux/macOS (the parser strips the
        // quotes), so it is applied unconditionally rather than only on Windows.
        [existingOptions, `log_path='${path.join(logDirectory, sanitizer)}'`].filter(Boolean).join(" ");
    return {
        ...process.env,
        TSAN_OPTIONS: withLogPath(process.env.TSAN_OPTIONS, "tsan"),
        ASAN_OPTIONS: withLogPath(process.env.ASAN_OPTIONS, "asan"),
        UBSAN_OPTIONS: withLogPath(process.env.UBSAN_OPTIONS, "ubsan")
    };
}

/* eslint-disable @typescript-eslint/no-unused-vars */
class NullClient implements Client {
    private booleanEvent = new vscode.EventEmitter<boolean>();
    private numberEvent = new vscode.EventEmitter<number>();
    private stringEvent = new vscode.EventEmitter<string>();
    private referencesCommandModeEvent = new vscode.EventEmitter<refs.ReferencesCommandMode>();

    readonly ready: Promise<void> = Promise.resolve();

    public get InitializingWorkspaceChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get IndexingWorkspaceChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get ParsingWorkspaceChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get ParsingWorkspacePausedChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get ParsingFilesChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get IntelliSenseParsingChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get RunningCodeAnalysisChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get CodeAnalysisPausedChanged(): vscode.Event<boolean> { return this.booleanEvent.event; }
    public get CodeAnalysisProcessedChanged(): vscode.Event<number> { return this.numberEvent.event; }
    public get CodeAnalysisTotalChanged(): vscode.Event<number> { return this.numberEvent.event; }
    public get ReferencesCommandModeChanged(): vscode.Event<refs.ReferencesCommandMode> { return this.referencesCommandModeEvent.event; }
    public get TagParserStatusChanged(): vscode.Event<string> { return this.stringEvent.event; }
    public get ActiveConfigChanged(): vscode.Event<string> { return this.stringEvent.event; }
    RootPath: string = "/";
    RootRealPath: string = "/";
    RootUri?: vscode.Uri = vscode.Uri.file("/");
    Name: string = "(empty)";
    TrackedDocuments = new Map<string, vscode.TextDocument>();
    async onDidChangeSettings(event: vscode.ConfigurationChangeEvent): Promise<Record<string, string>> { return {}; }
    onDidOpenTextDocument(document: vscode.TextDocument): void { }
    onDidCloseTextDocument(document: vscode.TextDocument): void { }
    onDidChangeVisibleTextEditors(editors: readonly vscode.TextEditor[]): Promise<void> { return Promise.resolve(); }
    onDidChangeTextEditorVisibleRanges(uri: vscode.Uri): Promise<void> { return Promise.resolve(); }
    onDidChangeTextDocument(textDocumentChangeEvent: vscode.TextDocumentChangeEvent): void { }
    onRegisterCustomConfigurationProvider(provider: CustomConfigurationProvider1): Thenable<void> { return Promise.resolve(); }
    updateCustomConfigurations(requestingProvider?: CustomConfigurationProvider1): Thenable<void> { return Promise.resolve(); }
    updateCustomBrowseConfiguration(requestingProvider?: CustomConfigurationProvider1): Thenable<void> { return Promise.resolve(); }
    provideCustomConfigurations(docUris: vscode.Uri[], batchId: number): Promise<void> { return Promise.resolve(); }
    logDiagnostics(): Promise<void> { return Promise.resolve(); }
    rescanFolder(): Promise<void> { return Promise.resolve(); }
    toggleReferenceResultsView(): void { }
    setCurrentConfigName(configurationName: string): Thenable<void> { return Promise.resolve(); }
    getCurrentConfigName(): Thenable<string> { return Promise.resolve(""); }
    getCurrentConfigCustomVariable(variableName: string): Thenable<string> { return Promise.resolve(""); }
    waitForTagParsing(timeout: number, token: vscode.CancellationToken): Promise<boolean> { return Promise.resolve(true); }
    getVcpkgInstalled(): Thenable<boolean> { return Promise.resolve(false); }
    getVcpkgEnabled(): Thenable<boolean> { return Promise.resolve(false); }
    getCurrentCompilerPathAndArgs(): Thenable<util.CompilerPathAndArgs | undefined> { return Promise.resolve(undefined); }
    getKnownCompilers(): Thenable<configs.KnownCompiler[] | undefined> { return Promise.resolve([]); }
    takeOwnership(document: vscode.TextDocument): void { }
    sendDidOpen(document: vscode.TextDocument): Promise<void> { return Promise.resolve(); }
    requestSwitchHeaderSource(rootUri: vscode.Uri, fileName: string, token: vscode.CancellationToken): Thenable<string> { return Promise.resolve(""); }
    getTranslationUnitSourceCandidates(uri: vscode.Uri, token: vscode.CancellationToken): Promise<GetTranslationUnitSourceCandidatesResult> {
        return Promise.resolve({ candidates: [], currentTranslationUnit: "" });
    }
    selectTranslationUnit(uri: vscode.Uri, translationUnit: string): Promise<void> { return Promise.resolve(); }
    updateActiveDocumentTextOptions(): void { }
    didChangeActiveEditor(editor?: vscode.TextEditor): Promise<void> { return Promise.resolve(); }
    foldAllInactiveRegions(): Promise<void> { return Promise.resolve(); }
    unfoldAllInactiveRegions(): Promise<void> { return Promise.resolve(); }
    restartIntelliSenseForFile(document: vscode.TextDocument): Promise<void> { return Promise.resolve(); }
    activate(): void { }
    selectionChanged(selection: Range): Promise<void> { return Promise.resolve(); }
    resetDatabase(): Promise<void> { return Promise.resolve(); }
    promptSelectIntelliSenseConfiguration(sender?: any): Promise<void> { return Promise.resolve(); }
    rescanCompilers(sender?: any): Promise<void> { return Promise.resolve(); }
    deactivate(): void { }
    pauseParsing(): Promise<void> { return Promise.resolve(); }
    resumeParsing(): Promise<void> { return Promise.resolve(); }
    PauseCodeAnalysis(): Promise<void> { return Promise.resolve(); }
    ResumeCodeAnalysis(): Promise<void> { return Promise.resolve(); }
    CancelCodeAnalysis(): Promise<void> { return Promise.resolve(); }
    handleConfigurationSelectCommand(): Promise<void> { return Promise.resolve(); }
    handleConfigurationProviderSelectCommand(): Promise<void> { return Promise.resolve(); }
    handleShowActiveCodeAnalysisCommands(): Promise<void> { return Promise.resolve(); }
    handleShowIdleCodeAnalysisCommands(): Promise<void> { return Promise.resolve(); }
    handleReferencesIcon(): Promise<void> { return Promise.resolve(); }
    handleConfigurationEditCommand(viewColumn?: vscode.ViewColumn): Promise<void> { return Promise.resolve(); }
    handleConfigurationEditJSONCommand(viewColumn?: vscode.ViewColumn): Promise<void> { return Promise.resolve(); }
    handleConfigurationEditUICommand(viewColumn?: vscode.ViewColumn): Promise<void> { return Promise.resolve(); }
    handleAddToIncludePathCommand(path: string): Promise<void> { return Promise.resolve(); }
    handleGoToDirectiveInGroup(next: boolean): Promise<void> { return Promise.resolve(); }
    handleGenerateDoxygenComment(args: DoxygenCodeActionCommandArguments | vscode.Uri | undefined): Promise<void> { return Promise.resolve(); }
    handleRunCodeAnalysisOnActiveFile(): Promise<void> { return Promise.resolve(); }
    handleRunCodeAnalysisOnOpenFiles(): Promise<void> { return Promise.resolve(); }
    handleRunCodeAnalysisOnAllFiles(): Promise<void> { return Promise.resolve(); }
    handleRemoveAllCodeAnalysisProblems(): Promise<void> { return Promise.resolve(); }
    handleRemoveCodeAnalysisProblems(refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> { return Promise.resolve(); }
    handleFixCodeAnalysisProblems(workspaceEdit: vscode.WorkspaceEdit, refreshSquigglesOnSave: boolean, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> { return Promise.resolve(); }
    handleDisableAllTypeCodeAnalysisProblems(code: string, identifiersAndUris: CodeAnalysisDiagnosticIdentifiersAndUri[]): Promise<void> { return Promise.resolve(); }
    handleCreateDeclarationOrDefinition(isCopyToClipboard: boolean, codeActionRange?: Range): Promise<void> { return Promise.resolve(); }
    handleExtractToFunction(extractAsGlobal: boolean): Promise<void> { return Promise.resolve(); }
    onInterval(): void { }
    dispose(): void {
        this.booleanEvent.dispose();
        this.stringEvent.dispose();
    }
    addFileAssociations(fileAssociations: string, languageId: string): void { }
    sendDidChangeSettings(): Promise<void> { return Promise.resolve(); }
    isInitialized(): boolean { return true; }
    getShowConfigureIntelliSenseButton(): boolean { return false; }
    setShowConfigureIntelliSenseButton(show: boolean): void { }
    addTrustedCompiler(path: string): Promise<void> { return Promise.resolve(); }
    getCopilotHoverProvider(): CopilotHoverProvider | undefined { return undefined; }
    getIncludes(uri: vscode.Uri, maxDepth: number): Promise<GetIncludesResult> { return Promise.resolve({} as GetIncludesResult); }
    getChatContext(uri: vscode.Uri, token: vscode.CancellationToken): Promise<ChatContextResult> { return Promise.resolve({} as ChatContextResult); }
    filesEncodingChanged(filesEncodingChanged: FilesEncodingChanged): void { }
    getCompletionContext(file: vscode.Uri, caretOffset: number, featureFlag: CopilotCompletionContextFeatures, maxSnippetCount: number, maxSnippetLength: number, doAggregateSnippets: boolean, token: vscode.CancellationToken): Promise<CopilotCompletionContextResult> { return Promise.resolve({} as CopilotCompletionContextResult); }
}
