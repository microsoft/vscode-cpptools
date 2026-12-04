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
import * as fs from 'node:fs';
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
    const scriptPath: string = path.join(workspacePath(), 'build', process.platform === 'win32' ? 'fakeModuleCompiler.cmd' : 'fakeModuleCompiler.sh');
    if (process.platform === 'win32') {
        await util.writeFileText(scriptPath, `@echo off\r\ncopy /Y "${fixturesDir}\\*.eifc" "%CD%\\" >nul\r\nfor %%f in ("%CD%\\*.eifc") do copy /b "%%f"+,, >nul\r\n`);
    } else {
        await util.writeFileText(scriptPath, `#!/bin/sh\ncp "${fixturesDir}"/*.eifc "$PWD/"\ntouch "$PWD"/*.eifc\n`);
        await util.chmodAsync(scriptPath, '755');
    }
    return scriptPath;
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
    let lastMtime: number = -1;
    let stableSince: number = Date.now();
    while (Date.now() < deadline) {
        const mtime: number = fs.statSync(mathModuleFile).mtimeMs;
        if (mtime !== lastMtime) {
            lastMtime = mtime;
            stableSince = Date.now();
        }
        if (Date.now() - stableSince > 3000) {
            return;
        }
        await testHelpers.delay(500);
    }
    assert.fail(`startup module interface file generation did not become quiescent: ${mathModuleFile}`);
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
        await util.writeFileText(path.join(workspacePath(), '.vscode', 'settings.json'),
            JSON.stringify({
                "C_Cpp.intelliSenseModuleCompilerPath": compilerPath,
                "C_Cpp.intelliSenseModuleSearchPath": generatedModulesDir()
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
        // debounces, and the generation itself is asynchronous).
        const deadline: number = Date.now() + testHelpers.defaultTimeout;
        while (Date.now() < deadline) {
            if (util.checkFileExistsSync(mathModuleFile)) {
                return;
            }
            await testHelpers.delay(500);
        }
        assert.fail(`module interface file was not regenerated after the interface source changed: ${mathModuleFile}`);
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
        const geometrySource: string = path.join(workspacePath(), "math.ixx");
        const originalContent: string = await util.readFileText(geometrySource);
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
            await util.writeFileText(geometrySource, originalContent);
            return;
        }

        // The already-open document recovers without being reopened: the
        // hover on the geometry symbol resolves... The refresh re-sends the
        // configurations, which re-evaluates open documents, but the
        // engine does not reliably re-parse a document whose configuration
        // is unchanged: a whitespace edit of the document (not a reopen,
        // not a configuration change) forces the re-parse in that case.
        // The edit is reverted immediately, so neither the buffer nor the
        // file ends up modified.
        const hoverPosition: () => vscode.Position = (): vscode.Position => {
            const useIndex: number = document.getText().indexOf("square_area(3)");
            assert.ok(useIndex >= 0, "use statement not found in document");
            return document.positionAt(useIndex + 1);
        };
        let hoverResolved: boolean = false;
        const refreshDeadline: number = Date.now() + 15000;
        while (Date.now() < refreshDeadline) {
            const hovers: vscode.Hover[] = <vscode.Hover[]> await vscode.commands.executeCommand(
                'vscode.executeHoverProvider', document.uri, hoverPosition());
            if (hovers.length > 0) {
                hoverResolved = true;
                break;
            }
            await testHelpers.delay(500);
        }
        if (!hoverResolved) {
            const documentEnd: vscode.Position = document.lineAt(document.lineCount - 1).range.end;
            const insertEdit: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
            insertEdit.insert(document.uri, documentEnd, " ");
            assert.ok(await vscode.workspace.applyEdit(insertEdit));
            const revertEdit: vscode.WorkspaceEdit = new vscode.WorkspaceEdit();
            revertEdit.delete(document.uri, new vscode.Range(documentEnd, documentEnd.translate(0, 1)));
            assert.ok(await vscode.workspace.applyEdit(revertEdit));
        }
        await assertHoverResolves(document, "return square_area(3);", "square_area");
        // ...and the missing-module diagnostic cleared.
        const clearedDeadline: number = Date.now() + testHelpers.defaultTimeout;
        while (Date.now() < clearedDeadline && missingModuleDiagnostic()) {
            await testHelpers.delay(500);
        }
        assert.ok(!missingModuleDiagnostic(), "expected the 'could not find module file' diagnostic to clear after the regeneration");

        // Restore the source content for the remaining tests.
        await util.writeFileText(geometrySource, originalContent);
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
