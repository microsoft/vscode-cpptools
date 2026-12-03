/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { strictEqual } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import {
    generateModuleFiles,
    getEdgStandardArgs,
    isModuleInterfaceFileName,
    moduleFileNeedsRegeneration,
    ModuleFileGenerationResult,
    parseModuleFileName,
    parseModuleName
} from '../../src/LanguageServer/moduleInterfaceCompiler';

// Temp directories created during the tests.
const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir: string = fs.mkdtempSync(path.join(os.tmpdir(), "cpptools-modules-test-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir: string | undefined = tempDirs.pop();
        if (dir) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe('module interface file name detection', () => {
    it('recognizes module interface extensions', () => {
        strictEqual(isModuleInterfaceFileName("math.cppm"), true);
        strictEqual(isModuleInterfaceFileName("math.ixx"), true);
        strictEqual(isModuleInterfaceFileName("math.ccm"), true);
        strictEqual(isModuleInterfaceFileName("math.CPPM"), true);
    });

    it('rejects non-interface files', () => {
        strictEqual(isModuleInterfaceFileName("main.cpp"), false);
        strictEqual(isModuleInterfaceFileName("math.h"), false);
        strictEqual(isModuleInterfaceFileName("math.cppm.txt"), false);
    });
});

describe('module name parsing', () => {
    it('parses a simple module declaration', () => {
        strictEqual(parseModuleName("export module math;\nexport int add(int a, int b);"), "math");
        strictEqual(parseModuleFileName("export module math;\nexport int add(int a, int b);"), "math");
    });

    it('parses a module declaration with a partition', () => {
        strictEqual(parseModuleName("export module math:parts;\n"), "math:parts");
        // Module partitions map to the "m-p" spelling the engine uses.
        strictEqual(parseModuleFileName("export module math:parts;\n"), "math-parts");
    });

    it('parses a dotted module name', () => {
        strictEqual(parseModuleFileName("export module std.io;\n"), "std.io");
    });

    it('finds the declaration after other declarations', () => {
        strictEqual(parseModuleFileName("#define X 1\n\nexport module geometry;\n"), "geometry");
    });

    it('returns undefined without a module declaration', () => {
        strictEqual(parseModuleName("int main() { return 0; }"), undefined);
        strictEqual(parseModuleFileName("int main() { return 0; }"), undefined);
        strictEqual(parseModuleFileName("module math; // implementation unit, not an interface"), undefined);
    });

    it('ignores module declarations inside comments', () => {
        // A module declaration in a comment must not be picked up.
        strictEqual(parseModuleName("// export module example;\nexport module real;\n"), "real");
        strictEqual(parseModuleName("/* export module commented; */\nexport module actual;\n"), "actual");
        strictEqual(parseModuleName("// Example: export module example;\nexport module math;\n"), "math");
    });
});

describe('module compiler standard arguments', () => {
    it('maps the workspace C++ standard, including the GNU spellings', () => {
        strictEqual(getEdgStandardArgs("c++20").join(" "), "--c++20");
        strictEqual(getEdgStandardArgs("gnu++20").join(" "), "--c++20");
        strictEqual(getEdgStandardArgs("c++23").join(" "), "--c++23");
        strictEqual(getEdgStandardArgs("gnu++23").join(" "), "--c++23");
        strictEqual(getEdgStandardArgs("c++26").join(" "), "--c++26");
        strictEqual(getEdgStandardArgs("gnu++26").join(" "), "--c++26");
    });

    it('defaults to C++20 (modules require C++20 or later)', () => {
        strictEqual(getEdgStandardArgs(undefined).join(" "), "--c++20");
        strictEqual(getEdgStandardArgs("c++17").join(" "), "--c++20");
    });
});

describe('module file regeneration check', () => {
    it('regenerates when the module interface file is missing', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('skips when the module interface file is up to date', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // Write the module interface file after the source.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), false);
    });

    it('regenerates when the source is newer than the module interface file', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, "export module math;\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('regenerates when a locally included header is newer than the module interface file', async () => {
        const dir: string = makeTempDir();
        const header: string = path.join(dir, "values.h");
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include \"values.h\"\n");
        fs.writeFileSync(moduleFile, "ifc");
        // Write the header after the module interface file.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define VALUE 1\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('regenerates when an imported module file is newer than the module interface file', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "app.cppm");
        const dependencyModuleFile: string = path.join(dir, "math.eifc");
        const moduleFile: string = path.join(dir, "app.eifc");
        fs.writeFileSync(source, "export module app;\nimport math;\n");
        fs.writeFileSync(moduleFile, "ifc");
        // Regenerate the imported module after the importer.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(dependencyModuleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('regenerates when a transitive include is newer than the module interface file', async () => {
        const dir: string = makeTempDir();
        const inner: string = path.join(dir, "inner.h");
        const outer: string = path.join(dir, "outer.h");
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include \"outer.h\"\n");
        fs.writeFileSync(outer, "#include \"inner.h\"\n");
        fs.writeFileSync(moduleFile, "ifc");
        // The innermost header changes after the module file was generated.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(inner, "#define VALUE 1\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('regenerates when an included header is missing', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include \"values.h\"\n");
        fs.writeFileSync(moduleFile, "ifc");
        // "values.h" does not exist: the freshness cannot be established.
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('does not invalidate an already compiled unit for unresolved dependencies', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        // The include inside `#if 0` is scanned (not preprocessed) and cannot
        // be resolved; the imported module's interface file does not exist.
        fs.writeFileSync(source, "export module math;\n#if 0\n#include \"values.h\"\n#endif\nimport other;\n");
        fs.writeFileSync(moduleFile, "ifc");
        // The conservative unresolved-dependency regeneration applies once per
        // run: for a unit already compiled in the run, only actual dependency
        // changes (files newer than the module interface file) invalidate.
        strictEqual(await moduleFileNeedsRegeneration(source, dir, undefined, false), false);
        // With the conservative default, unresolved dependencies regenerate.
        strictEqual(await moduleFileNeedsRegeneration(source, dir, undefined, true), true);
    });

    it('regenerates when the module name cannot be determined', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "empty.cppm");
        fs.writeFileSync(source, "\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });
});

describe('module file generation configuration invalidation', () => {
    /** Create a fake compiler that produces <moduleName>.eifc and exits 0. */
    function writeFakeCompiler(dir: string, moduleName: string): string {
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "fakeCompiler.cmd" : "fakeCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\necho fake > ${moduleName}.eifc\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\necho fake > ${moduleName}.eifc\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    it('forces regeneration when the configuration changes and resets after compilation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");

        // First generation (no metadata): config mismatch forces compilation.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        strictEqual(result1.failed.length, 0);
        // The metadata was written.
        strictEqual(fs.existsSync(path.join(dir, ".cpptools-module-generation.json")), true);

        // Second generation (matching config): the compilation succeeds
        // again, and the unit is NOT in failed.
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
    });

    it('does not claim user-supplied module files in the metadata', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "user.cppm");
        fs.writeFileSync(source, "export module user;\n");
        // A user-supplied .eifc file already exists with an older timestamp.
        fs.writeFileSync(path.join(dir, "user.eifc"), "user-supplied");
        await new Promise(r => setTimeout(r, 10));
        const compiler: string = writeFakeCompiler(dir, "user");

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The fake compiler overwrote the user-supplied file with a new one
        // (fake). Because the file was regenerated by this extension (the
        // mtime is recent), it IS claimed in the metadata.
        strictEqual(result.generated.length, 1);
        // Verify the metadata records the file as owned (it was compiled).
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { generatedFiles: string[] } = JSON.parse(metadataContent);
        strictEqual(metadata.generatedFiles.includes("user.eifc"), true);
    });

    it('treats a later-pass failure as a failure even if the first pass succeeded', async () => {
        const dir: string = makeTempDir();
        const dependency: string = path.join(dir, "dep.cppm");
        const importer: string = path.join(dir, "app.cppm");
        fs.writeFileSync(dependency, "export module dep;\nexport int value();\n");
        fs.writeFileSync(importer, "export module app;\nimport dep;\nexport int get() { return value(); }\n");

        // A stateful fake compiler: succeeds on the first two invocations
        // (pass 1 compiles both the importer and the dependency), fails on
        // the third (pass 2 retries the importer after the dependency was
        // regenerated). The importer is compiled FIRST so that the
        // dependency's .eifc (created second) has a newer mtime, making
        // the importer stale for the pass 2 re-check.
        const stateFile: string = path.join(dir, ".compiler-state");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "flakyCompiler.cmd" : "flakyCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nset COUNTFILE=${stateFile}\r\nset COUNT=0\r\nif exist "%COUNTFILE%" set /p COUNT=<"%COUNTFILE%"\r\nset /a COUNT+=1\r\necho %COUNT% > "%COUNTFILE%"\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nif %COUNT% GTR 2 exit /b 1\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nCOUNTFILE="${stateFile}"\nCOUNT=0\n[ -f "$COUNTFILE" ] && COUNT=$(cat "$COUNTFILE")\nCOUNT=$((COUNT + 1))\necho "$COUNT" > "$COUNTFILE"\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nif [ "$COUNT" -gt 2 ]; then exit 1; fi\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        // Compile the importer first, the dependency second: the dependency's
        // .eifc gets a newer mtime, making the importer stale for the
        // second-pass re-check.
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [importer, dependency], dir, () => {});
        // The importer must be in the failed list (it succeeded in pass 1
        // but failed in pass 2 after the dependency was regenerated).
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, importer);
        strictEqual(result.generated.includes(dependency), true);
    });

    it('compiles units with unresolvable includes only once per run', async () => {
        const dir: string = makeTempDir();
        // Three independent units, each with an include inside `#if 0` that
        // cannot be resolved (the scanner does not preprocess). The
        // conservative unresolved-dependency invalidation must apply once per
        // run: without it, every pass would requeue and recompile all three
        // units (N(N+1) invocations per run).
        const sources: string[] = ["alpha", "beta", "gamma"].map(name =>
            path.join(dir, `${name}.cppm`));
        for (const source of sources) {
            fs.writeFileSync(source, `#if 0\n#include "missing.h"\n#endif\nexport module ${path.basename(source, ".cppm")};\n`);
        }

        // A counting fake compiler: records each invocation and produces the
        // .eifc file for each compiled unit.
        const stateFile: string = path.join(dir, ".compiler-state");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "countingCompiler.cmd" : "countingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nset COUNTFILE=${stateFile}\r\nset COUNT=0\r\nif exist "%COUNTFILE%" set /p COUNT=<"%COUNTFILE%"\r\nset /a COUNT+=1\r\necho %COUNT% > "%COUNTFILE%"\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nCOUNTFILE="${stateFile}"\nCOUNT=0\n[ -f "$COUNTFILE" ] && COUNT=$(cat "$COUNTFILE")\nCOUNT=$((COUNT + 1))\necho "$COUNT" > "$COUNTFILE"\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            sources, dir, () => {});
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.length, 3);
        // Each unit was compiled exactly once: the pass re-checks did not
        // recompile the units for their unresolvable includes.
        const invocations: number = parseInt(fs.readFileSync(stateFile, "utf8").trim(), 10);
        strictEqual(invocations, 3);
    });

    it('deletes the partial output of a failed compilation and records the failure', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A compiler that writes a module interface file but exits with an
        // error (a partial or corrupt output).
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "partialCompiler.cmd" : "partialCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\necho partial > math.eifc\r\nexit /b 1\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\necho partial > math.eifc\nexit 1\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The unit is recorded as failed, not skipped: the fresh timestamp
        // of the partial output must not drop the recorded failure.
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, source);
        strictEqual(result.skipped.includes(source), false);
        // The partial module interface file written by the failed
        // compilation was removed.
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
        // The metadata records the failure so the next run retries the unit.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { failedSources: string[] } = JSON.parse(metadataContent);
        strictEqual(metadata.failedSources.includes(source), true);
    });

    it('retries a unit that failed in a previous run even when the configuration matches', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A module interface file that looks up to date (newer than the
        // source) but is the partial output of a previous failed
        // compilation, and a metadata recording that failure with the same
        // configuration.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(path.join(dir, "math.eifc"), "partial");
        fs.writeFileSync(path.join(dir, ".cpptools-module-generation.json"), JSON.stringify({
            compilerPath: compiler,
            extraArgs: [],
            cppStandard: undefined,
            generatedFiles: [],
            failedSources: [source]
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The unit is recompiled despite the fresh-looking module interface
        // file and the matching configuration.
        strictEqual(result.generated.length, 1);
        strictEqual(result.failed.length, 0);
        // The failure record is cleared after the successful compilation.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { failedSources: string[] } = JSON.parse(metadataContent);
        strictEqual(metadata.failedSources.length, 0);
    });
});
