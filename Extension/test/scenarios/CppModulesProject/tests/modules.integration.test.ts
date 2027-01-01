/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

/* eslint-disable @typescript-eslint/triple-slash-reference */
/// <reference path="../../../../vscode.d.ts" />

// Groundwork for IntelliSense support of C++20 modules importing
// (https://github.com/microsoft/vscode-cpptools/issues/6302).
//
// These tests cover the extension-side behavior that module based projects
// rely on today:
//  * module interface files (.cppm/.ixx) are recognized as C++ sources,
//  * the "C_Cpp.intelliSenseModuleSearchPath" setting feeds the module
//    interface file search directory to the IntelliSense engine, and module
//    imports are actually resolved through it (using checked-in .eifc module
//    interface files produced by the open-source EDG front end),
//  * module interface files are generated through the
//    "C_Cpp.intelliSenseModuleCompilerPath" command and regenerated when a
//    unit or one of its headers changes -- without the generation feeding on
//    its own writes when a watched directory covers the output directory,
//    and with a configured include directory watched recursively once a
//    build has created it,
//  * a compile_commands.json that contains GCC and Clang module related flags
//    does not prevent the language server from providing IntelliSense for the
//    project, and its entries are actually applied to the translation units
//    (verified through sentinel defines and hover assertions, not just
//    readiness),
//  * module related compiler arguments (GCC, Clang and MSVC spellings) are
//    accepted and delivered through the custom configuration provider path
//    (GCC and MSVC spellings; Clang is exercised through the
//    compile_commands.json suite above, not the provider). The verification
//    is effect-based but partial: a sentinel define travels in the same
//    `compilerArgs` array as the module flags, and the hover assertions prove
//    that `compilerArgs` reach the language server and are applied to the
//    translation unit. They do NOT verify each module switch individually: a
//    module flag dropped selectively (e.g. `-fmodules-ts` or `/reference`
//    removed while the sentinel define remains) would not be detected by
//    these tests. Per-flag assertions would require observing module
//    semantics, which are not available yet.
//
// No statement is made about the semantic understanding of module imports by
// the language server itself: that support is still in development and is
// tracked by the issue referenced above. When it ships, these tests are the
// place to add end-to-end module IntelliSense assertions.

import * as assert from 'assert';
import * as child_process from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { suite } from 'mocha';
import * as path from 'path';
import * as vscode from 'vscode';
import * as api from 'vscode-cpptools';
import * as apit from 'vscode-cpptools/out/testApi';
import * as config from '../../../../src/LanguageServer/configurations';
import * as util from '../../../../src/common';
import * as testHelpers from '../../../common/testHelpers';

/* **************************************************************************** */

function workspacePath(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder, 'workspace folder should be set.');

    return folder.uri.fsPath;
}

function toPosixPath(path: string): string {
    return path.replace(/\\/g, '/');
}

/** Whether a process with the given id is running. */
function isProcessRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

// The (empty) fake compiler binaries are checked in with the scenario assets,
// following the SimpleCppProject pattern, so that the language server does not
// probe a real compiler and the tests stay deterministic across machines.
// MSVC-style compilers (cl) use the .exe suffix on every platform.
function fakeCompilerPath(name: string, exeOnAllPlatforms?: boolean): string {
    const suffix: string = exeOnAllPlatforms || process.platform === 'win32' ? ".exe" : "";
    return toPosixPath(`${workspacePath()}/bin/${name}${suffix}`);
}

// The directories of these files are created on demand by util.writeFileText,
// but only when the path uses native separators, hence path.join here. The
// contents written to the JSON files use posix paths (see toPosixPath).
function compileCommandsPath(): string {
    return path.join(workspacePath(), 'build', 'compile_commands.json');
}

function cppPropertiesPath(): string {
    return path.join(workspacePath(), '.vscode', 'c_cpp_properties.json');
}

async function changeCppProperties(cppProperties: config.ConfigurationJson, _disposables: vscode.Disposable[]): Promise<void> {
    // Close any editors still open (or restored from a previous test run)
    // before switching configurations: reopening an already parsed document
    // need not emit another IntelliSenseReady notification, which the tests
    // below rely on when they open their files fresh.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    await util.writeFileText(cppPropertiesPath(), JSON.stringify(cppProperties));
    const contents: string = await util.readFileText(cppPropertiesPath());
    console.log("    wrote c_cpp_properties.json: " + contents);

    // Sleep for 4000ms for file watcher
    return new Promise(r => setTimeout(r, 4000));
}

async function openAndAwaitIntelliSenseReady(cpptools: apit.CppToolsTestApi, disposables: vscode.Disposable[], filename: string): Promise<vscode.TextDocument> {
    const filePath: string = workspacePath() + "/" + filename;

    const testHook: apit.CppToolsTestHook = cpptools.getTestHook();
    const testResult: Promise<void> = new Promise<void>((resolve, reject) => {
        disposables.push(testHook.IntelliSenseStatusChanged(result => {
            result = result as apit.IntelliSenseStatus;
            if (result.filename === filename && result.status === apit.Status.IntelliSenseReady) {
                resolve();
            }
        }));
        setTimeout(() => { reject(new Error(`timeout waiting for IntelliSenseReady: ${filename}`)); }, testHelpers.defaultTimeout);
    });

    const document: vscode.TextDocument = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(document);
    await testResult;
    return document;
}

// Verifies, through IntelliSense, that a symbol resolves at its use: hovering
// over the use of a symbol resolves if and only if its declaration is visible
// to the language server. For sentinel defines this observes the *effect* of
// the delivered configuration; for imported symbols it observes that the
// module interface file was found and imported.
async function assertHoverResolves(document: vscode.TextDocument, useStatement: string, symbol: string): Promise<void> {
    const text: string = document.getText();
    const useIndex: number = text.indexOf(useStatement);
    assert.ok(useIndex >= 0, `use statement not found in document: ${useStatement}`);
    const symbolOffsetInUse: number = useStatement.indexOf(symbol);
    assert.ok(symbolOffsetInUse >= 0, `symbol not found in use statement: ${symbol}`);

    // +1 to hover from inside the token.
    const position: vscode.Position = document.positionAt(useIndex + symbolOffsetInUse + 1);

    // The hover can lag slightly behind IntelliSenseReady; retry for a while.
    const deadline: number = Date.now() + testHelpers.defaultTimeout;
    while (Date.now() < deadline) {
        const hovers: vscode.Hover[] = <vscode.Hover[]> await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, position);
        if (hovers.length > 0) {
            return;
        }
        await testHelpers.delay(500);
    }
    assert.fail(`hover did not resolve '${symbol}' -- its declaration was not applied to ${document.uri.fsPath}`);
}

async function assertSentinelDefineApplied(document: vscode.TextDocument, useStatement: string, symbol: string): Promise<void> {
    await assertHoverResolves(document, useStatement, symbol);
}

// The diagnostics that indicate the language server cannot READ the
// checked-in module interface files (a future build no longer understands
// their format; module file format version churn). The semantic
// assertions of the import resolution and recovery tests are dynamically
// skipped in that case, while missing-file diagnostics still fail.
function moduleFileUnreadableDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
    return vscode.languages.getDiagnostics(document.uri).filter(d =>
        /module file.*(invalid|corrupt|unsupported|not a valid|could not (?:be )?(?:read|open))|unsupported version/i.test(d.message));
}

/* **************************************************************************** */

interface CompileCommandEntry {
    directory: string;
    arguments: string[];
    file: string;
}

// GCC spellings of the C++20 module related compiler flags. "-fmodules-ts" is
// the module flag GCC accepts (verified against g++; GCC 15 rejects
// "-fmodules-c++20"). Clang-only options such as "-fprebuilt-module-path" and
// "-fmodule-file" are deliberately NOT included here: GCC rejects the former,
// and "-fmodule-file" is a D language option in GCC.
function gccModuleArgs(): string[] {
    return ["-std=c++20", "-fmodules-ts"];
}

// Clang spellings of the C++20 module related compiler flags, kept separate
// from the GCC set because the two compilers accept different options
// ("-fmodules-ts" does not exist in Clang; "-fprebuilt-module-path" and
// "-fmodule-file" do not exist in GCC).
function clangModuleArgs(pcmDir: string): string[] {
    return [
        "-std=c++20",
        "-fmodules",
        `-fprebuilt-module-path=${pcmDir}`,
        `-fmodule-file=math=${pcmDir}/math.pcm`
    ];
}

function compileCommandEntry(file: string, compilerPath: string, moduleArgs: string[], extraArgs: string[] = []): CompileCommandEntry {
    const root: string = toPosixPath(workspacePath());
    const objectFile: string = `${root}/build/${file.replace(/\.[^.]+$/, "")}.o`;
    return {
        directory: root,
        arguments: [compilerPath, ...moduleArgs, ...extraArgs, "-c", "-o", objectFile, file],
        file: file
    };
}

async function writeCompileCommands(entries: CompileCommandEntry[]): Promise<void> {
    await util.writeFileText(compileCommandsPath(), JSON.stringify(entries, null, 2));
    console.log("    wrote build/compile_commands.json for: " + entries.map(entry => entry.file).join(", "));
}

/* **************************************************************************** */

// MSVC spellings of the C++20 module related compiler arguments, as used by
// the (currently MSVC-only) modules IntelliSense workaround. Note the
// ":angle" suffix on /headerUnit: header unit mappings require an :angle or
// :quote suffix in actual MSVC module builds.
function msvcModuleArgs(): string[] {
    const ifcDir: string = `${toPosixPath(workspacePath())}/build/ifc`;
    return [
        "/ifcSearchDir",
        ifcDir,
        "/reference",
        `math=${ifcDir}/math.ifc`,
        "/headerUnit:angle",
        `std=${ifcDir}/std.ifc`,
        "/stdIfcDir",
        ifcDir
    ];
}

/* **************************************************************************** */

// The module interface files (.eifc, the IntelliSense engine's own module
// interface file format) for the "math" and "geometry" modules are checked in
// with the assets. They were produced with the open-source EDG front end
// (https://github.com/edgcpp/compiler) using --module_interface; see
// https://github.com/microsoft/vscode-cpptools/issues/6302.
function moduleFilesDir(): string {
    return toPosixPath(`${workspacePath()}/moduleFiles`);
}

// The directory into which the module interface compiler generates the module
// interface files (also the directory named by
// "C_Cpp.intelliSenseModuleSearchPath").
function generatedModulesDir(): string {
    return toPosixPath(`${workspacePath()}/generatedModules`);
}

// A configured include directory of the module interface compiler (see the
// suite settings) that does not exist when the language server starts. It
// lies OUTSIDE the workspace: while a unit has unknowable dependencies, the
// workspace root is watched recursively (see the self-triggering test),
// which would mask whether the include directory's own watcher works.
function lateIncludeDirectory(): string {
    return path.join(os.tmpdir(), "cpptools-cppmodules-late-include");
}

// Delete the late include directory with whatever it holds. Several tests
// put their own files there (see the during-generation tests), and a run
// that was interrupted may have left any of them behind: a leftover must
// not fail the next run's setup -- which would skip the whole suite.
async function removeLateIncludeDirectory(): Promise<void> {
    fs.rmSync(lateIncludeDirectory(), { recursive: true, force: true });
}

// Write the fake module interface "compiler": a script that produces the
// checked-in .eifc module interface files in its working directory (which the
// extension sets to the module search path directory). The real feature
// invokes an "eccp" command built from the open-source EDG front end; the
// fake stands in for it so that the orchestration (detection, generation,
// environment, and import resolution) is exercised end to end in CI.
// The copied files' last-write timestamps are refreshed afterwards: Windows
// "copy" (and "cp -p") preserve the fixtures' timestamps, but the generation
// requires each output to have been (re)written by the invocation.
async function writeFakeModuleCompiler(): Promise<string> {
    const fixturesDir: string = moduleFilesDir();
    const scriptPath: string = fakeModuleCompilerPath();
    if (process.platform === 'win32') {
        await util.writeFileText(scriptPath, `@echo off\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
    } else {
        await util.writeFileText(scriptPath, `#!/bin/sh\ncp "${fixturesDir}"/*.eifc "$PWD/"\ntouch "$PWD"/*.eifc\n`);
        await util.chmodAsync(scriptPath, '755');
    }
    return scriptPath;
}

function fakeModuleCompilerPath(): string {
    return path.join(workspacePath(), 'build', process.platform === 'win32' ? 'fakeModuleCompiler.cmd' : 'fakeModuleCompiler.sh');
}

// The fake module interface "compiler" of the during-generation test. Like a
// real compilation, it produces the module interface file of the DECLARED
// module (parsed from the unit's "export module" line: the checked-in
// fixtures of the "math" and "geometry" modules, the "math" fixture for any
// other module), with a fresh timestamp as writeFakeModuleCompiler does, and
// it reads the given headers: their state at the invocation is appended to a
// log outside the workspace -- after the path of the unit compiled -- so
// that a test can tell what a unit's module interface file was generated
// from, and by which compilation. The unit is the last argument (see the
// compiler invocation in moduleInterfaceCompiler).
//
// The "lingering" unit, when given, is compiled slowly and announces the
// start of its compilation in a file: the units are examined in path order
// (see findModuleInterfaceFiles), so a unit sorting last is the last one
// compiled in a pass, and a test can place an edit at a defined point of the
// generation from its announcement.
async function writeHeaderRecordingModuleCompiler(headers: string[], logFile: string,
    lingering?: { moduleName: string; startedFile: string }): Promise<void> {
    const fixturesDir: string = moduleFilesDir();
    const scriptPath: string = fakeModuleCompilerPath();
    if (process.platform === 'win32') {
        const lingeringLines: string[] = lingering === undefined ? [] : [
            `if /i "!module!"=="${lingering.moduleName}" (`,
            `  echo started>"${lingering.startedFile}"`,
            // About two seconds: "ping" waits a second between its pings.
            "  ping -n 3 127.0.0.1 >nul",
            ")"
        ];
        await util.writeFileText(scriptPath, [
            "@echo off",
            "setlocal enabledelayedexpansion",
            "set \"source=\"",
            "for %%a in (%*) do set \"source=%%~a\"",
            "set \"module=\"",
            "for /f \"tokens=3\" %%m in ('findstr /r /c:\"^export module\" \"!source!\"') do set \"module=%%m\"",
            "if \"!module:~-1!\"==\";\" set \"module=!module:~0,-1!\"",
            `if exist "${fixturesDir}\\!module!.eifc" (`,
            `  copy /Y "${fixturesDir}\\!module!.eifc" "%CD%\\!module!.eifc" >nul`,
            ") else (",
            `  copy /Y "${fixturesDir}\\math.eifc" "%CD%\\!module!.eifc" >nul`,
            ")",
            // A fresh timestamp: the generation requires the output to have
            // been (re)written by the invocation, and "copy" preserves the
            // fixture's.
            "copy /b \"%CD%\\!module!.eifc\"+,, >nul",
            `echo -->>"${logFile}"`,
            `>>"${logFile}" echo !source!`,
            ...headers.map((header: string): string => `if exist "${header}" (type "${header}" >> "${logFile}") else (echo missing>>"${logFile}")`),
            ...lingeringLines
        ].join("\r\n") + "\r\n");
    } else {
        const lingeringLines: string[] = lingering === undefined ? [] : [
            `if [ "$module" = "${lingering.moduleName}" ]; then`,
            `  echo started > "${lingering.startedFile}"`,
            "  sleep 2",
            "fi"
        ];
        await util.writeFileText(scriptPath, [
            "#!/bin/sh",
            'source=""',
            'for a in "$@"; do source="$a"; done',
            // The LAST declaration, like the Windows variant below: a
            // conditionally ambiguous unit resolves to the one at the end.
            `module="$(grep '^export module' "$source" | tail -n 1 | awk '{print $3}' | tr -d ';')"`,
            `if [ -f "${fixturesDir}/$module.eifc" ]; then cp "${fixturesDir}/$module.eifc" "$PWD/$module.eifc"; else cp "${fixturesDir}/math.eifc" "$PWD/$module.eifc"; fi`,
            `echo "--" >> "${logFile}"`,
            `echo "$source" >> "${logFile}"`,
            ...headers.map((header: string): string => `if [ -f "${header}" ]; then cat "${header}" >> "${logFile}"; else echo "missing" >> "${logFile}"; fi`),
            ...lingeringLines
        ].join("\n") + "\n");
        await util.chmodAsync(scriptPath, '755');
    }
}

// Write a fake module interface "compiler" that writes where the front end
// is asked to ("--create_module_interface <file>", see the staging in
// moduleInterfaceCompiler.ts), publishing nothing itself: the generator
// renames the completed file into the output directory. Like the EDG front
// end, it runs with the output directory as its working directory. Without
// the request it writes into the working directory, like the default fake.
// It counts its invocations in the given file (outside the workspace).
async function writeStagedModuleCompiler(counterFile: string): Promise<void> {
    const fixturesDir: string = moduleFilesDir();
    const scriptPath: string = fakeModuleCompilerPath();
    if (process.platform === 'win32') {
        await util.writeFileText(scriptPath, [
            "@echo off",
            "setlocal enabledelayedexpansion",
            "set \"source=\"",
            "set \"output=\"",
            ":next",
            "if \"%~1\"==\"\" goto run",
            // Not inside a parenthesized block: "%~1" would be expanded
            // before the "shift" below takes effect.
            "if /i not \"%~1\"==\"--create_module_interface\" goto arg",
            "shift",
            "set \"output=%~1\"",
            "shift",
            "goto next",
            ":arg",
            "set \"source=%~1\"",
            "shift",
            "goto next",
            ":run",
            `echo invoked>>"${counterFile}"`,
            "set \"module=\"",
            "for /f \"tokens=3\" %%m in ('findstr /r /c:\"^export module\" \"!source!\"') do set \"module=%%m\"",
            "if \"!module:~-1!\"==\";\" set \"module=!module:~0,-1!\"",
            "if not defined output set \"output=%CD%\\!module!.eifc\"",
            `if exist "${fixturesDir}\\!module!.eifc" (`,
            `  copy /Y "${fixturesDir}\\!module!.eifc" "!output!" >nul`,
            ") else (",
            `  copy /Y "${fixturesDir}\\math.eifc" "!output!" >nul`,
            ")",
            // "copy" preserves the fixture's timestamp: the file must look
            // written by this invocation. The self-concatenation refreshes
            // a file in the CURRENT directory only -- hence the pushd.
            "for %%F in (\"!output!\") do (",
            "  pushd \"%%~dpF\"",
            "  copy /b \"%%~nxF\"+,, >nul",
            "  popd",
            ")",
            "exit /b 0"
        ].join("\r\n") + "\r\n");
    } else {
        await util.writeFileText(scriptPath, [
            "#!/bin/sh",
            'source=""',
            'output=""',
            'while [ $# -gt 0 ]; do',
            '  case "$1" in',
            '    --create_module_interface) shift; output="$1" ;;',
            '    *) source="$1" ;;',
            '  esac',
            '  shift',
            'done',
            `echo invoked>>"${counterFile}"`,
            `module="$(grep '^export module' "$source" | tail -n 1 | awk '{print $3}' | tr -d ';')"`,
            '[ -z "$output" ] && output="$PWD/$module.eifc"',
            `if [ -f "${fixturesDir}/$module.eifc" ]; then cp "${fixturesDir}/$module.eifc" "$output"; else cp "${fixturesDir}/math.eifc" "$output"; fi`,
            'touch "$output"',
            "exit 0"
        ].join("\n") + "\n");
        await util.chmodAsync(scriptPath, '755');
    }
}

// Write a fake module interface "compiler" like the default one (see
// writeFakeModuleCompiler), whose "--preprocess" pass reports reading the
// given files, as the line markers of a preprocessed unit: the files the
// front end found through include paths of its own, which the generator's
// dependency scan cannot resolve.
async function writeImplicitHeaderModuleCompiler(headers: string[]): Promise<void> {
    const fixturesDir: string = moduleFilesDir();
    const scriptPath: string = fakeModuleCompilerPath();
    if (process.platform === 'win32') {
        await util.writeFileText(scriptPath, [
            "@echo off",
            "setlocal",
            "set \"preprocess=\"",
            ":next",
            "if \"%~1\"==\"\" goto run",
            "if /i \"%~1\"==\"--preprocess\" set \"preprocess=1\"",
            "shift",
            "goto next",
            ":run",
            // Not inside a parenthesized block: a path may hold parentheses.
            "if defined preprocess goto preprocess",
            `copy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul`,
            'for %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul',
            "exit /b 0",
            ":preprocess",
            // Spelled as the front end spells a file name in a line marker: a backslash escaped with a backslash.
            ...headers.map((header: string): string => `echo #line 1 "${header.replace(/\\/g, "\\\\")}"`),
            "exit /b 0"
        ].join("\r\n") + "\r\n");
    } else {
        await util.writeFileText(scriptPath, [
            "#!/bin/sh",
            'for a in "$@"; do',
            '  if [ "$a" = "--preprocess" ]; then',
            ...headers.map((header: string): string => `    printf '#line 1 "%s"\\n' "$(printf '%s' "${header}" | sed 's/\\\\/\\\\\\\\/g')"`),
            "    exit 0",
            "  fi",
            "done",
            `cp "${fixturesDir}"/*.eifc "$PWD/"`,
            'touch "$PWD"/*.eifc',
            "exit 0"
        ].join("\n") + "\n");
        await util.chmodAsync(scriptPath, '755');
    }
}

/* **************************************************************************** */

// Wait for a generation in progress (or debounced) to become QUIESCENT: the
// generation is asynchronous and debounced, and the fake compiler rewrites
// the module interface files on every invocation, so a test that returns
// while a generation is still pending can see its files recreated or its
// predecessor's generation interfere with it. Quiescence is observed as the
// output file's timestamp staying unchanged for longer than the generation
// debounce: an output rewritten by a pending generation resets the
// observation.
/**
 * The modification time of the given module interface file, or undefined
 * while it does not exist. On Linux/macOS the generation moves an existing
 * output aside while the compiler runs (see moduleInterfaceCompiler.ts), so
 * a module interface file can be briefly absent while a generation is in
 * progress: the waits below treat that as a change still in progress rather
 * than fail.
 */
function mtimeOfModuleFile(moduleFile: string): number | undefined {
    try {
        return fs.statSync(moduleFile).mtimeMs;
    } catch {
        return undefined;
    }
}

async function awaitGenerationQuiescence(moduleFile: string, context: string): Promise<void> {
    const deadline: number = Date.now() + testHelpers.defaultTimeout;
    let lastMtime: number | undefined;
    let stableSince: number = Date.now();
    while (Date.now() < deadline) {
        // An output that does not exist at the moment is a generation in
        // progress (see mtimeOfModuleFile): the stability timer restarts,
        // and quiescence is not declared until the file is back and its
        // timestamp has stayed unchanged.
        const mtime: number | undefined = mtimeOfModuleFile(moduleFile);
        if (mtime === undefined || mtime !== lastMtime) {
            lastMtime = mtime;
            stableSince = Date.now();
        }
        if (mtime !== undefined && Date.now() - stableSince > 3000) {
            return;
        }
        await testHelpers.delay(500);
    }
    assert.fail(`module interface file generation did not become quiescent ${context}: ${moduleFile}`);
}

// Wait for the generation to be IDLE: no run in progress, none pending, and
// none about to start from a deferred output. A run holds its lock
// directory (in the output directory) from its start to its end, and a
// pending run starts within the regeneration debounce, so the lock
// directory -- or one of its renamed variants -- staying absent for longer
// than the debounce means that no run is in progress. Unlike an output
// file's timestamp (awaitGenerationQuiescence), this does not depend on the
// compiler rewriting the output: the IntelliSense engine keeps the module
// interface files it has read open.
//
// That is not the whole of it, though. A generation that found an output in
// use leaves a regeneration with the language server STOPPED pending: it
// starts once no generation found an output in use for the restart quiet
// period -- up to that long after the last generation --, takes the lock,
// and the recreated clients' startup generation takes it again. Lock
// absence alone said "idle" while that was still pending, and the next test
// restored the compiler or changed the inputs under the run that followed.
// Every run rewrites the generation metadata (even one that skips every
// unit), so the metadata's modification time is when the last run ended:
// idle also requires that no run ended within the quiet period (plus the
// debounce) -- a run that starts meanwhile takes the lock, and the
// observation begins anew.
/** Whether a generation holds its lock directory (in the output directory): a run does from its start to its end. */
function generationLockHeld(): boolean {
    const lockDirPrefix: string = ".cpptools-module-generation.lock";
    return fs.readdirSync(generatedModulesDir()).some((name: string): boolean => name.startsWith(lockDirPrefix));
}

/** When the last generation run ended: the modification time of the metadata every run rewrites (undefined before the first run). */
function lastGenerationEndTime(): number | undefined {
    try {
        return fs.statSync(path.join(generatedModulesDir(), ".cpptools-module-generation.json")).mtimeMs;
    } catch {
        return undefined;
    }
}

async function awaitGenerationIdle(context: string): Promise<void> {
    const debounceMs: number = 2000;
    // The product's restart quiet period (DefaultClient.moduleFileServerRestartQuietPeriodMs): how long no generation may find an output in use before the language server is stopped for the regeneration that was pending.
    const restartQuietPeriodMs: number = 10000;
    // How long no run may have ended for a pending stopped-server regeneration to have started (and been seen by the lock) or not to exist.
    const quietAfterLastRunMs: number = restartQuietPeriodMs + debounceMs + 1500;
    const deadline: number = Date.now() + testHelpers.defaultTimeout;
    let idleSince: number | undefined;
    while (Date.now() < deadline) {
        const now: number = Date.now();
        const lastRunEnded: number | undefined = lastGenerationEndTime();
        if (generationLockHeld()) {
            idleSince = undefined;
        } else if (idleSince === undefined) {
            idleSince = now;
        } else if (now - idleSince > debounceMs + 1500
            && (lastRunEnded === undefined || now - lastRunEnded > quietAfterLastRunMs)) {
            // No lock for longer than the debounce, and no run ended within
            // a quiet period: nothing is pending that would still start.
            return;
        }
        await testHelpers.delay(250);
    }
    assert.fail(`module interface file generation did not become idle ${context}`);
}

// Waits (bounded) for the regeneration that a change triggers, as observed
// through the given module interface file: the fake compiler rewrites the
// module interface files on every invocation. Returns whether the file was
// rewritten in time. An output that does not exist at the moment (moved
// aside by a generation in progress, see mtimeOfModuleFile) counts as still
// pending, never as regenerated.
async function waitForModuleFileRegeneration(moduleFile: string, mtimeBefore: number): Promise<boolean> {
    const deadline: number = Date.now() + testHelpers.defaultTimeout;
    while (Date.now() < deadline) {
        const mtime: number | undefined = mtimeOfModuleFile(moduleFile);
        if (mtime !== undefined && mtime !== mtimeBefore) {
            return true;
        }
        await testHelpers.delay(250);
    }
    return false;
}

// Like waitForModuleFileRegeneration, asserting the regeneration and waiting
// for the generation to be idle again.
async function awaitModuleFileRegeneration(moduleFile: string, mtimeBefore: number, context: string): Promise<void> {
    assert.ok(await waitForModuleFileRegeneration(moduleFile, mtimeBefore), `expected a regeneration ${context}: ${moduleFile}`);
    await awaitGenerationIdle(context);
}

/** Observes the language server restarts of this extension host (see startLanguageServerMonitor). */
interface LanguageServerMonitor {
    /** The process ids of the language servers seen so far. */
    serverPids: Set<string>;
    /** Waits until the given number of language server processes was seen. */
    awaitServerPids(count: number, context: string): Promise<void>;
    /** Stops the monitor. */
    stop(): void;
}

/**
 * Observes language server restarts: every restart starts a new server
 * process. The restarts are seen through the "cpptools.exe" server
 * processes that are children of this extension host (a readiness
 * notification is not restart-specific -- the IntelliSense refresh after a
 * generation re-parses the open documents too): a monitor lists their
 * process ids as they come and go. Windows only, like the server's name.
 */
function startLanguageServerMonitor(): LanguageServerMonitor {
    const serverPids: Set<string> = new Set<string>();
    const monitor: child_process.ChildProcess = child_process.spawn("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command",
            `$parent = ${process.pid}; ` +
            `while ($true) { Get-CimInstance Win32_Process -Filter "Name = 'cpptools.exe'" | ` +
            `Where-Object { $_.ParentProcessId -eq $parent } | ForEach-Object { [Console]::Out.WriteLine($_.ProcessId) }; ` +
            `Start-Sleep -Milliseconds 300 }`],
        { stdio: ["ignore", "pipe", "ignore"] });
    monitor.stdout?.setEncoding("utf8");
    // The monitor prints one process id per line, and a chunk of its output
    // need not hold whole lines: "12345\r\n" may arrive as "123" and
    // "45\r\n". Only complete lines are taken -- the unfinished rest is kept
    // for the next chunk. (Split, "123" and "45" were taken for two
    // process ids that do not exist: a wait for a restart was satisfied
    // without one, or a "no restart" assertion failed.)
    let pendingLine: string = "";
    monitor.stdout?.on("data", (data: string) => {
        pendingLine += data;
        let end: number = pendingLine.indexOf("\n");
        while (end >= 0) {
            const line: string = pendingLine.substring(0, end).trim();
            pendingLine = pendingLine.substring(end + 1);
            if (/^\d+$/.test(line)) {
                serverPids.add(line);
            }
            end = pendingLine.indexOf("\n");
        }
    });
    return {
        serverPids,
        // Waits until the given number of language server processes was seen.
        awaitServerPids: async (count: number, context: string): Promise<void> => {
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < deadline && serverPids.size < count) {
                await testHelpers.delay(250);
            }
            assert.ok(serverPids.size >= count, `expected ${count} language server process(es) ${context}; saw: ${[...serverPids].join(", ")}`);
        },
        stop: (): void => {
            monitor.kill();
        }
    };
}

/* **************************************************************************** */

// This suite runs first, before any other suite has opened a file: the module
// search path setting is only read when the language server is started (the
// language server process is spawned on the first opened C++ file), so the
// workspace settings file has to be in place before then.
// Wait for the startup module interface file generation to complete and
// become quiescent: the generation is asynchronous and debounced after
// client initialization, so the suite must not start before the outputs
// exist -- and a generation still in flight (or scheduled) could recreate
// a file that a test deletes, falsely satisfying the regeneration test
// without the watcher working. Quiescence is observed as the output file's
// timestamp staying unchanged for longer than the generation debounce.
async function awaitStartupGeneration(): Promise<void> {
    const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
    const deadline: number = Date.now() + testHelpers.defaultTimeout;
    while (Date.now() < deadline && !util.checkFileExistsSync(mathModuleFile)) {
        await testHelpers.delay(500);
    }
    assert.ok(util.checkFileExistsSync(mathModuleFile), `expected generated module interface file: ${mathModuleFile}`);
    await awaitGenerationQuiescence(mathModuleFile, "at startup");
}

suite("module import resolution through C_Cpp.intelliSenseModuleCompilerPath", function(): void {
    let cpptools: apit.CppToolsTestApi;
    const disposables: vscode.Disposable[] = [];

    suiteSetup(async function(): Promise<void> {
        // Write the fake module interface compiler and the workspace settings
        // that configure module interface file generation and the module
        // search path, then wait for VS Code to pick up the settings file
        // before any file is opened.
        const compilerPath: string = await writeFakeModuleCompiler();
        // The late include directory must not exist when the language
        // server starts (a previous, interrupted run may have left it).
        await removeLateIncludeDirectory();
        await util.writeFileText(path.join(workspacePath(), '.vscode', 'settings.json'),
            JSON.stringify({
                "C_Cpp.intelliSenseModuleCompilerPath": compilerPath,
                "C_Cpp.intelliSenseModuleSearchPath": generatedModulesDir(),
                // A directory VS Code's recursive watchers -- the workspace
                // module file watcher included -- do not report (see the
                // watcher-exclusion test).
                "files.watcherExclude": { "**/excluded/**": true },
                // A configured include directory of the module interface
                // compiler that does not exist when the language server
                // starts (see the self-triggering test): a build may create
                // an include directory only later.
                "C_Cpp.intelliSenseModuleCompilerArgs": ["--include_directory", lateIncludeDirectory()]
            }));
        await testHelpers.delay(4000);

        cpptools = await apit.getCppToolsTestApi(api.Version.v2) ?? assert.fail('Could not get CppToolsTestApi');
        disposables.push(cpptools);

        await writeCompileCommands([
            // The sentinel define carried by main.cpp's entry lets the test
            // verify that the database entry was applied.
            compileCommandEntry("main.cpp", fakeCompilerPath("gcc"), gccModuleArgs(), ["-DCPPMODULES_COMPILE_COMMANDS_SENTINEL=1"]),
            compileCommandEntry("math.cppm", fakeCompilerPath("gcc"), gccModuleArgs()),
            compileCommandEntry("math.ixx", fakeCompilerPath("gcc"), gccModuleArgs())
        ]);

        await changeCppProperties({
            configurations: [
                {
                    name: "GCC C++20 modules",
                    compileCommands: [compileCommandsPath()],
                    intelliSenseMode: "gcc-x64",
                    cppStandard: "c++20"
                }
            ],
            version: 4
        },
        disposables);

        // The configuration change above may re-schedule the generation
        // (the effective C++ standard changed): await the startup
        // generation's completion before any test runs.
        await awaitStartupGeneration();
    });

    suiteTeardown(async function(): Promise<void> {
        disposables.forEach(d => d.dispose());
        await util.deleteFile(path.join(workspacePath(), '.vscode', 'settings.json'));
    });

    test("generation does not feed on its own writes when a watched directory covers the output directory", async function(): Promise<void> {
        // The feedback loop this guards against: a unit with UNKNOWABLE
        // dependencies (a macro include) recompiles on EVERY run, and the
        // directories searched for quoted includes -- here the workspace
        // root, where the interface sources live -- are then watched
        // recursively. That watcher covers the output directory
        // (generatedModules/, inside the workspace), so every file a
        // generation writes there -- its module interface files, the
        // metadata, the lock, and the compiler's by-products -- raises an
        // event that must NOT schedule another generation. If any of them
        // did, each run would schedule the next one forever. The fake
        // compiler below counts its invocations (in a file outside the
        // watched tree) and leaves such by-products behind.
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_generation_probe.inc");
        const counterFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-generation-count.txt");
        const byProducts: string[] = ["math.o", "math.ti"];
        const invocationCount: () => number = (): number => {
            try {
                return fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter((line: string): boolean => line.trim() !== "").length;
            } catch {
                return 0;
            }
        };
        // Waits for the generation a change triggers: until the compiler has
        // been invoked again, and until the generation is idle afterwards.
        // Returns the invocation count once idle.
        const awaitTriggeredGeneration: (context: string) => Promise<number> = async (context: string): Promise<number> => {
            const invocationsBefore: number = invocationCount();
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < deadline && invocationCount() <= invocationsBefore) {
                await testHelpers.delay(250);
            }
            assert.ok(invocationCount() > invocationsBefore, `expected the module interface compiler to be invoked ${context}`);
            await awaitGenerationIdle(context);
            return invocationCount();
        };
        const originalSource: string = await util.readFileText(mathSource);
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        try {
            fs.writeFileSync(counterFile, "");
            const fixturesDir: string = moduleFilesDir();
            // The by-products stay on disk for a moment, as a real
            // compilation's do: a file created and deleted within the same
            // watcher event batch is coalesced away before the extension
            // sees either event, which would hide the very loop this test
            // must detect.
            if (process.platform === "win32") {
                await util.writeFileText(compilerScript,
                    `@echo off\r\necho invoked>>"${counterFile}"\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\necho object>"%CD%\\math.o"\r\necho instantiations>"%CD%\\math.ti"\r\nping -n 3 127.0.0.1 >nul\r\n`);
            } else {
                await util.writeFileText(compilerScript,
                    `#!/bin/sh\necho invoked>>"${counterFile}"\ncp "${fixturesDir}"/*.eifc "$PWD/"\ntouch "$PWD"/*.eifc\necho object>"$PWD/math.o"\necho instantiations>"$PWD/math.ti"\nsleep 2\n`);
                await util.chmodAsync(compilerScript, '755');
            }

            // Give the unit a macro-included header: the dependency is
            // unknowable, so the unit recompiles on every run and the
            // workspace root is watched recursively from now on.
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            await util.writeFileText(mathSource,
                `module;\n#define MATH_GENERATION_PROBE_HEADER "math_generation_probe.inc"\n#include MATH_GENERATION_PROBE_HEADER\n\n${originalSource}`);

            // The source change triggers a generation...
            await awaitTriggeredGeneration("after the interface source changed");
            // ...whose by-products do not linger in the output directory.
            for (const byProduct of byProducts) {
                assert.ok(!util.checkFileExistsSync(path.join(generatedModulesDir(), byProduct)), `expected the generator to remove its compiler by-product: ${byProduct}`);
            }

            // Editing the macro-included header schedules a regeneration,
            // through the recursive watcher of the source directory...
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test (edited)\n");
            const settledInvocations: number = await awaitTriggeredGeneration("after the macro-included header changed");

            // ...and NOTHING schedules another one: the generation's own
            // writes into the watched output directory are ignored. Observe
            // the compiler for longer than several regeneration debounces
            // (the idle wait above has already spanned one).
            await testHelpers.delay(4000);
            assert.strictEqual(invocationCount(), settledInvocations,
                "the generation fed on its own writes into the watched output directory (module interface files, metadata, lock, or compiler by-products)");

            // A configured include directory that did not exist when its
            // watcher was created is watched as a file. A build creates it
            // now: the creation itself schedules a regeneration...
            fs.mkdirSync(lateIncludeDirectory());
            await util.writeFileText(path.join(lateIncludeDirectory(), "late.h"), "// created by the test\n");
            await awaitTriggeredGeneration("after the late include directory appeared");
            // ...after which the directory must be watched RECURSIVELY:
            // editing a file inside it schedules a regeneration too. (With
            // the original per-file watcher retained, nothing would see the
            // edit and the generated modules would go stale.)
            await util.writeFileText(path.join(lateIncludeDirectory(), "late.h"), "// edited by the test\n");
            await awaitTriggeredGeneration("after a header inside the late include directory changed");
        } finally {
            // Restore the sources and the compiler for the remaining tests,
            // and let the regeneration the restores trigger run to
            // completion before the test returns.
            const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
            const beforeRestore: number = mtimeOfModuleFile(mathModuleFile) ?? 0;
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== "win32") {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(mathSource, originalSource);
            await util.deleteFile(probeHeader);
            await removeLateIncludeDirectory();
            for (const byProduct of byProducts) {
                await util.deleteFile(path.join(generatedModulesDir(), byProduct));
            }
            await util.deleteFile(counterFile);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the self-triggering test were restored");
        }
    });

    test("a dependency under a watcher-excluded directory still triggers a regeneration", async function(): Promise<void> {
        // VS Code applies "files.watcherExclude" to every RECURSIVE watcher of
        // the workspace -- the workspace module file watcher included
        // ("**/excluded/**" is excluded in this workspace). A header there
        // raises no event in it, so a module interface unit that includes
        // the header would never be regenerated after an edit of it. Such a
        // dependency is watched per file (per-file watchers are not subject
        // to the exclusions) and, as a safety net, polled: no watcher
        // reports a path under a pattern that was added while the window was
        // open -- as in this test, where the pattern reaches the setting
        // only at runtime. The poll detects the edit here.
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const geometryModuleFile: string = path.join(generatedModulesDir(), "geometry.eifc");
        const excludedDirectory: string = path.join(workspacePath(), "excluded");
        const header: string = path.join(excludedDirectory, "geometry_config.h");
        const mtimeOfGeometryModule: () => number = (): number => mtimeOfModuleFile(geometryModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(geometrySource);
        try {
            const beforeInclude: number = mtimeOfGeometryModule();
            await util.writeFileText(header, "#define GEOMETRY_CONFIGURED 1\n");
            await util.writeFileText(geometrySource, `module;\n#include "excluded/geometry_config.h"\n\n${originalSource}`);
            // The unit's own change is reported by the workspace watcher:
            // the regeneration it triggers starts watching and polling the
            // header...
            await awaitModuleFileRegeneration(geometryModuleFile, beforeInclude, "after the unit acquired a dependency under a watcher-excluded directory");
            // ...so that editing the header triggers a regeneration,
            // although no recursive watcher reports the edit.
            const beforeHeaderEdit: number = mtimeOfGeometryModule();
            await util.writeFileText(header, "#define GEOMETRY_CONFIGURED 2\n");
            await awaitModuleFileRegeneration(geometryModuleFile, beforeHeaderEdit, "after a header under a watcher-excluded directory changed");
            // A deleted header is not forgotten while no watcher reports its
            // path: the unit now has an unresolved include whose candidate
            // path is polled, so restoring the header triggers a
            // regeneration too...
            const beforeDeletion: number = mtimeOfGeometryModule();
            await util.deleteFile(header);
            await awaitModuleFileRegeneration(geometryModuleFile, beforeDeletion, "after a header under a watcher-excluded directory was deleted");
            const beforeRestore: number = mtimeOfGeometryModule();
            await util.writeFileText(header, "#define GEOMETRY_CONFIGURED 3\n");
            await awaitModuleFileRegeneration(geometryModuleFile, beforeRestore, "after a header under a watcher-excluded directory was restored");
        } finally {
            // Restore the unit and remove the header for the remaining tests.
            const beforeRestore: number = mtimeOfGeometryModule();
            await util.writeFileText(geometrySource, originalSource);
            await util.deleteFile(header);
            if (fs.existsSync(excludedDirectory)) {
                await util.deleteDirectory(excludedDirectory);
            }
            await waitForModuleFileRegeneration(geometryModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the watcher-exclusion test were restored");
        }
    });

    test("a header reached through an in-workspace directory symlink is watched", async function(): Promise<void> {
        // VS Code's recursive workspace watcher does not follow directory
        // symlinks: "linked" inside the workspace is a link to a directory
        // OUTSIDE it, and a unit including "linked/api.h" consumes that
        // outside file. Lexically the path lies inside the workspace, so
        // without resolving the link the dependency scan would take it for
        // covered -- and an edit of the outside file would leave the
        // generated module stale. The containment is therefore checked
        // through the real path, and the header gets a per-file watcher.
        const outsideDir: string = path.join(os.tmpdir(), `cpptools-cppmodules-symlinked-header-${process.pid}`);
        const linkedDir: string = path.join(workspacePath(), "linked");
        const header: string = path.join(outsideDir, "api.h");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        try {
            fs.mkdirSync(outsideDir, { recursive: true });
            fs.writeFileSync(header, "#define LINKED_API 1\n");
            fs.symlinkSync(outsideDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
            // The unit acquires the dependency through the link; the
            // regeneration its own change triggers compiles it.
            const beforeUnitEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#include "linked/api.h"\n\n${originalSource}`);
            await awaitModuleFileRegeneration(mathModuleFile, beforeUnitEdit, "after the unit acquired a header through an in-workspace directory symlink");
            // Editing the header at its REAL location (outside the
            // workspace) triggers a regeneration.
            const beforeHeaderEdit: number = mtimeOfMathModule();
            await util.writeFileText(header, "#define LINKED_API 2\n");
            await awaitModuleFileRegeneration(mathModuleFile, beforeHeaderEdit, "after a header reached through an in-workspace directory symlink changed");
        } finally {
            // Restore the unit, remove the link and the outside directory,
            // and let the regeneration the restore triggers finish.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            if (fs.existsSync(linkedDir)) {
                // Removes the link, not what it points to.
                if (process.platform === "win32") {
                    fs.rmdirSync(linkedDir);
                } else {
                    fs.unlinkSync(linkedDir);
                }
            }
            fs.rmSync(outsideDir, { recursive: true, force: true });
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the in-workspace symlink test were restored");
        }
    });

    test("a header included through an in-workspace symbolic link to a file of an unwatched extension is watched", async function(): Promise<void> {
        // VS Code's workspace watcher matches extensions: "linked_api.h" is
        // covered by its glob, its TARGET "linked_api_target.inc" is not. A
        // change to the target is reported for the target -- by its real
        // path -- so the link's name does not help: the dependency needs a
        // per-file watcher, like a header of an unwatched extension.
        const target: string = path.join(workspacePath(), "linked_api_target.inc");
        const link: string = path.join(workspacePath(), "linked_api.h");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        let edited: boolean = false;
        try {
            fs.writeFileSync(target, "#define LINKED_API 1\n");
            try {
                fs.symlinkSync(target, link, "file");
            } catch (error) {
                // Creating a file symbolic link needs a privilege Windows
                // does not grant everywhere.
                if ((error as NodeJS.ErrnoException).code !== "EPERM") {
                    throw error;
                }
                console.warn("    Dynamically skipping the in-workspace file link test: creating a file symbolic link is not permitted here.");
                return;
            }
            // The unit acquires the dependency through the link; the
            // regeneration its own change triggers compiles it.
            const beforeUnitEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#include "linked_api.h"\n\n${originalSource}`);
            edited = true;
            await awaitModuleFileRegeneration(mathModuleFile, beforeUnitEdit, "after the unit acquired a header through an in-workspace symbolic link");
            // Editing the TARGET (of the unwatched extension) triggers a
            // regeneration.
            const beforeTargetEdit: number = mtimeOfMathModule();
            await util.writeFileText(target, "#define LINKED_API 2\n");
            await awaitModuleFileRegeneration(mathModuleFile, beforeTargetEdit, "after the target of an in-workspace symbolic link changed");
        } finally {
            // Restore the unit and remove the link and its target: the
            // regeneration the restore triggers finishes before the test
            // returns.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            fs.rmSync(link, { force: true });
            fs.rmSync(target, { force: true });
            if (edited) {
                await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
                await awaitGenerationIdle("after the sources of the in-workspace file link test were restored");
            }
        }
    });

    /** Removes a link to a directory -- not what it points to. */
    function removeDirectoryLink(linkedDir: string): void {
        if (process.platform === "win32") {
            fs.rmdirSync(linkedDir);
        } else {
            fs.unlinkSync(linkedDir);
        }
    }

    test("a header reached through an in-workspace directory symlink is noticed when the link is pointed at another directory", async function(): Promise<void> {
        // The dependency is recorded at the link's spelling
        // ("retargeted/api.h"), and watched at the REAL path of the file it
        // led to -- in the first directory. Pointing the link at a second
        // directory changes the contents the unit includes without any
        // watched file changing, and the replacement of the link is
        // reported for the LINK (a directory link: no extension the
        // workspace watcher's globs cover), not for anything it leads to.
        // The link is therefore watched as the entry it is.
        const firstDir: string = path.join(os.tmpdir(), `cpptools-cppmodules-retargeted-header-first-${process.pid}`);
        const secondDir: string = path.join(os.tmpdir(), `cpptools-cppmodules-retargeted-header-second-${process.pid}`);
        const linkedDir: string = path.join(workspacePath(), "retargeted");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        try {
            fs.mkdirSync(firstDir, { recursive: true });
            fs.writeFileSync(path.join(firstDir, "api.h"), "#define LINKED_API 1\n");
            fs.mkdirSync(secondDir, { recursive: true });
            fs.writeFileSync(path.join(secondDir, "api.h"), "#define LINKED_API 2\n");
            fs.symlinkSync(firstDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
            // The unit acquires the dependency through the link; the
            // regeneration its own change triggers compiles it.
            const beforeUnitEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#include "retargeted/api.h"\n\n${originalSource}`);
            await awaitModuleFileRegeneration(mathModuleFile, beforeUnitEdit, "after the unit acquired a header through an in-workspace directory symlink");
            // The link is pointed at the second directory: the unit now
            // includes other contents, which must regenerate it.
            const beforeRetarget: number = mtimeOfMathModule();
            removeDirectoryLink(linkedDir);
            fs.symlinkSync(secondDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
            await awaitModuleFileRegeneration(mathModuleFile, beforeRetarget, "after the directory symlink was pointed at another directory");
        } finally {
            // Restore the unit, remove the link and the directories, and
            // let the regeneration the restore triggers finish.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            if (fs.existsSync(linkedDir)) {
                removeDirectoryLink(linkedDir);
            }
            fs.rmSync(firstDir, { recursive: true, force: true });
            fs.rmSync(secondDir, { recursive: true, force: true });
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the retargeted directory link test were restored");
        }
    });

    test("a header included through an in-workspace symbolic link of an unwatched extension is noticed when the link is pointed at another file", async function(): Promise<void> {
        // "linked_api.inc" is a link whose NAME no glob of the workspace
        // watcher covers, although the files it leads to are covered by
        // theirs: an edit of the target is reported at its real path, but
        // the replacement of the link is reported under the link's name
        // only.
        const firstTarget: string = path.join(workspacePath(), "linked_api_first.h");
        const secondTarget: string = path.join(workspacePath(), "linked_api_second.h");
        const link: string = path.join(workspacePath(), "linked_api.inc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        let edited: boolean = false;
        try {
            fs.writeFileSync(firstTarget, "#define LINKED_API 1\n");
            fs.writeFileSync(secondTarget, "#define LINKED_API 2\n");
            try {
                fs.symlinkSync(firstTarget, link, "file");
            } catch (error) {
                // Creating a file symbolic link needs a privilege Windows
                // does not grant everywhere.
                if ((error as NodeJS.ErrnoException).code !== "EPERM") {
                    throw error;
                }
                console.warn("    Dynamically skipping the retargeted file link test: creating a file symbolic link is not permitted here.");
                return;
            }
            // The unit acquires the dependency through the link; the
            // regeneration its own change triggers compiles it.
            const beforeUnitEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#include "linked_api.inc"\n\n${originalSource}`);
            edited = true;
            await awaitModuleFileRegeneration(mathModuleFile, beforeUnitEdit, "after the unit acquired a header through an in-workspace symbolic link of an unwatched extension");
            // The link is pointed at the second file: the unit now includes
            // other contents, which must regenerate it.
            const beforeRetarget: number = mtimeOfMathModule();
            fs.rmSync(link, { force: true });
            fs.symlinkSync(secondTarget, link, "file");
            await awaitModuleFileRegeneration(mathModuleFile, beforeRetarget, "after the symbolic link was pointed at another file");
        } finally {
            // Restore the unit and remove the link and its targets: the
            // regeneration the restore triggers finishes before the test
            // returns.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            fs.rmSync(link, { force: true });
            fs.rmSync(firstTarget, { force: true });
            fs.rmSync(secondTarget, { force: true });
            if (edited) {
                await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
                await awaitGenerationIdle("after the sources of the retargeted file link test were restored");
            }
        }
    });

    test("a module interface unit reached through an in-workspace directory symlink is watched", async function(): Promise<void> {
        // VS Code's file search follows directory symlinks: a unit behind
        // "linked" (a link to a directory outside the workspace) is
        // discovered and generated. The recursive workspace watcher does
        // not follow the link, though, so without a watcher of its own an
        // edit of that unit would never schedule a regeneration. Like
        // uncovered headers, uncovered units get a per-file watcher at
        // their real path.
        const outsideDir: string = path.join(os.tmpdir(), `cpptools-cppmodules-symlinked-unit-${process.pid}`);
        const linkedDir: string = path.join(workspacePath(), "linked");
        const unitSource: string = path.join(outsideDir, "linked_unit.cppm");
        const unitSourceContent: (comment: string) => string = (comment: string): string =>
            `export module linked_unit;\nexport int linked_value();\n${comment}`;
        const unitModuleFile: string = path.join(generatedModulesDir(), "linked_unit.eifc");
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const originalGeometrySource: string = await util.readFileText(geometrySource);
        // The default fake compiler produces only the checked-in fixtures'
        // module interface files; the declaration-aware one produces the
        // file of the DECLARED module (the "math" fixture for "linked_unit").
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const logFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-symlinked-unit.log");
        // Waits until the unit's module interface file is in the given
        // state, and the generation that brought it there is finished.
        const awaitUnitModuleFile: (exists: boolean, context: string) => Promise<void> = async (exists: boolean, context: string): Promise<void> => {
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < deadline && util.checkFileExistsSync(unitModuleFile) !== exists) {
                await testHelpers.delay(250);
            }
            assert.strictEqual(util.checkFileExistsSync(unitModuleFile), exists,
                `expected the module interface file of the linked unit ${exists ? "to exist" : "to be gone"} ${context}`);
            await awaitGenerationIdle(context);
        };
        try {
            await writeHeaderRecordingModuleCompiler([], logFile);
            fs.mkdirSync(outsideDir, { recursive: true });
            fs.writeFileSync(unitSource, unitSourceContent("// created by the test\n"));
            fs.symlinkSync(outsideDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
            // Nothing reports the unit's creation (the workspace watcher
            // does not follow the link): an unrelated edit brings it to a
            // generation, which discovers the unit behind the link...
            await util.writeFileText(geometrySource, originalGeometrySource);
            // ...and generates its module interface file.
            await awaitUnitModuleFile(true, "after a unit behind an in-workspace directory symlink was added");
            // Editing the unit at its REAL location (outside the workspace)
            // triggers a regeneration through its own watcher.
            const beforeUnitEdit: number = mtimeOfModuleFile(unitModuleFile) ?? -1;
            await util.writeFileText(unitSource, unitSourceContent("// edited by the test\n"));
            await awaitModuleFileRegeneration(unitModuleFile, beforeUnitEdit, "after a unit reached through an in-workspace directory symlink changed");
            // Deleting the unit at its real location: the generation it
            // triggers no longer discovers the unit and removes its module
            // interface file -- while the unit's watcher (and, while it is
            // missing, its poll) stays, since nothing else would report the
            // path.
            await util.deleteFile(unitSource);
            await awaitUnitModuleFile(false, "after a unit reached through an in-workspace directory symlink was deleted");
            // Restoring the unit is noticed without an unrelated edit or a
            // reload: its module interface file is generated again.
            await util.writeFileText(unitSource, unitSourceContent("// restored by the test\n"));
            await awaitUnitModuleFile(true, "after a unit reached through an in-workspace directory symlink was restored");
        } finally {
            // Remove the link and the unit, and restore the compiler: an
            // unrelated edit brings the next generation to no longer
            // discover the unit, whereupon it removes the module interface
            // file.
            const outsideDirExists: boolean = fs.existsSync(outsideDir);
            if (fs.existsSync(linkedDir)) {
                // Removes the link, not what it points to.
                if (process.platform === "win32") {
                    fs.rmdirSync(linkedDir);
                } else {
                    fs.unlinkSync(linkedDir);
                }
            }
            fs.rmSync(outsideDir, { recursive: true, force: true });
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(geometrySource, originalGeometrySource);
            if (outsideDirExists) {
                await awaitUnitModuleFile(false, "after the unit behind an in-workspace directory symlink was removed");
            }
            await util.deleteFile(logFile);
        }
    });

    test("replacing a user-supplied module interface file named after an unused candidate of a conditional declaration regenerates its importer", async function(): Promise<void> {
        // A conditionally ambiguous declaration has several candidate module
        // names, but the compiler emits only one of them. A module interface
        // file in the output directory that is named after an UNUSED
        // candidate is therefore not the generator's output: it is a
        // user-supplied file, and a unit importing it must watch it like any
        // other dependency.
        const declSource: string = path.join(workspacePath(), "amb_decl.cppm");
        const importerSource: string = path.join(workspacePath(), "amb_importer.cppm");
        const unusedCandidateFile: string = path.join(generatedModulesDir(), "alt.eifc");
        const emittedModuleFile: string = path.join(generatedModulesDir(), "real.eifc");
        const importerModuleFile: string = path.join(generatedModulesDir(), "amb_importer.eifc");
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const logFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-unused-candidate.log");
        const fixturesDir: string = moduleFilesDir();
        // Waits until both module interface files exist, and the generation
        // that produced them is finished.
        const awaitOutputs: (context: string) => Promise<void> = async (context: string): Promise<void> => {
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < deadline && !(util.checkFileExistsSync(emittedModuleFile) && util.checkFileExistsSync(importerModuleFile))) {
                await testHelpers.delay(250);
            }
            assert.ok(util.checkFileExistsSync(emittedModuleFile), `expected the emitted module interface file ${context}: ${emittedModuleFile}`);
            assert.ok(util.checkFileExistsSync(importerModuleFile), `expected the importer's module interface file ${context}: ${importerModuleFile}`);
            await awaitGenerationIdle(context);
        };
        try {
            // The declaration-aware fake compiler: it emits the file of the
            // module the unit declares LAST -- here the "#else" branch's
            // "real", not the first candidate "alt".
            await writeHeaderRecordingModuleCompiler([], logFile);
            // The user-supplied module interface file, named after the
            // candidate that is not emitted.
            fs.copyFileSync(path.join(fixturesDir, "math.eifc"), unusedCandidateFile);
            fs.writeFileSync(declSource, "#ifdef USE_ALT\nexport module alt;\n#else\nexport module real;\n#endif\n");
            fs.writeFileSync(importerSource, "export module amb_importer;\nimport alt;\n");
            await awaitOutputs("after the units were added");
            // Replacing the user-supplied file -- with different contents,
            // even at a preserved timestamp -- is a change of the importer's
            // input: it is regenerated.
            const beforeReplacement: number = mtimeOfModuleFile(importerModuleFile) ?? -1;
            const replacedStat: fs.Stats = fs.statSync(unusedCandidateFile);
            fs.copyFileSync(path.join(fixturesDir, "geometry.eifc"), unusedCandidateFile);
            fs.utimesSync(unusedCandidateFile, replacedStat.atime, replacedStat.mtime);
            await awaitModuleFileRegeneration(importerModuleFile, beforeReplacement, "after a user-supplied module interface file named after an unused candidate was replaced");
        } finally {
            // Remove the units and restore the compiler; the emitted module
            // interface files are removed by the orphan cleanup.
            await util.deleteFile(declSource);
            await util.deleteFile(importerSource);
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            if (fs.existsSync(unusedCandidateFile)) {
                // The user-supplied file is not the generator's: remove it
                // by hand.
                await util.deleteFile(unusedCandidateFile);
            }
            await util.deleteFile(logFile);
            await awaitGenerationIdle("after the units of the unused-candidate test were removed");
            for (const leftover of [emittedModuleFile, importerModuleFile]) {
                if (fs.existsSync(leftover)) {
                    await util.deleteFile(leftover);
                }
            }
        }
    });

    test("a staged module interface file is published without the generation feeding on its own writes", async function(): Promise<void> {
        // The front end writes a module interface file into the run's
        // staging directory -- inside the output directory -- and the
        // generator publishes the completed file with a rename. With a unit
        // of UNKNOWABLE dependencies (a macro include) the workspace root,
        // and with it the output directory and the staging directory inside
        // it, is watched recursively: neither the writes into the staging
        // directory nor the publication may schedule another run.
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_staging_probe.inc");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const counterFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-staging-count.txt");
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const originalSource: string = await util.readFileText(mathSource);
        const invocationCount: () => number = (): number => {
            try {
                return fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter((line: string): boolean => line.trim() !== "").length;
            } catch {
                return 0;
            }
        };
        // Waits until the compiler has not been invoked for a while, after
        // it was invoked at least once (a second change event can follow a
        // write a few seconds later on Windows).
        const awaitQuietCompilations: (context: string) => Promise<void> = async (context: string): Promise<void> => {
            const quietMs: number = 8000;
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            let lastCount: number = -1;
            let stableSince: number = Date.now();
            while (Date.now() < deadline) {
                const count: number = invocationCount();
                if (count !== lastCount) {
                    lastCount = count;
                    stableSince = Date.now();
                }
                if (count > 0 && Date.now() - stableSince > quietMs) {
                    return;
                }
                await testHelpers.delay(250);
            }
            assert.fail(`the module interface compiler kept being invoked ${context}`);
        };
        try {
            await writeStagedModuleCompiler(counterFile);
            fs.writeFileSync(counterFile, "");
            // The unit gains a macro-included header: its dependencies are
            // unknowable, so it recompiles on every run and the workspace
            // root is watched recursively from now on.
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            await util.writeFileText(mathSource,
                `module;\n#define MATH_STAGING_PROBE_HEADER "math_staging_probe.inc"\n#include MATH_STAGING_PROBE_HEADER\n\n${originalSource}`);
            // The source change triggers a generation...
            await awaitQuietCompilations("after the interface source changed");
            // ...whose outputs were published complete: the module
            // interface file on disk is the fixture the staged compiler
            // wrote, and no staging directory is left behind.
            assert.deepStrictEqual(fs.readFileSync(mathModuleFile), fs.readFileSync(path.join(moduleFilesDir(), "math.eifc")),
                "expected the published module interface file to be the complete staged file");
            assert.deepStrictEqual(fs.readdirSync(generatedModulesDir()).filter((name: string): boolean => name.startsWith(".cpptools-module-generation.staging.")), [],
                "expected no staging directory to be left in the output directory");
            // Nothing schedules a generation any more: in particular the
            // generation's own writes -- into the staging directory, and
            // the publication -- which the recursive watcher of the
            // workspace reports, must not.
            const settledInvocations: number = invocationCount();
            await testHelpers.delay(6000);
            assert.strictEqual(invocationCount(), settledInvocations,
                "the generation fed on its own writes into the staging directory, or on the publication");
        } finally {
            // Restore the source and the compiler, and let the regeneration
            // the restore triggers finish before the test returns.
            const beforeRestore: number = mtimeOfModuleFile(mathModuleFile) ?? -1;
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(mathSource, originalSource);
            await util.deleteFile(probeHeader);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await util.deleteFile(counterFile);
            await awaitGenerationIdle("after the sources of the staging test were restored");
        }
    });

    test("a header outside the workspace whose name contains glob metacharacters still triggers a regeneration", async function(): Promise<void> {
        // VS Code matches the pattern of a file watcher as a glob. The
        // per-file watcher of a header outside the workspace names the file
        // in its pattern: as a plain name, "values[1]{v2}.h" is a pattern of
        // character classes and brace alternatives that matches everything
        // but the file itself -- an edit of the header would raise no event,
        // and the module would go stale. Nothing else reports the file: it
        // is outside the workspace watcher, and only files under a
        // "files.watcherExclude" pattern are polled. The name is therefore
        // escaped in the pattern (see fileWatchPattern).
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const geometryModuleFile: string = path.join(generatedModulesDir(), "geometry.eifc");
        // A configured include directory of the module interface compiler
        // (see the suite settings), outside the workspace.
        const includeDirectory: string = lateIncludeDirectory();
        const header: string = path.join(includeDirectory, "values[1]{v2}.h");
        const mtimeOfGeometryModule: () => number = (): number => mtimeOfModuleFile(geometryModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(geometrySource);
        try {
            await util.writeFileText(header, "#define GEOMETRY_CONFIGURED 1\n");
            const beforeInclude: number = mtimeOfGeometryModule();
            await util.writeFileText(geometrySource, `module;\n#include <values[1]{v2}.h>\n\n${originalSource}`);
            // The unit's own change is reported by the workspace watcher:
            // the regeneration it triggers gives the header its watcher...
            await awaitModuleFileRegeneration(geometryModuleFile, beforeInclude, "after the unit acquired a header outside the workspace");
            // ...through which an edit of the header triggers a regeneration.
            const beforeHeaderEdit: number = mtimeOfGeometryModule();
            await util.writeFileText(header, "#define GEOMETRY_CONFIGURED 2\n");
            await awaitModuleFileRegeneration(geometryModuleFile, beforeHeaderEdit, "after a header whose name contains glob metacharacters changed");
        } finally {
            // Restore the unit and remove the header for the remaining tests.
            const beforeRestore: number = mtimeOfGeometryModule();
            await util.writeFileText(geometrySource, originalSource);
            await util.deleteFile(header);
            if (fs.existsSync(includeDirectory)) {
                await util.deleteDirectory(includeDirectory);
            }
            await waitForModuleFileRegeneration(geometryModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the glob metacharacter test were restored");
        }
    });

    test("a header the compiler finds through a path of its own is watched from the generation that discovered it", async function(): Promise<void> {
        // Which files the front end reads through include paths of its own,
        // the generator learns only from the compilation (the line markers
        // of a preprocess-only pass): the refresh of the dependency watchers
        // before a generation cannot know them. Such a file is outside the
        // workspace and every configured include directory -- no other
        // watcher reports it. A unit that acquired one would go stale on
        // its next edit until an unrelated event happened to trigger a
        // generation, unless the generation that discovered it leaves a
        // watcher behind. A deleted one must keep its watcher for the same
        // reason: nothing else would report its return.
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const sdkDirectory: string = path.join(os.tmpdir(), `cpptools-cppmodules-sdk-${process.pid}`);
        const header: string = path.join(sdkDirectory, "sdk.h");
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const originalSource: string = await util.readFileText(mathSource);
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        // The headers the generation's record names for the unit (its
        // implicit ones, and those of them recorded as missing).
        const recordedHeaders: () => string[] = (): string[] => {
            const metadataPath: string = path.join(generatedModulesDir(), ".cpptools-module-generation.json");
            const metadata: { units: Record<string, { implicitHeaders?: string[] | null; missingImplicitHeaders?: string[] }> } =
                JSON.parse(fs.readFileSync(metadataPath, "utf8"));
            const sourceKey: string | undefined = Object.keys(metadata.units).find((key: string): boolean => path.basename(key) === "math.cppm");
            const record: { implicitHeaders?: string[] | null; missingImplicitHeaders?: string[] } | undefined =
                sourceKey === undefined ? undefined : metadata.units[sourceKey];
            return [...record?.implicitHeaders ?? [], ...record?.missingImplicitHeaders ?? []];
        };
        const isRecorded: (context: string) => void = (context: string): void => {
            assert.ok(recordedHeaders().some((recorded: string): boolean => recorded.toLowerCase() === header.toLowerCase()),
                `expected the generation to record the header for the unit ${context}: ${JSON.stringify(recordedHeaders())}`);
        };
        try {
            fs.mkdirSync(sdkDirectory, { recursive: true });
            await util.writeFileText(header, "#define SDK_VERSION 1\n");
            await writeImplicitHeaderModuleCompiler([header]);
            const beforeInclude: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#include "sdk.h"\n\n${originalSource}`);
            // The unit's own change is reported by the workspace watcher.
            // The generation it triggers compiles the unit, learns of the
            // header from the front end, and records it...
            await awaitModuleFileRegeneration(mathModuleFile, beforeInclude, "after the unit acquired a header the compiler finds through a path of its own");
            isRecorded("after the unit acquired the header");
            // ...and watches it from then on: an edit of it triggers a
            // regeneration, although nothing else reports the file.
            const beforeHeaderEdit: number = mtimeOfMathModule();
            await util.writeFileText(header, "#define SDK_VERSION 2\n");
            await awaitModuleFileRegeneration(mathModuleFile, beforeHeaderEdit, "after a header the compiler finds through a path of its own changed");
            // Deleted: the generation this triggers compiles the unit
            // without the header (the fake front end does not check
            // includes) and keeps its path recorded, as missing...
            const beforeDeletion: number = mtimeOfMathModule();
            await util.deleteFile(header);
            await awaitModuleFileRegeneration(mathModuleFile, beforeDeletion, "after a header the compiler finds through a path of its own was deleted");
            isRecorded("after the header was deleted");
            // ...so its path stays watched: restoring it -- with the very
            // contents it had -- is noticed, and regenerates the unit.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(header, "#define SDK_VERSION 2\n");
            await awaitModuleFileRegeneration(mathModuleFile, beforeRestore, "after a header the compiler finds through a path of its own was restored");
        } finally {
            // Restore the compiler and the unit for the remaining tests,
            // and remove the SDK directory.
            const beforeCleanup: number = mtimeOfMathModule();
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(mathSource, originalSource);
            fs.rmSync(sdkDirectory, { recursive: true, force: true });
            await waitForModuleFileRegeneration(mathModuleFile, beforeCleanup);
            await awaitGenerationIdle("after the sources of the implicit header test were restored");
        }
    });

    test("a module interface file replaced from outside while no generation runs is noticed and regenerated", async function(): Promise<void> {
        // While this client is idle, another window's generation may replace
        // the module interface files in the output directory. Nothing
        // reported that: their events are filtered as the generator's own
        // artifacts, and no generation ran whose end would notice the
        // replacement -- on Linux and macOS the importers would have kept
        // the old exports mapped indefinitely. The files are compared with
        // their state after the client's own last generation by the poll:
        // a replacement schedules a generation, which regenerates an output
        // that is no longer the one it recorded.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        await awaitGenerationIdle("before the external replacement");
        const beforeReplacement: number = mtimeOfModuleFile(mathModuleFile) ?? -1;
        // Replaced from outside: other contents, written in place.
        fs.writeFileSync(mathModuleFile, "replaced by another window\n");
        const replacedAt: number = mtimeOfModuleFile(mathModuleFile) ?? -1;
        assert.notStrictEqual(replacedAt, beforeReplacement, "the replacement should have changed the file");
        // Noticed within the poll interval, and regenerated after the debounce.
        assert.ok(await waitForModuleFileRegeneration(mathModuleFile, replacedAt),
            "expected a regeneration after the module interface file was replaced while no generation ran");
        assert.notStrictEqual(fs.readFileSync(mathModuleFile, "utf8"), "replaced by another window\n", "the replaced file should be regenerated");
        await awaitGenerationIdle("after the external replacement was regenerated");
    });

    test("a module interface unit under a watcher-excluded directory is noticed when it is restored after a deletion", async function(): Promise<void> {
        // Deleting a module interface unit under "files.watcherExclude"
        // raises no event in the workspace module file watcher, and the next
        // generation no longer DISCOVERS the unit: its path would drop out
        // of the poll. Restoring it would then go unnoticed as well -- no
        // watcher reports the path -- and its module interface file would
        // stay missing until an unrelated edit or a reload. The paths of
        // excluded units are therefore polled for as long as they are
        // excluded, a deleted one included.
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const excludedDirectory: string = path.join(workspacePath(), "excluded");
        const unitSource: string = path.join(excludedDirectory, "statistics.cppm");
        const unitSourceContent: string = "export module statistics;\nexport int count();\n";
        const unitModuleFile: string = path.join(generatedModulesDir(), "statistics.eifc");
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const originalSource: string = await util.readFileText(geometrySource);
        const fixturesDir: string = moduleFilesDir();
        // Waits until the unit's module interface file is in the given
        // state, and the generation that brought it there is finished.
        const awaitUnitModuleFile: (exists: boolean, context: string) => Promise<void> = async (exists: boolean, context: string): Promise<void> => {
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < deadline && util.checkFileExistsSync(unitModuleFile) !== exists) {
                await testHelpers.delay(250);
            }
            assert.strictEqual(util.checkFileExistsSync(unitModuleFile), exists,
                `expected the module interface file of the excluded unit ${exists ? "to exist" : "to be gone"} ${context}`);
            await awaitGenerationIdle(context);
        };
        try {
            // The fake compiler produces the new unit's module interface
            // file too (from the "math" fixture).
            if (process.platform === 'win32') {
                await util.writeFileText(compilerScript,
                    `@echo off\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\ncopy /Y "${fixturesDir}\\math.eifc" "%CD%\\statistics.eifc" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
            } else {
                await util.writeFileText(compilerScript,
                    `#!/bin/sh\ncp "${fixturesDir}"/*.eifc "$PWD/"\ncp "${fixturesDir}/math.eifc" "$PWD/statistics.eifc"\ntouch "$PWD"/*.eifc\n`);
                await util.chmodAsync(compilerScript, '755');
            }
            // A unit under the excluded directory. Nothing reports its
            // creation, so an unrelated edit brings it to a generation...
            await util.writeFileText(unitSource, unitSourceContent);
            await util.writeFileText(geometrySource, originalSource);
            // ...which generates its module interface file: the units are
            // discovered whatever the watcher exclusions are.
            await awaitUnitModuleFile(true, "after an excluded unit was added");
            // Deleting the unit is noticed by the poll (its path is one of
            // the polled files now), and the generation removes the module
            // interface file of the unit that is gone...
            await util.deleteFile(unitSource);
            await awaitUnitModuleFile(false, "after an excluded unit was deleted");
            // ...while the deleted unit's path stays polled, a missing file
            // with it: restoring the unit is noticed too...
            await util.writeFileText(unitSource, unitSourceContent);
            // ...and its module interface file is generated again -- without
            // an unrelated edit or a reload.
            await awaitUnitModuleFile(true, "after an excluded unit was restored");
        } finally {
            // Remove the unit for the remaining tests: the poll notices it,
            // and the generation removes its module interface file again.
            const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
            const beforeRestore: number = mtimeOfModuleFile(mathModuleFile) ?? 0;
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.deleteFile(unitSource);
            if (fs.existsSync(excludedDirectory)) {
                await util.deleteDirectory(excludedDirectory);
            }
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the excluded unit was removed again");
        }
    });

    test("a change made after its unit was examined, but before the generation ended, is not lost", async function(): Promise<void> {
        // The generation examines each unit one last time before it is
        // through, and what that examination consumed is not necessarily
        // what is on disk when the generation ends. A change that lands in
        // between must still be acted on:
        //  - A header under a "files.watcherExclude" pattern is reported by
        //    no watcher. The poll would notice the change only if one of its
        //    intervals happened to cover it; the snapshot that replaces the
        //    poll's when the generation is through would otherwise record the
        //    change without ever acting on it. The generation therefore takes
        //    the stamps of these files before anything is compiled and
        //    compares them afterwards (see changedDuringGeneration) -- an
        //    edited file and a deleted one alike.
        //  - A header the unit includes for the first time in this very
        //    generation has no earlier stamp, and one outside the workspace
        //    is reported by nothing but its own watcher. The dependencies
        //    are therefore watched before anything is compiled, so that the
        //    file is observed from the first unit on.
        // Each attempt includes one more header and changes it while the
        // generation runs -- exactly one kind of change, so that a working
        // mechanism cannot cover for a broken one:
        //  1. an excluded header polled before, and one included for the
        //     first time, are edited;
        //  2. an excluded header included for the first time is deleted;
        //  3. a header outside the workspace (a configured include
        //     directory), included for the first time, is edited.
        //
        // The change is placed between the target unit's last examination
        // and the end of the generation: the units are examined in path
        // order, and the unit sorting last ("zz_marker") is the last one
        // compiled in a run -- it lingers for two seconds and announces its
        // compilation, and its end is the beginning of the final examination
        // pass, which starts with the target unit ("aaa_target"). Units with
        // many headers keep that pass busy for a while afterwards. The fake
        // compiler records the headers' state at every invocation, labelled
        // with the unit it compiled, so that the test can tell that the
        // target unit was generated again -- successfully, from the changed
        // headers.
        const compilerScript: string = fakeModuleCompilerPath();
        const originalScript: string = await util.readFileText(compilerScript);
        const targetSource: string = path.join(workspacePath(), "aaa_target.cppm");
        const targetModuleFile: string = path.join(generatedModulesDir(), "aaa_target.eifc");
        const markerModule: string = "zz_marker";
        const markerSource: string = path.join(workspacePath(), `${markerModule}.cppm`);
        const markerModuleFile: string = path.join(generatedModulesDir(), `${markerModule}.eifc`);
        const markerStartedFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-marker-started.txt");
        const excludedDirectory: string = path.join(workspacePath(), "excluded");
        // The header included from the start, the two included for the first
        // time in attempts 1 and 2 (under the excluded directory), and the
        // one outside the workspace (a configured include directory) of
        // attempt 3.
        const headers: string[] = [
            path.join(excludedDirectory, "tracked_during_generation.h"),
            path.join(excludedDirectory, "edited_during_generation.h"),
            path.join(excludedDirectory, "deleted_during_generation.h"),
            path.join(lateIncludeDirectory(), "external_during_generation.h")];
        const includeOf: (index: number) => string = (index: number): string => index === 3
            ? `#include <${path.basename(headers[index])}>`
            : `#include "excluded/${path.basename(headers[index])}"`;
        const defineNames: string[] = ["TRACKED_DURING_GENERATION", "EDITED_DURING_GENERATION", "DELETED_DURING_GENERATION", "EXTERNAL_DURING_GENERATION"];
        const heavyDirectory: string = path.join(workspacePath(), "heavy");
        const heavyHeaderCount: number = 60;
        const heavySources: string[] = Array.from({ length: 6 }, (_value: unknown, index: number): string => path.join(workspacePath(), `zz_heavy_${index}.cppm`));
        const logFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-during-generation.log");
        const headerContent: (index: number, version: number) => string = (index: number, version: number): string => `#define ${defineNames[index]} ${version}\n`;
        // The state of the headers the TARGET unit's module interface file
        // was last generated from -- a version, or "missing" for a header
        // that did not exist at the compilation; undefined while the log has
        // no complete entry of the target unit yet. Entries of other units
        // (the heavy ones, the marker) do not count: only a generation of
        // the target unit reflects its headers.
        const lastGeneratedFrom: () => (number | "missing")[] | undefined = (): (number | "missing")[] | undefined => {
            let log: string;
            try {
                log = fs.readFileSync(logFile, "utf8");
            } catch {
                return undefined;
            }
            const entries: string[][] = [];
            let entry: string[] = [];
            for (const line of log.split(/\r?\n/)) {
                if (line === "--") {
                    entries.push(entry);
                    entry = [];
                } else {
                    entry.push(line);
                }
            }
            // The file's final line break ends the last entry with an empty
            // line: it is part of no entry.
            if (entry.length > 0 && entry[entry.length - 1] === "") {
                entry.pop();
            }
            entries.push(entry);
            for (let index: number = entries.length - 1; index >= 0; --index) {
                // A complete entry names the unit and holds one line per header.
                if (entries[index].length !== headers.length + 1 || !entries[index][0].endsWith(path.basename(targetSource))) {
                    continue;
                }
                return entries[index].slice(1).map((line: string): number | "missing" => {
                    const match: RegExpMatchArray | null = line.match(/ (\d+)$/);
                    return match === null ? "missing" : Number(match[1]);
                });
            }
            return undefined;
        };
        // The end of the compiler's log, for the diagnosis of a failure.
        const compilerLogTail: () => string = (): string => {
            try {
                return fs.readFileSync(logFile, "utf8").split(/\r?\n/).slice(-16).join(" | ");
            } catch {
                return "(no log)";
            }
        };
        try {
            const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
            const beforeCompilerSwap: number = mtimeOfModuleFile(mathModuleFile) ?? 0;
            await writeHeaderRecordingModuleCompiler(headers, logFile, { moduleName: markerModule, startedFile: markerStartedFile });
            for (const [index, header] of headers.entries()) {
                await util.writeFileText(header, headerContent(index, 0));
            }
            // Units whose examination takes a while: every examination of a
            // unit reads its headers (and hashes them), which keeps the
            // final examination pass busy once it is through with the
            // target unit.
            const heavyLine: string = "inline int heavy_calibration_function(int value) { return value + 1; }\n";
            const heavyContent: string = heavyLine.repeat(Math.ceil(160 * 1024 / heavyLine.length));
            for (let index: number = 0; index < heavyHeaderCount; ++index) {
                await util.writeFileText(path.join(heavyDirectory, `heavy_${index}.h`), heavyContent);
            }
            for (const heavySource of heavySources) {
                const includes: string = Array.from({ length: heavyHeaderCount }, (_value: unknown, index: number): string => `#include "heavy/heavy_${index}.h"`).join("\n");
                await util.writeFileText(heavySource, `export module ${path.basename(heavySource, ".cppm")};\nmodule;\n${includes}\n`);
            }
            await util.writeFileText(markerSource, `export module ${markerModule};\nmodule;\n`);
            await util.writeFileText(targetSource, `export module aaa_target;\nmodule;\n${includeOf(0)}\n`);
            // The generation that the new units trigger compiles them (and
            // rebuilds existing units for the swapped compiler revision).
            await waitForModuleFileRegeneration(mathModuleFile, beforeCompilerSwap);
            await awaitGenerationIdle("after the units of the during-generation test were added");
            // The state of the headers the target unit must be generated
            // from next.
            const expected: (number | "missing")[] = [0, 0, 0, 0];
            const failures: string[] = [];
            const attempts: string[] = [
                "an excluded header polled before, and one the unit includes for the first time, were edited",
                "an excluded header the unit includes for the first time was deleted",
                "a header outside the workspace the unit includes for the first time was edited"];
            for (const [attempt, change] of attempts.entries()) {
                const context: string = `attempt ${attempt + 1}: ${change}`;
                try {
                    // A fresh log, and module interface files to regenerate:
                    // both the target unit and the marker unit must compile in
                    // the same running-server pass (on Linux/macOS existing
                    // outputs are deferred until the language server stops), so
                    // that the marker's compilation marks the end of the run's
                    // compilations after the target unit has compiled.
                    await util.deleteFile(targetModuleFile);
                    await util.deleteFile(markerModuleFile);
                    await util.deleteFile(markerStartedFile);
                    await util.writeFileText(logFile, "");
                    // The unit includes one more header. Its own change is
                    // reported by the workspace watcher, and the generation
                    // it triggers compiles the unit -- the first in file
                    // order --, examines the other units and, last of all,
                    // compiles the marker unit. Its announcement tells when
                    // that compilation begins...
                    const includes: string[] = [];
                    for (let index: number = 0; index < attempt + 2; ++index) {
                        includes.push(includeOf(index));
                    }
                    await util.writeFileText(targetSource, `export module aaa_target;\nmodule;\n${includes.join("\n")}\n// attempt ${attempt + 1}\n`);
                    const compilationDeadline: number = Date.now() + testHelpers.defaultTimeout;
                    while (!fs.existsSync(markerStartedFile) && Date.now() < compilationDeadline) {
                        await testHelpers.delay(50);
                    }
                    assert.ok(fs.existsSync(markerStartedFile), `expected the marker unit to be compiled ${context}`);
                    // ...and it ends two seconds later, whereupon the final
                    // examination pass begins with the target unit. A change
                    // made a moment after that lies between the unit's last
                    // examination and the end of the generation.
                    await testHelpers.delay(2500);
                    switch (attempt) {
                        case 0:
                            expected[0] = 1;
                            expected[1] = 1;
                            await util.writeFileText(headers[0], headerContent(0, 1));
                            await util.writeFileText(headers[1], headerContent(1, 1));
                            break;
                        case 1:
                            expected[2] = "missing";
                            await util.deleteFile(headers[2]);
                            break;
                        default:
                            expected[3] = 1;
                            await util.writeFileText(headers[3], headerContent(3, 1));
                            break;
                    }
                    // The change is acted on: the unit is generated again,
                    // from the changed headers.
                    const regenerationDeadline: number = Date.now() + testHelpers.defaultTimeout;
                    while (lastGeneratedFrom()?.join() !== expected.join() && Date.now() < regenerationDeadline) {
                        await testHelpers.delay(100);
                    }
                    await awaitGenerationIdle(context);
                    assert.deepStrictEqual(lastGeneratedFrom(), expected,
                        `the change made while the generation ran was lost ${context}. The compiler's log ends with: ${compilerLogTail()}`);
                } catch (error) {
                    failures.push(`${context}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            assert.deepStrictEqual(failures, [], "changes made while a generation was running were lost");
        } finally {
            // Remove the units and the headers for the remaining tests: the
            // generation their removal triggers removes their module
            // interface files and rebuilds existing units with the restored
            // compiler script.
            const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
            const beforeRestore: number = mtimeOfModuleFile(mathModuleFile) ?? 0;
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.deleteFile(targetSource);
            await util.deleteFile(markerSource);
            for (const heavySource of heavySources) {
                await util.deleteFile(heavySource);
            }
            for (let index: number = 0; index < heavyHeaderCount; ++index) {
                await util.deleteFile(path.join(heavyDirectory, `heavy_${index}.h`));
            }
            if (fs.existsSync(heavyDirectory)) {
                await util.deleteDirectory(heavyDirectory);
            }
            for (const header of headers) {
                await util.deleteFile(header);
            }
            if (fs.existsSync(excludedDirectory)) {
                await util.deleteDirectory(excludedDirectory);
            }
            await removeLateIncludeDirectory();
            await util.deleteFile(logFile);
            await util.deleteFile(markerStartedFile);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the units of the during-generation test were removed");
        }
    });

    test("generation does not feed on its own writes when a watched directory reaches the output directory through a symbolic link", async function(): Promise<void> {
        // A workspace -- or a configured include directory -- may be known
        // under two spellings: a symbolic link, and the real path it leads
        // to. The units are discovered, and the searched directories
        // watched, through the real path, while the output directory keeps
        // the spelling of the search path setting; a directory watcher
        // reports its files under the spelling it was created with. Paths
        // compared as given recognize the generator's own writes of one
        // spelling in the other not at all: every generated file would then
        // schedule another generation -- and a unit with UNKNOWABLE
        // dependencies, which recompiles on every run, would keep that going
        // endlessly. The generator's artifacts are therefore recognized by
        // REAL paths (see realPathOf).
        //
        // Here the configured include directory (see the suite settings) is
        // a symbolic link to the workspace folder: with a unit that has
        // unknowable dependencies, the searched directories -- that one
        // included -- are watched recursively, and the watcher of the link
        // covers the output directory through the link.
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_generation_probe.inc");
        const counterFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-link-generation-count.txt");
        const includeDirectory: string = lateIncludeDirectory();
        const fixturesDir: string = moduleFilesDir();
        const compilerScript: string = fakeModuleCompilerPath();
        const invocationCount: () => number = (): number => {
            try {
                return fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter((line: string): boolean => line.trim() !== "").length;
            } catch {
                return 0;
            }
        };
        const originalSource: string = await util.readFileText(mathSource);
        const originalScript: string = await util.readFileText(compilerScript);
        // Waits until the compiler has not been invoked for a while, after it
        // was invoked at least once. Windows can report a file change a
        // SECOND time a few seconds later, when the file's timestamps settle
        // in the directory index: a generation that a write of the test
        // triggered is then followed by one more. That one must not be
        // mistaken for the generation feeding on itself -- which never stops:
        // each generation writes the very files that schedule the next one.
        const awaitQuietCompilations: (context: string) => Promise<void> = async (context: string): Promise<void> => {
            const quietMs: number = 8000;
            const deadline: number = Date.now() + testHelpers.defaultTimeout;
            let lastCount: number = -1;
            let stableSince: number = Date.now();
            while (Date.now() < deadline) {
                const count: number = invocationCount();
                if (count !== lastCount) {
                    lastCount = count;
                    stableSince = Date.now();
                }
                if (count > 0 && Date.now() - stableSince > quietMs) {
                    return;
                }
                await testHelpers.delay(250);
            }
            assert.fail(`the module interface compiler kept being invoked ${context}`);
        };
        try {
            if (process.platform === 'win32') {
                await util.writeFileText(compilerScript,
                    `@echo off\r\necho invoked>>"${counterFile}"\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
            } else {
                await util.writeFileText(compilerScript,
                    `#!/bin/sh\necho invoked>>"${counterFile}"\ncp "${fixturesDir}"/*.eifc "$PWD/"\ntouch "$PWD"/*.eifc\n`);
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(counterFile, "");
            // The link. (A junction on Windows: it needs no privilege to
            // create.)
            fs.symlinkSync(workspacePath(), includeDirectory, process.platform === 'win32' ? "junction" : "dir");
            // Give the unit a macro-included header: the dependency is
            // unknowable, so the unit recompiles on every run, and the
            // searched directories are watched recursively from now on.
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            await util.writeFileText(mathSource,
                `module;\n#define MATH_GENERATION_PROBE_HEADER "math_generation_probe.inc"\n#include MATH_GENERATION_PROBE_HEADER\n\n${originalSource}`);
            // The source change triggers a generation (the compiler is
            // invoked). Wait until it, and whatever it still triggered, is
            // over...
            await awaitQuietCompilations("after the interface source changed");
            const settledInvocations: number = invocationCount();
            // ...then observe the compiler for longer than several
            // regeneration debounces: nothing schedules a generation any
            // more. In particular the generation's own writes, which the
            // watcher of the linked directory reports under the link's
            // path, must not.
            await testHelpers.delay(6000);
            assert.strictEqual(invocationCount(), settledInvocations,
                "the generation fed on its own writes, reported through a symbolic link to the workspace");
        } finally {
            // Restore the sources and the compiler for the remaining tests,
            // and let the regeneration the restore triggers run to
            // completion before the test returns.
            const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
            const beforeRestore: number = mtimeOfModuleFile(mathModuleFile) ?? 0;
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(mathSource, originalSource);
            await util.deleteFile(probeHeader);
            if (fs.existsSync(includeDirectory)) {
                // Removes the link, not what it points to.
                if (process.platform === 'win32') {
                    fs.rmdirSync(includeDirectory);
                } else {
                    fs.unlinkSync(includeDirectory);
                }
            }
            await util.deleteFile(counterFile);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the symbolic link test were restored");
        }
    });

    test("module interface files are regenerated when a module interface unit changes", async function(): Promise<void> {
        // Delete a generated module interface file, then change the interface
        // source: the extension regenerates the file through the module file
        // watcher (debounced) and the configured module interface compiler.
        // The default mocha timeout is 500000ms for scenario tests, so no
        // extended timeout is needed.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        assert.ok(util.checkFileExistsSync(mathModuleFile), `expected generated module interface file: ${mathModuleFile}`);
        await util.deleteFile(mathModuleFile);
        assert.ok(!util.checkFileExistsSync(mathModuleFile), `expected deleted module interface file: ${mathModuleFile}`);

        // Touch the interface source (the content stays the same).
        const interfaceSource: string = path.join(workspacePath(), "math.cppm");
        const originalContent: string = await util.readFileText(interfaceSource);
        await util.writeFileText(interfaceSource, originalContent);

        // Poll until the module interface file is regenerated (the watcher
        // debounces, and the generation itself is asynchronous)...
        const deadline: number = Date.now() + testHelpers.defaultTimeout;
        while (Date.now() < deadline) {
            if (util.checkFileExistsSync(mathModuleFile)) {
                break;
            }
            await testHelpers.delay(500);
        }
        assert.ok(util.checkFileExistsSync(mathModuleFile), `expected regenerated module interface file: ${mathModuleFile}`);
        // ...and until the generation has QUIESCED: the fake compiler
        // rewrites both fixture files on every invocation, so a later
        // invocation of the still-running generation could recreate the
        // file the NEXT test deletes (its missing-module precondition),
        // causing intermittent failures.
        await awaitGenerationQuiescence(mathModuleFile, "after the interface source changed");
    });

    test("generation restores a missing module file and refreshes the already-open importer", async function(): Promise<void> {
        // Open an importer whose first parse happens while its module
        // interface file is ABSENT (deleted here): the import fails to
        // resolve. A watched module edit triggers the generation that
        // restores the file, and the IntelliSense refresh updates the
        // ALREADY-OPEN document -- no reopening, no configuration change.
        // This test runs before any importer has been opened: the
        // IntelliSense engine keeps parsed module interface files open, so
        // deleting one only works before it was read.
        const geometryModuleFile: string = path.join(generatedModulesDir(), "geometry.eifc");
        await util.deleteFile(geometryModuleFile);
        assert.ok(!util.checkFileExistsSync(geometryModuleFile), `expected deleted module interface file: ${geometryModuleFile}`);

        // main5.cpp has no compile_commands.json entry (it is parsed with
        // the default configuration) and has never been opened in this
        // session, so its first parse reads the module files from disk.
        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main5.cpp");

        // The geometry import cannot resolve: the diagnostics report the
        // missing module file, and the hover on the geometry symbol is
        // empty.
        const missingModuleDiagnostic: () => boolean = (): boolean =>
            vscode.languages.getDiagnostics(document.uri).some(d => d.message.includes("could not find module file"));
        const negativeDeadline: number = Date.now() + 15000;
        while (Date.now() < negativeDeadline && !missingModuleDiagnostic()) {
            await testHelpers.delay(500);
        }
        assert.ok(missingModuleDiagnostic(),
            "expected a 'could not find module file' diagnostic while the module interface file is absent");
        {
            const text: string = document.getText();
            const useIndex: number = text.indexOf("square_area(3)");
            assert.ok(useIndex >= 0, "use statement not found in document");
            const hovers: vscode.Hover[] = <vscode.Hover[]> await vscode.commands.executeCommand(
                'vscode.executeHoverProvider', document.uri, document.positionAt(useIndex + 1));
            assert.strictEqual(hovers.length, 0, "expected no hover on the geometry symbol while its module interface file is absent");
        }

        // A watched module edit (the geometry module's interface unit)
        // triggers the regeneration: the module interface file is restored
        // and the IntelliSense refresh re-evaluates the open documents.
        // The checked-in asset is modified for the duration of the edit:
        // restore it in a finally block, so a failed assertion or timeout
        // in between does not leave it modified for the remaining tests
        // and for local runs.
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const originalContent: string = await util.readFileText(geometrySource);
        try {
            await util.writeFileText(geometrySource, originalContent + "\n// watched module edit\n");

            const restoredDeadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < restoredDeadline && !util.checkFileExistsSync(geometryModuleFile)) {
                await testHelpers.delay(500);
            }
            assert.ok(util.checkFileExistsSync(geometryModuleFile), `expected restored module interface file: ${geometryModuleFile}`);

            // Give the diagnostics time to settle after the refresh's re-parse,
            // then apply the same fixture-format compatibility guard as the
            // import resolution test: when the language server cannot READ the
            // checked-in module interface files (module file format version
            // churn), the restoration still succeeds but the semantic
            // assertions can never pass -- dynamically skip them (the
            // missing-file diagnostics above still fail, and the modified
            // source is restored).
            await testHelpers.delay(5000);
            const moduleFileUnreadable: vscode.Diagnostic[] = moduleFileUnreadableDiagnostics(document);
            if (moduleFileUnreadable.length > 0) {
                console.warn("    Dynamically skipping module semantic assertions: " + moduleFileUnreadable.map(d => d.message).join("; "));
                return;
            }

            // The already-open document recovered without being reopened and
            // without changing its configuration: the generation's refresh
            // explicitly restarts IntelliSense for the open documents, so the
            // hover on the geometry symbol resolves...
            await assertHoverResolves(document, "return square_area(3);", "square_area");
            // ...and the missing-module diagnostic cleared.
            const clearedDeadline: number = Date.now() + testHelpers.defaultTimeout;
            while (Date.now() < clearedDeadline && missingModuleDiagnostic()) {
                await testHelpers.delay(500);
            }
            assert.ok(!missingModuleDiagnostic(), "expected the 'could not find module file' diagnostic to clear after the regeneration");
        } finally {
            // Restore the source content for the remaining tests.
            await util.writeFileText(geometrySource, originalContent);
        }
    });

    test("module interface files are generated and module imports resolve (main.cpp)", async function(): Promise<void> {
        // The module interface files for the workspace's module interface
        // units (math.cppm, math.ixx) were generated into the module search
        // path directory when the language server was started.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const geometryModuleFile: string = path.join(generatedModulesDir(), "geometry.eifc");
        assert.ok(util.checkFileExistsSync(mathModuleFile), `expected generated module interface file: ${mathModuleFile}`);
        assert.ok(util.checkFileExistsSync(geometryModuleFile), `expected generated module interface file: ${geometryModuleFile}`);

        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main.cpp");

        // Verify that the compile_commands.json entry for this file was
        // applied to the translation unit.
        await assertSentinelDefineApplied(document, "return compile_database_sentinel_value;", "compile_database_sentinel_value");

        // Give the diagnostics time to settle after the parse.
        await testHelpers.delay(5000);
        const diagnostics: vscode.Diagnostic[] = vscode.languages.getDiagnostics(document.uri);
        const moduleFileNotFound: vscode.Diagnostic[] = diagnostics.filter(d => d.message.includes("could not find module file"));
        if (moduleFileNotFound.length > 0) {
            // The generated module interface files were verified to exist in
            // the search directory above, so "could not find module file"
            // indicates a regression in the settings-to-environment plumbing
            // itself: fail rather than skip.
            assert.fail(`module interface files exist but are not found: ${moduleFileNotFound.map(d => d.message).join("; ")}`);
        }
        // Skip the semantic assertions only when the language server reports
        // that it cannot *read* the checked-in module interface files, which
        // happens when a future language server build no longer understands
        // their format (module file format version churn).
        const moduleFileUnreadable: vscode.Diagnostic[] = moduleFileUnreadableDiagnostics(document);
        if (moduleFileUnreadable.length > 0) {
            console.warn("    Dynamically skipping module semantic assertions: " + moduleFileUnreadable.map(d => d.message).join("; "));
            return;
        }

        // The module interface files were found and imported: the entities
        // exported by the imported modules are visible to IntelliSense,
        // including variables exported from inside a namespace (which
        // requires the variable support of the module interface file
        // format; see edgcpp/compiler#58 and edgcpp/compiler#631).
        await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "add");
        await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "k_answer");
    });

    test("an imported module is regenerated although the language server keeps its interface file open", async function(): Promise<void> {
        // The IntelliSense engine keeps a module interface file it has read
        // mapped for the lifetime of its process: on Windows it can then be
        // neither overwritten nor removed, and neither closing the importing
        // documents nor restarting their IntelliSense releases it. main.cpp
        // is still open from the previous test and imports math, so
        // math.eifc is in use: the regeneration stops the language server to
        // release the file, regenerates, and starts the language server
        // again.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const document: vscode.TextDocument | undefined = vscode.workspace.textDocuments.find(
            (open: vscode.TextDocument): boolean => open.uri.fsPath === path.join(workspacePath(), "main.cpp"));
        assert.ok(document, "expected main.cpp to be open from the import resolution test");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        try {
            const beforeEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `${originalSource}\n// edited while the module is imported\n`);
            await awaitModuleFileRegeneration(mathModuleFile, beforeEdit, "after an imported module's source changed");
            // The language server came back: IntelliSense resolves the
            // import again (with the same fixture-format compatibility guard
            // as the import resolution test).
            await testHelpers.delay(5000);
            if (moduleFileUnreadableDiagnostics(document).length === 0) {
                await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "add");
            }
        } finally {
            // The restore triggers another such regeneration (the restarted
            // language server has read the file again): let it finish before
            // the next test.
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the imported module's source was restored");
        }
    });

    // The in-use handling of module interface files is Windows-specific: only
    // there can a file another process has mapped not be replaced.
    const windowsOnlyIt: Mocha.TestFunction | Mocha.PendingTestFunction = process.platform === "win32" ? test : test.skip;

    windowsOnlyIt("does not restart the language server again and again while another process keeps a module interface file open", async function(): Promise<void> {
        // Another process -- not the language server -- keeps math.eifc open
        // the way the engine does (readable by others, not writable) while
        // main.cpp, still open from the previous test, imports math. Editing
        // the module then leads to ONE stop attempt: the file is still in use
        // with the language server stopped, so it is held by another process,
        // and no further stop is attempted for it until its retry period has
        // passed. Without that, the recreated client's startup generation
        // would find the file in use too and request a stop again -- an
        // endless cycle of language server restarts without any further edit.
        // Once the other process has released the file, the module is
        // regenerated.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        assert.ok(
            vscode.workspace.textDocuments.some((open: vscode.TextDocument): boolean => open.uri.fsPath === path.join(workspacePath(), "main.cpp")),
            "expected main.cpp to be open from the previous tests");

        const monitor: ReturnType<typeof startLanguageServerMonitor> = startLanguageServerMonitor();
        const { serverPids, awaitServerPids } = monitor;

        // The other process: it holds the file until the release file exists.
        const releaseFile: string = path.join(workspacePath(), "build", "release-output-holder");
        const holder: child_process.ChildProcess = child_process.spawn("powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command",
                `$f = [System.IO.File]::Open('${mathModuleFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
                `while (-not (Test-Path -LiteralPath '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
            { stdio: ["ignore", "pipe", "ignore"] });
        const holderExited: Promise<void> = new Promise<void>((resolve: () => void) => holder.on("exit", () => resolve()));
        try {
            await awaitServerPids(1, "before the test");
            await new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
                holder.stdout?.setEncoding("utf8");
                holder.stdout?.on("data", (data: string) => {
                    if (data.includes("held")) {
                        resolve();
                    }
                });
                holder.on("error", reject);
                holder.on("exit", (code: number | null) => reject(new Error(`the other process exited before it held the file (${code})`)));
            });

            const serversBeforeEdit: number = serverPids.size;
            const beforeEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `${originalSource}\n// edited while another process keeps the module interface file open\n`);

            // The stop attempt: the language server is restarted once.
            await awaitServerPids(serversBeforeEdit + 1, "after the stop attempt");
            await testHelpers.delay(2000);
            const serversAfterStopAttempt: number = serverPids.size;
            assert.strictEqual(mtimeOfMathModule(), beforeEdit, "the module interface file is still held by the other process");

            // No further restart while the other process keeps the file: the
            // next attempt waits for the retry period. (The window is
            // chosen with a margin on both sides: an unthrottled cycle would
            // restart about 13 s after the stop attempt, and the legitimate
            // retry not before about 42 s after it.)
            await testHelpers.delay(25000);
            assert.strictEqual(serverPids.size, serversAfterStopAttempt, "the language server was restarted again although another process still keeps the file open");
            assert.strictEqual(mtimeOfMathModule(), beforeEdit, "the module interface file is still held by the other process");

            // The other process releases the file: the module is regenerated
            // (by the next attempt, which now succeeds).
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await awaitModuleFileRegeneration(mathModuleFile, beforeEdit, "after the other process released the module interface file");
            await awaitServerPids(serversAfterStopAttempt + 1, "for the regeneration");
        } finally {
            // Release the other process, and let the regeneration that the
            // restore triggers finish before the next test.
            monitor.stop();
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await util.deleteFile(releaseFile);
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the external-lock test were restored");
        }
    });

    windowsOnlyIt("regenerates a module with unknowable dependencies once the other process releases its file, although the regeneration with the language server stopped left it deferred", async function(): Promise<void> {
        // The unit has UNKNOWABLE dependencies (a macro include), and
        // another process keeps its module interface file open while the
        // macro-included header changes. The stop attempt cannot regenerate
        // the module -- the file is in use even with the language server
        // stopped --, and the recreated client's startup generation may
        // take the inputs of such units as unchanged since the
        // stopped-server generation. Not so for the unit that generation
        // left DEFERRED: its regeneration is still pending. Skipped as
        // unchanged, nothing would be found in use, the other process's
        // lock and its retry would be forgotten, and the module would stay
        // stale once the file is released.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_generation_probe.inc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        const monitor: ReturnType<typeof startLanguageServerMonitor> = startLanguageServerMonitor();
        const { serverPids, awaitServerPids } = monitor;
        // The other process: it holds the file until the release file exists.
        // Started once the unit has its header (below): the file must be
        // replaceable until then.
        const releaseFile: string = path.join(workspacePath(), "build", "release-output-holder");
        let holderExited: Promise<void> = Promise.resolve();
        try {
            await awaitServerPids(1, "before the test");
            // The unit gains the macro-included header. The regeneration its
            // change triggers needs the language server stopped (the open
            // importer maps the module's interface file); let it finish --
            // the stop waits for its quiet period -- before anything else
            // changes: until no further language server comes up within
            // that period and the generation is idle.
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            const beforeUnitEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `module;\n#define MATH_GENERATION_PROBE_HEADER "math_generation_probe.inc"\n#include MATH_GENERATION_PROBE_HEADER\n\n${originalSource}`);
            await awaitModuleFileRegeneration(mathModuleFile, beforeUnitEdit, "after the unit acquired a macro-included header");
            for (;;) {
                const serversBeforeWaiting: number = serverPids.size;
                await testHelpers.delay(12000);
                await awaitGenerationIdle("after the unit acquired a macro-included header");
                if (serverPids.size === serversBeforeWaiting) {
                    break;
                }
            }

            // The other process takes the module interface file.
            const holding: child_process.ChildProcess = child_process.spawn("powershell.exe",
                ["-NoProfile", "-NonInteractive", "-Command",
                    `$f = [System.IO.File]::Open('${mathModuleFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
                    `while (-not (Test-Path -LiteralPath '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
                { stdio: ["ignore", "pipe", "ignore"] });
            holderExited = new Promise<void>((resolve: () => void) => holding.on("exit", () => resolve()));
            await new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
                holding.stdout?.setEncoding("utf8");
                holding.stdout?.on("data", (data: string) => {
                    if (data.includes("held")) {
                        resolve();
                    }
                });
                holding.on("error", reject);
                holding.on("exit", (code: number | null) => reject(new Error(`the other process exited before it held the file (${code})`)));
            });

            // The macro-included header changes: the regeneration stops the
            // language server once, but the file is in use even then.
            const serversBeforeHeaderEdit: number = serverPids.size;
            const beforeHeaderEdit: number = mtimeOfMathModule();
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test (edited)\n");
            await awaitServerPids(serversBeforeHeaderEdit + 1, "after the stop attempt");
            await testHelpers.delay(2000);
            const serversAfterStopAttempt: number = serverPids.size;
            assert.strictEqual(mtimeOfMathModule(), beforeHeaderEdit, "the module interface file is still held by the other process");

            // The other process releases the file: the pending regeneration
            // of the module now takes place (with the language server
            // stopped once more, the new one having mapped the stale file).
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await awaitModuleFileRegeneration(mathModuleFile, beforeHeaderEdit, "after the other process released the module interface file");
            await awaitServerPids(serversAfterStopAttempt + 1, "for the regeneration");
        } finally {
            // Release the other process, and let the regeneration that the
            // restore triggers finish before the next test.
            monitor.stop();
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await util.deleteFile(releaseFile);
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            await util.deleteFile(probeHeader);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the external-lock test with unknowable dependencies were restored");
        }
    });

    windowsOnlyIt("does not stop the language server again for a file another process keeps open because a regeneration the replaced client had queued found nothing in use", async function(): Promise<void> {
        // The regeneration with the language server stopped recreates the
        // clients. A regeneration the replaced client had queued on the
        // shared generation chain by then runs after that, and examines
        // nothing. It must not report "nothing in use": that cleared what
        // the stopped-server regeneration had remembered about the file
        // another process keeps open -- its lock and the retry --, and the
        // recreated client then stopped the language server again for that
        // file.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const compilerScript: string = fakeModuleCompilerPath();
        const fixturesDir: string = moduleFilesDir();
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const originalSource: string = await util.readFileText(mathSource);
        const originalScript: string = await util.readFileText(compilerScript);
        const editedSource: string = `${originalSource}\n// edited while another process keeps the module interface file open\n`;
        const monitor: ReturnType<typeof startLanguageServerMonitor> = startLanguageServerMonitor();
        const { serverPids, awaitServerPids } = monitor;
        // The other process: it holds the file until the release file exists.
        const releaseFile: string = path.join(workspacePath(), "build", "release-output-holder");
        let holderExited: Promise<void> = Promise.resolve();
        try {
            await awaitServerPids(1, "before the test");
            // A compiler that takes its time (about five seconds per unit):
            // the regeneration with the stopped language server then stays
            // on the generation chain long enough for a regeneration to be
            // queued behind it.
            await util.writeFileText(compilerScript,
                `@echo off\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\nping -n 6 127.0.0.1 >nul\r\n`);

            // The other process takes the module interface file.
            const holding: child_process.ChildProcess = child_process.spawn("powershell.exe",
                ["-NoProfile", "-NonInteractive", "-Command",
                    `$f = [System.IO.File]::Open('${mathModuleFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
                    `while (-not (Test-Path -LiteralPath '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
                { stdio: ["ignore", "pipe", "ignore"] });
            holderExited = new Promise<void>((resolve: () => void) => holding.on("exit", () => resolve()));
            await new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
                holding.stdout?.setEncoding("utf8");
                holding.stdout?.on("data", (data: string) => {
                    if (data.includes("held")) {
                        resolve();
                    }
                });
                holding.on("error", reject);
                holding.on("exit", (code: number | null) => reject(new Error(`the other process exited before it held the file (${code})`)));
            });

            // The module changes: its regeneration finds the file in use,
            // and the language server is stopped for it after the quiet
            // period. The server that is running now is the one to go.
            const serversBeforeEdit: number = serverPids.size;
            const serverBeforeTheStop: number | undefined = Array.from(serverPids).map(Number).find(isProcessRunning);
            assert.ok(serverBeforeTheStop !== undefined, "expected a running language server");
            const beforeEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, editedSource);

            // The moment the language server is gone (the stop for the
            // regeneration), the module changes once more: the client that
            // is being replaced requests a regeneration, which the chain
            // runs after the regeneration with the stopped language server
            // -- the one that recreates the clients.
            const stopDeadline: number = Date.now() + testHelpers.defaultTimeout;
            while (isProcessRunning(serverBeforeTheStop) && Date.now() < stopDeadline) {
                await testHelpers.delay(50);
            }
            assert.strictEqual(isProcessRunning(serverBeforeTheStop), false, "the language server was not stopped for the regeneration");
            await util.writeFileText(mathSource, `${editedSource}// edited while the language server is stopped for the regeneration\n`);

            // The stop attempt: the language server is restarted once; the
            // file is still in use even with the language server stopped.
            await awaitServerPids(serversBeforeEdit + 1, "after the stop attempt");
            await testHelpers.delay(2000);
            const serversAfterStopAttempt: number = serverPids.size;
            assert.strictEqual(mtimeOfMathModule(), beforeEdit, "the module interface file is still held by the other process");

            // No further stop while the other process keeps the file: the
            // queued regeneration of the replaced client examined nothing,
            // and must not have cleared the lock. (The window is longer than
            // the restart cycle, which would stop the server about 13 s
            // after the stop attempt.)
            await testHelpers.delay(25000);
            assert.strictEqual(serverPids.size, serversAfterStopAttempt,
                "the language server was stopped again for a file another process keeps open");
            assert.strictEqual(mtimeOfMathModule(), beforeEdit, "the module interface file is still held by the other process");

            // The other process releases the file: the module is regenerated.
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await awaitModuleFileRegeneration(mathModuleFile, beforeEdit, "after the other process released the module interface file");
        } finally {
            // Release the other process, restore the compiler and the
            // source, and let the regeneration the restore triggers finish
            // before the next test.
            monitor.stop();
            await util.writeFileText(releaseFile, "");
            await holderExited;
            await util.deleteFile(releaseFile);
            await util.writeFileText(compilerScript, originalScript);
            const beforeRestore: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, originalSource);
            await waitForModuleFileRegeneration(mathModuleFile, beforeRestore);
            await awaitGenerationIdle("after the sources of the queued-regeneration test were restored");
        }
    });

    windowsOnlyIt("does not rebuild a module with unknowable dependencies again after the regeneration with the language server stopped", async function(): Promise<void> {
        // A unit with UNKNOWABLE dependencies (a macro include) is stale on
        // the first check of every generation: whatever triggers a
        // generation rebuilds it. main.cpp, still open from the previous
        // tests, imports math, so the IntelliSense engine maps each new
        // math.eifc: rebuilding the module needs the language server
        // stopped, and the clients are recreated afterwards. The recreated
        // client used to run its startup generation like after a language
        // server crash, and that generation rebuilt the unit once more
        // although nothing had changed. When the new language server had
        // read the fresh output already, the rebuild found it in use and
        // requested another stop: an endless cycle of language server
        // restarts without any further edit; otherwise it was a redundant
        // rebuild. The recreated client now takes the result of the
        // generation with the stopped server as its own.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_generation_probe.inc");
        const compilerScript: string = fakeModuleCompilerPath();
        const fixturesDir: string = moduleFilesDir();
        const counterFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-unknowable-dependencies-count.txt");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const invocationCount: () => number = (): number => {
            try {
                return fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter((line: string): boolean => line.trim() !== "").length;
            } catch {
                return 0;
            }
        };
        const originalSource: string = await util.readFileText(mathSource);
        const originalScript: string = await util.readFileText(compilerScript);
        assert.ok(
            vscode.workspace.textDocuments.some((open: vscode.TextDocument): boolean => open.uri.fsPath === path.join(workspacePath(), "main.cpp")),
            "expected main.cpp to be open from the previous tests");
        const monitor: ReturnType<typeof startLanguageServerMonitor> = startLanguageServerMonitor();
        const { serverPids, awaitServerPids } = monitor;
        try {
            // The fake compiler, counting its invocations.
            if (process.platform === 'win32') {
                await util.writeFileText(compilerScript,
                    `@echo off\r\necho invoked>>"${counterFile}"\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
            } else {
                await util.writeFileText(compilerScript,
                    `#!/bin/sh\necho invoked>>"${counterFile}"\ncp "${fixturesDir}"/*.eifc "$PWD/"\ntouch "$PWD"/*.eifc\n`);
                await util.chmodAsync(compilerScript, '755');
            }
            await util.writeFileText(counterFile, "");
            await awaitServerPids(1, "before the test");
            // The unit gains a macro-included header. Whether rebuilding it
            // needs the language server stopped or not: afterwards the open
            // importer has read the module's interface file again (verified
            // through IntelliSense, with the fixture-format compatibility
            // guard of the import resolution test).
            const withProbeHeader: string =
                `module;\n#define MATH_GENERATION_PROBE_HEADER "math_generation_probe.inc"\n#include MATH_GENERATION_PROBE_HEADER\n\n${originalSource}`;
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            const beforeProbeHeader: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, withProbeHeader);
            await awaitModuleFileRegeneration(mathModuleFile, beforeProbeHeader, "after the unit acquired a macro-included header");
            const document: vscode.TextDocument | undefined = vscode.workspace.textDocuments.find(
                (open: vscode.TextDocument): boolean => open.uri.fsPath === path.join(workspacePath(), "main.cpp"));
            assert.ok(document, "expected main.cpp to be open from the previous tests");
            await testHelpers.delay(5000);
            if (moduleFileUnreadableDiagnostics(document).length === 0) {
                await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "add");
            }

            // The unit changes once: its regeneration stops the language
            // server ONCE, for ONE generation with the stopped server (the
            // module's output is in use until then). The module interface
            // compiler is invoked three times: the module's preprocess-only
            // pass (the unit's dependencies are unknowable, so the generator
            // asks the front end which files it reads -- this front end does
            // not know the pass and compiles instead), the module itself,
            // and the other module, whose output the fake compiler rewrites
            // on every invocation and whose identity check finds rewritten.
            const serversBeforeEdit: number = serverPids.size;
            const invocationsBeforeEdit: number = invocationCount();
            const beforeEdit: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, `${withProbeHeader}\n// edited while the module is imported\n`);
            await awaitServerPids(serversBeforeEdit + 1, "for the regeneration of the imported module");
            await awaitModuleFileRegeneration(mathModuleFile, beforeEdit, "after an imported module with unknowable dependencies changed");
            const serversAfterRegeneration: number = serverPids.size;
            const invocationsAfterRegeneration: number = invocationCount();
            assert.strictEqual(invocationsAfterRegeneration, invocationsBeforeEdit + 3,
                "expected the edit to cost one generation with the stopped server (three invocations: the module's preprocess-only pass, the module, and the other one the fake compiler rewrites)");

            // ...and the client recreated after it does not rebuild the
            // unit again, although it is stale on the first check of every
            // generation: neither the compiler nor the language server is
            // started again without an edit. (The window is longer than
            // the restart cycle, which would restart about 13 s after the
            // stop.)
            await testHelpers.delay(25000);
            assert.strictEqual(invocationCount(), invocationsAfterRegeneration,
                "the module interface compiler was invoked again without any further edit: the client recreated after the stop rebuilt the module once more");
            assert.strictEqual(serverPids.size, serversAfterRegeneration,
                "the language server was restarted again without any further edit: the client recreated after the stop found the module's fresh output in use");
        } finally {
            // Restore the unit, the compiler and the header: the
            // regeneration that the restore triggers may stop the language
            // server once more; let it finish before the next test.
            monitor.stop();
            await util.writeFileText(mathSource, originalSource);
            await util.writeFileText(compilerScript, originalScript);
            if (process.platform !== 'win32') {
                await util.chmodAsync(compilerScript, '755');
            }
            await util.deleteFile(probeHeader);
            await util.deleteFile(counterFile);
            await waitForModuleFileRegeneration(mathModuleFile, mtimeOfMathModule());
            await awaitGenerationIdle("after the sources of the unknowable-dependencies test were restored");
        }
    });

    windowsOnlyIt("regenerates a module whose macro-included header changed while the clients were recreated after a regeneration with the language server stopped", async function(): Promise<void> {
        // After a regeneration with the language server stopped the clients
        // are recreated: the old client is disposed, and its successor's
        // startup generation runs -- debounced -- once it started. The old
        // client's dependency watchers used to go with it, and the successor
        // installed its own only when that generation ran: a change to a
        // macro-included header in the meantime was reported by nobody --
        // the workspace watcher does not cover the header's extension, and
        // the header is in no fingerprint --, and the module stayed stale,
        // since the successor took the result of the generation with the
        // stopped server as its own on the assumption that nothing had
        // changed since. The watchers are handed over to the successor now:
        // the change is seen, and the module is rebuilt.
        const mathModuleFile: string = path.join(generatedModulesDir(), "math.eifc");
        const mtimeOfMathModule: () => number = (): number => mtimeOfModuleFile(mathModuleFile) ?? -1;
        const mathSource: string = path.join(workspacePath(), "math.cppm");
        const probeHeader: string = path.join(workspacePath(), "math_generation_probe.inc");
        const compilerScript: string = fakeModuleCompilerPath();
        const fixturesDir: string = moduleFilesDir();
        const counterFile: string = path.join(os.tmpdir(), "cpptools-cppmodules-handover-count.txt");
        const invocationCount: () => number = (): number => {
            try {
                return fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter((line: string): boolean => line.trim() !== "").length;
            } catch {
                return 0;
            }
        };
        const originalSource: string = await util.readFileText(mathSource);
        const originalScript: string = await util.readFileText(compilerScript);
        const monitor: ReturnType<typeof startLanguageServerMonitor> = startLanguageServerMonitor();
        const { serverPids, awaitServerPids } = monitor;
        try {
            // The fake compiler, counting its invocations.
            await util.writeFileText(compilerScript,
                `@echo off\r\necho invoked>>"${counterFile}"\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
            await util.writeFileText(counterFile, "");
            await awaitServerPids(1, "before the test");
            // The unit gains a macro-included header, and the open importer
            // reads the module's interface file again (verified through
            // IntelliSense): the module's output is in use by the language
            // server afterwards.
            const withProbeHeader: string =
                `module;\n#define MATH_GENERATION_PROBE_HEADER "math_generation_probe.inc"\n#include MATH_GENERATION_PROBE_HEADER\n\n${originalSource}`;
            await util.writeFileText(probeHeader, "// macro-included by math.cppm for the duration of the test\n");
            const beforeProbeHeader: number = mtimeOfMathModule();
            await util.writeFileText(mathSource, withProbeHeader);
            await awaitModuleFileRegeneration(mathModuleFile, beforeProbeHeader, "after the unit acquired a macro-included header");
            const document: vscode.TextDocument | undefined = vscode.workspace.textDocuments.find(
                (open: vscode.TextDocument): boolean => open.uri.fsPath === path.join(workspacePath(), "main.cpp"));
            assert.ok(document, "expected main.cpp to be open from the previous tests");
            await testHelpers.delay(5000);
            if (moduleFileUnreadableDiagnostics(document).length === 0) {
                await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "add");
            }

            // The unit changes: its regeneration stops the language server,
            // regenerates, and the clients are recreated.
            const serversBeforeEdit: number = serverPids.size;
            await util.writeFileText(mathSource, `${withProbeHeader}\n// edited while the module is imported\n`);
            await awaitServerPids(serversBeforeEdit + 1, "for the regeneration of the imported module");
            // The recreated language server is up while the recreated
            // client's startup generation is still pending (it is
            // debounced): the change to the header lands in the span that
            // the old client's watchers used to leave unobserved.
            await assertHoverResolves(document, "return add(1, 2) + square_area(3) - math::k_answer;", "add");
            const invocationsBeforeHeaderEdit: number = invocationCount();
            await util.writeFileText(probeHeader, "// macro-included by math.cppm -- edited while the clients were recreated\n");
            // The header is in no fingerprint: the module is rebuilt because
            // the change was SEEN -- right away, or, if the new language
            // server mapped the module's fresh output already, with the
            // language server stopped once more (after its quiet period).
            const rebuildDeadline: number = Date.now() + 30000;
            while (invocationCount() <= invocationsBeforeHeaderEdit && Date.now() < rebuildDeadline) {
                await testHelpers.delay(250);
            }
            assert.ok(invocationCount() > invocationsBeforeHeaderEdit,
                "the module interface compiler was not invoked after the macro-included header changed while the clients were recreated: the change went unobserved");
        } finally {
            // Restore the unit, the compiler and the header: the
            // regeneration that the restore triggers may stop the language
            // server once more; let it finish before the next test.
            monitor.stop();
            await util.writeFileText(mathSource, originalSource);
            await util.writeFileText(compilerScript, originalScript);
            await util.deleteFile(probeHeader);
            await util.deleteFile(counterFile);
            await waitForModuleFileRegeneration(mathModuleFile, mtimeOfMathModule());
            await awaitGenerationIdle("after the sources of the hand-over test were restored");
        }
    });

});

/* **************************************************************************** */

suite("C++20 modules file type tests", function(): void {
    suiteSetup(async function(): Promise<void> {
        await testHelpers.activateCppExtension();
    });

    test("Module interface files are opened as C++ (.cppm)", async () => {
        const document: vscode.TextDocument = await vscode.workspace.openTextDocument(workspacePath() + "/math.cppm");
        await vscode.window.showTextDocument(document);
        assert.strictEqual(document.languageId, 'cpp');
    });

    test("Module interface files are opened as C++ (.ixx)", async () => {
        const document: vscode.TextDocument = await vscode.workspace.openTextDocument(workspacePath() + "/math.ixx");
        await vscode.window.showTextDocument(document);
        assert.strictEqual(document.languageId, 'cpp');
    });
});

/* **************************************************************************** */

suite("compile_commands.json with GCC and Clang C++20 module flags", function(): void {
    let cpptools: apit.CppToolsTestApi;
    const disposables: vscode.Disposable[] = [];

    suiteSetup(async function(): Promise<void> {
        cpptools = await apit.getCppToolsTestApi(api.Version.v2) ?? assert.fail('Could not get CppToolsTestApi');
        disposables.push(cpptools);

        await writeCompileCommands([
            // The sentinel defines carried by the importers' entries let the
            // tests verify through IntelliSense (hover) that the database
            // entries were applied, rather than IntelliSense falling back to a
            // default configuration. GCC and Clang module flag spellings are
            // exercised through separate importers.
            compileCommandEntry("main.cpp", fakeCompilerPath("gcc"), gccModuleArgs(), ["-DCPPMODULES_COMPILE_COMMANDS_SENTINEL=1"]),
            compileCommandEntry("main4.cpp", fakeCompilerPath("clang++"), clangModuleArgs(`${toPosixPath(workspacePath())}/build/pcm`), ["-DCLANG_COMPILE_COMMANDS_SENTINEL=1"]),
            compileCommandEntry("math.cppm", fakeCompilerPath("gcc"), gccModuleArgs()),
            compileCommandEntry("math.ixx", fakeCompilerPath("gcc"), gccModuleArgs())
        ]);

        await changeCppProperties({
            configurations: [
                {
                    name: "C++20 modules",
                    compileCommands: [compileCommandsPath()],
                    intelliSenseMode: "gcc-x64",
                    cppStandard: "c++20"
                }
            ],
            version: 4
        },
        disposables);
    });

    suiteTeardown(function(): void {
        disposables.forEach(d => d.dispose());
    });

    test("IntelliSense is provided for the gcc module importer (main.cpp)", async () => {
        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main.cpp");

        // Verify that the compile_commands.json entry for this file -- the one
        // carrying the GCC module related flags -- was actually applied to the
        // translation unit (and not a fallback configuration).
        await assertSentinelDefineApplied(document, "return compile_database_sentinel_value;", "compile_database_sentinel_value");
    });

    test("IntelliSense is provided for the clang module importer (main4.cpp)", async () => {
        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main4.cpp");

        // Same verification for the Clang flag spellings.
        await assertSentinelDefineApplied(document, "return clang_compile_commands_sentinel_value;", "clang_compile_commands_sentinel_value");
    });
});

/* **************************************************************************** */

suite("custom configuration provider with module compiler args", function(): void {
    let cpptools: apit.CppToolsTestApi;
    let configurationProvidedBeforeCanProvide: boolean = false;
    // Accumulated across all provideConfigurations calls: the client may batch
    // several files into one request or send follow-up requests for already
    // open files, so assertions must not depend on which request happened to
    // be the last one.
    const providedUris: Set<string> = new Set();
    const supportedUris: Set<string> = new Set();
    const disposables: vscode.Disposable[] = [];

    // gcc-style module args for main2.cpp, MSVC-style module args for main3.cpp.
    // Each configuration sets a compilerPath and carries its sentinel define
    // inside `compilerArgs` -- the same array as the module flags -- so the
    // hover assertions verify that the compilerArgs themselves (not a separate
    // channel) reach the language server and are applied to the translation
    // unit. The `defines` field stays empty on purpose: when a sentinel was
    // delivered through `defines` instead, dropping the whole `compilerArgs`
    // array would go unnoticed. Known limitation, documented in the suite
    // header: the sentinel proves the array is applied, not each flag in it.
    const gccModuleConfig: api.SourceFileConfiguration = {
        includePath: [ "${workspaceFolder}" ],
        defines: [],
        intelliSenseMode: "gcc-x64",
        standard: "c++20",
        compilerPath: fakeCompilerPath("gcc"),
        compilerArgs: [...gccModuleArgs(), "-DPROVIDER_GCC_SENTINEL=1"]
    };
    const msvcModuleConfig: api.SourceFileConfiguration = {
        includePath: [ "${workspaceFolder}" ],
        defines: [],
        intelliSenseMode: "msvc-x64",
        standard: "c++20",
        compilerPath: fakeCompilerPath("cl", true),
        compilerArgs: [...msvcModuleArgs(), "/DPROVIDER_MSVC_SENTINEL=1"]
    };

    const provider: api.CustomConfigurationProvider = {
        name: "cpptoolsTest-modules",
        extensionId: "ms-vscode.cpptools-test-modules",
        canProvideConfiguration(document: vscode.Uri): Thenable<boolean> {
            supportedUris.add(document.toString());
            return Promise.resolve(true);
        },
        provideConfigurations(uris: vscode.Uri[]): Thenable<api.SourceFileConfigurationItem[]> {
            const result: api.SourceFileConfigurationItem[] = [];
            uris.forEach(uri => {
                const uriString: string = uri.toString();
                if (!supportedUris.has(uriString)) {
                    configurationProvidedBeforeCanProvide = true;
                }
                const configuration: api.SourceFileConfiguration = uri.path.endsWith("main3.cpp") ? msvcModuleConfig : gccModuleConfig;
                result.push({
                    uri: uriString,
                    configuration: configuration
                });
                providedUris.add(uriString);
            });
            return Promise.resolve(result);
        },
        dispose(): void {
            console.log("    disposed");
        },
        canProvideBrowseConfiguration(): Thenable<boolean> {
            return Promise.resolve(false);
        },
        provideBrowseConfiguration(): Thenable<api.WorkspaceBrowseConfiguration> {
            return Promise.resolve({ browsePath: [] });
        },
        canProvideBrowseConfigurationsPerFolder(): Thenable<boolean> {
            return Promise.resolve(false);
        },
        provideFolderBrowseConfiguration(_uri: vscode.Uri): Thenable<api.WorkspaceBrowseConfiguration> {
            return Promise.resolve({ browsePath: [] });
        }
    };

    suiteSetup(async function(): Promise<void> {
        cpptools = await apit.getCppToolsTestApi(api.Version.v6) ?? assert.fail('Could not get CppToolsTestApi');
        cpptools.registerCustomConfigurationProvider(provider);
        cpptools.notifyReady(provider);
        disposables.push(cpptools);

        await changeCppProperties({
            configurations: [ { name: "modules-provider", configurationProvider: provider.extensionId } ],
            version: 4
        },
        disposables);
    });

    suiteTeardown(async function(): Promise<void> {
        disposables.forEach(d => d.dispose());
        await util.deleteFile(cppPropertiesPath());
        await util.deleteFile(compileCommandsPath());
    });

    test("GCC-style module compiler args are delivered - main2.cpp", async () => {
        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main2.cpp");
        // Handshake check: the extension asked before configurations were
        // provided, and a configuration was provided for this file (the
        // accumulated set makes this independent of request batching or
        // follow-up requests). The assertions below observe the delivered
        // configuration through its effect on IntelliSense instead of re
        // -checking the provider's own return value.
        assert.strictEqual(configurationProvidedBeforeCanProvide, false);
        assert.ok(providedUris.has(document.uri.toString()), "no configuration provided for main2.cpp");

        // Verify that the configuration -- whose compilerArgs carry the GCC
        // module flags -- was actually delivered and applied for this
        // translation unit.
        await assertSentinelDefineApplied(document, "return provider_gcc_sentinel_value;", "provider_gcc_sentinel_value");
    });

    test("MSVC-style module compiler args are delivered - main3.cpp", async () => {
        const document: vscode.TextDocument = await openAndAwaitIntelliSenseReady(cpptools, disposables, "main3.cpp");
        // Handshake check, as above.
        assert.strictEqual(configurationProvidedBeforeCanProvide, false);
        assert.ok(providedUris.has(document.uri.toString()), "no configuration provided for main3.cpp");

        // Verify that the configuration -- whose compilerArgs carry the MSVC
        // module arguments -- was actually delivered and applied for this
        // translation unit.
        await assertSentinelDefineApplied(document, "return provider_msvc_sentinel_value;", "provider_msvc_sentinel_value");
    });
});
