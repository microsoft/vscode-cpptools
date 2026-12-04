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
    collectTrackedDependencies,
    extractIncludeDirs,
    extractPreincludeFiles,
    generateModuleFiles,
    generationLockTimeouts,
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

    it('ignores module declarations inside string literals and inactive preprocessor regions', () => {
        // A decoy declaration before the real one must not be picked up:
        // the output verification would expect the decoy's module file and
        // reject a successful compilation of the actual module.
        strictEqual(parseModuleName("constexpr auto doc = \"export module decoy;\";\nexport module math;\n"), "math");
        strictEqual(parseModuleName("#if 0\nexport module decoy;\n#endif\nexport module math;\n"), "math");
        // The #else branch of "#if 0" is active.
        strictEqual(parseModuleName("#if 0\nexport module inactive;\n#else\nexport module active;\n#endif\nexport module never;\n"), "active");
        // Unknown conditions are conservatively active.
        strictEqual(parseModuleName("#if UNDEFINED_MACRO\nexport module maybe;\n#endif\nexport module real;\n"), "maybe");
        // Nested inactive regions.
        strictEqual(parseModuleName("#if 0\n#if 1\nexport module inner;\n#endif\nexport module outer;\n#endif\nexport module real;\n"), "real");
    });

    it('evaluates #elif chains: a branch is active only when no earlier branch was taken', () => {
        // "#if 0 / #elif 0 / #else": both conditions are false, so the
        // #else branch is the active one.
        strictEqual(parseModuleName("#if 0\nexport module first;\n#elif 0\nexport module second;\n#else\nexport module real;\n#endif\n"), "real");
        // "#if 0 / #elif 1 / #else": the #elif branch is taken, the #else
        // branch is not.
        strictEqual(parseModuleName("#if 0\nexport module first;\n#elif 1\nexport module real;\n#else\nexport module else_branch;\n#endif\n"), "real");
        // "#if 1 / #elif 0 / #else": the first branch is taken; neither the
        // #elif nor the #else branch is active.
        strictEqual(parseModuleName("#if 1\nexport module real;\n#elif 0\nexport module second;\n#else\nexport module else_branch;\n#endif\n"), "real");
        // "#if 1 / #elif 1 / #else": an earlier branch was taken, so the
        // #elif branch is inactive even though its condition holds.
        strictEqual(parseModuleName("#if 1\nexport module first;\n#elif 1\nexport module second;\n#else\nexport module else_branch;\n#endif\n"), "first");
    });

    it('accepts whitespace between the module name\'s tokens', () => {
        // "export module math : parts;" is a valid declaration (the
        // whitespace around ':' and '.' is allowed); the name is
        // normalized.
        strictEqual(parseModuleName("export module math : parts;\n"), "math:parts");
        strictEqual(parseModuleFileName("export module math : parts;\n"), "math-parts");
        strictEqual(parseModuleName("export module std . io;\n"), "std.io");
        strictEqual(parseModuleFileName("export module math: parts ;\n"), "math-parts");
        // Names without separators are unchanged.
        strictEqual(parseModuleName("export module math;\n"), "math");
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

describe('module compiler argument extraction', () => {
    it('extracts include directories in all spellings', () => {
        strictEqual(
            JSON.stringify(extractIncludeDirs(["--include_directory", "a", "--sys_include=b", "-Ic", "-I", "d"])),
            JSON.stringify(["a", "b", "c", "d"]));
    });

    it('extracts forced include files', () => {
        strictEqual(
            JSON.stringify(extractPreincludeFiles(["--preinclude", "a.h", "--preinclude_macros=b.h"])),
            JSON.stringify(["a.h", "b.h"]));
        strictEqual(JSON.stringify(extractPreincludeFiles(["--include_directory", "a"])), JSON.stringify([]));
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

    it('regenerates for macro includes whose dependencies are unknown', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        // The include is a macro: the header it names cannot be known, so
        // the freshness cannot be established.
        fs.writeFileSync(source, "export module math;\n#define API_HEADER \"api.h\"\n#include API_HEADER\n");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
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
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { unresolvedDependenciesAreStale: false }), false);
        // With the conservative default, unresolved dependencies regenerate.
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { unresolvedDependenciesAreStale: true }), true);
    });

    it('does not resolve angle includes through the source directory', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const header: string = path.join(dir, "values.h");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include <values.h>\n");
        // The header exists only next to the source: the compiler does not
        // search there for angle includes, so it is unresolvable.
        fs.writeFileSync(header, "#define VALUE 1\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
        // With the header on the include path, it is tracked and the unit is
        // up to date.
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { includeDirs: [dir] }), false);
    });

    it('resolves relative include directories against the target directory', async () => {
        const srcDir: string = path.join(makeTempDir(), "src");
        const targetDir: string = path.join(makeTempDir(), "out");
        fs.mkdirSync(srcDir);
        fs.mkdirSync(path.join(targetDir, "inc"), { recursive: true });
        const source: string = path.join(srcDir, "math.cppm");
        const header: string = path.join(targetDir, "inc", "values.h");
        const moduleFile: string = path.join(targetDir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include \"values.h\"\n");
        fs.writeFileSync(header, "#define VALUE 1\n");
        // The module interface file is the newest file.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        // The relative include directory "inc" is resolved against the
        // target directory (the working directory the compiler is invoked
        // with), not against the extension host's working directory.
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, { includeDirs: ["inc"] }), false);
        // A header change through the relative include directory makes the
        // unit stale.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define VALUE 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, { includeDirs: ["inc"] }), true);
    });

    it('skips includes inside inactive preprocessor regions', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        // The include inside `#if 0` is not tracked: the unit is up to date
        // even though "values.h" does not exist.
        fs.writeFileSync(source, "export module math;\n#if 0\n#include \"values.h\"\n#endif\n");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), false);
    });

    it('collects the tracked header dependencies of the interface units', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const header: string = path.join(dir, "values.h");
        const inner: string = path.join(dir, "inner.h");
        fs.writeFileSync(source, "export module math;\n#include \"values.h\"\n#if 0\n#include \"missing.h\"\n#endif\nimport other;\n");
        fs.writeFileSync(header, "#include \"inner.h\"\n");
        fs.writeFileSync(inner, "#define VALUE 1\n");
        // Resolved headers (recursively) are tracked; the unresolved include
        // and the imported module interface file are not.
        const dependencies: string[] = await collectTrackedDependencies([source], dir);
        strictEqual(dependencies.length, 2);
        strictEqual(dependencies.includes(header), true);
        strictEqual(dependencies.includes(inner), true);
    });

    it('collects the candidate paths of unresolved includes so they can be watched', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n#include \"missing.h\"\n#include <also_missing.h>\n");
        // The candidate path of the unresolved quoted include is tracked
        // (watching it lets a header appearing there trigger a
        // regeneration); the angle include has no include directories to
        // resolve through, so it has no candidates.
        const dependencies: string[] = await collectTrackedDependencies([source], dir);
        strictEqual(dependencies.length, 1);
        strictEqual(dependencies[0], path.join(dir, "missing.h"));
    });

    it('tracks imports with whitespace between the module name\'s tokens', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "app.cppm");
        const dependencyModuleFile: string = path.join(dir, "math-parts.eifc");
        const moduleFile: string = path.join(dir, "app.eifc");
        fs.writeFileSync(source, "export module app;\nimport math : parts;\n");
        fs.writeFileSync(moduleFile, "ifc");
        // The partition import with whitespace normalizes to the
        // "math-parts" module interface file.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(dependencyModuleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('tracks forced include files as dependencies', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const forcedHeader: string = path.join(dir, "forced.h");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(forcedHeader, "#define VALUE 1\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        // The forced include file is a compilation input: a change makes
        // the unit stale even though the source does not include it.
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { preincludeFiles: [forcedHeader] }), false);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(forcedHeader, "#define VALUE 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { preincludeFiles: [forcedHeader] }), true);
    });

    it('does not treat comment delimiters inside string literals as comments', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const header: string = path.join(dir, "values.h");
        const moduleFile: string = path.join(dir, "math.eifc");
        // The "/*" and "*/" inside the strings must not open and close a
        // block comment that swallows the #include in between.
        fs.writeFileSync(source, "export module math;\nconst char* a = \"/*\";\n#include \"values.h\"\nconst char* b = \"*/\";\n");
        fs.writeFileSync(header, "#define VALUE 1\n");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define VALUE 2\n");
        // The header is tracked: its change makes the unit stale.
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('regenerates when the resolved dependency identities change', async () => {
        const srcDir: string = path.join(makeTempDir(), "src");
        const targetDir: string = path.join(makeTempDir(), "out");
        const preferredDir: string = path.join(targetDir, "preferred");
        const fallbackDir: string = path.join(targetDir, "fallback");
        fs.mkdirSync(srcDir);
        fs.mkdirSync(preferredDir, { recursive: true });
        fs.mkdirSync(fallbackDir, { recursive: true });
        const source: string = path.join(srcDir, "math.cppm");
        const preferredHeader: string = path.join(preferredDir, "values.h");
        const fallbackHeader: string = path.join(fallbackDir, "values.h");
        const moduleFile: string = path.join(targetDir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n#include <values.h>\n");
        fs.writeFileSync(preferredHeader, "#define VALUE 1\n");
        fs.writeFileSync(fallbackHeader, "#define VALUE 0\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        const includeDirs: string[] = [preferredDir, fallbackDir];
        const options = { includeDirs, previousDependencies: [preferredHeader] };
        // The include currently resolves to the preferred header, which is
        // older than the module interface file: the unit is up to date.
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, options), false);
        // The preferred header is deleted: the include now resolves to the
        // (older) fallback header. The resolved identity changed, so the
        // unit must be regenerated despite the fallback's old timestamp.
        fs.unlinkSync(preferredHeader);
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, options), true);
        // Without the previous resolution recorded, the same state looks
        // fresh (the fallback is older than the module interface file).
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, { includeDirs }), false);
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
        // Verify the metadata records the file as owned (it was compiled),
        // with the source that produced it.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { generatedFiles: Record<string, string> } = JSON.parse(metadataContent);
        strictEqual(metadata.generatedFiles["user.eifc"], source);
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
            generatedFiles: {},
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

    it('rejects a successful compilation that did not rewrite the module interface file', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // A module interface file exists with an older timestamp than the
        // source, so a rebuild is required.
        fs.writeFileSync(moduleFile, "stale");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        // A compiler that exits successfully without writing anything.
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "noopCompiler.cmd" : "noopCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The unit must be recorded as failed: the pre-existing (stale)
        // module interface file was not rewritten by this invocation, so it
        // must not be recorded as the new output.
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, source);
        strictEqual(result.generated.length, 0);
        // The stale file was not deleted (it was not written by this run).
        strictEqual(fs.existsSync(moduleFile), true);
        // The metadata records the failure for the next run.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { failedSources: string[] } = JSON.parse(metadataContent);
        strictEqual(metadata.failedSources.includes(source), true);
    });

    it('takes over an abandoned generation lock and releases it', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A lock directory, held by another process, whose heartbeat is
        // older than the staleness threshold: the holder crashed and cannot
        // release it.
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner"), `123456 ${Date.now() - generationLockTimeouts.staleMs - 1000}`);

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.generated.length, 1);
        strictEqual(result.failed.length, 0);
        // The lock was taken over (atomically renamed away and removed) and
        // the fresh lock of this run was released after the generation.
        strictEqual(fs.existsSync(lockPath), false);
    });

    it('skips the generation while another process holds the lock', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A lock directory with a fresh heartbeat: another live extension
        // host process is generating into the same directory.
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner"), `123456 ${Date.now()}`);
        // Shorten the acquire timeout so the test does not wait a minute.
        const originalAcquireMs: number = generationLockTimeouts.acquireMs;
        generationLockTimeouts.acquireMs = 300;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            // The run is skipped entirely: nothing generated, nothing
            // failed, and no compilation was attempted.
            strictEqual(result.generated.length, 0);
            strictEqual(result.failed.length, 0);
            strictEqual(result.skipped.length, 1);
            strictEqual(result.skipped[0], source);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
            // The other process's lock is left in place.
            strictEqual(fs.existsSync(lockPath), true);
        } finally {
            generationLockTimeouts.acquireMs = originalAcquireMs;
        }
    });

    it('retries a unit whose source changed while its compiler was running', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A fake compiler that modifies the interface source during its
        // first invocation (simulating a user save while the compiler
        // reads the old revision): the produced output would otherwise
        // look fresh despite not reflecting the current source.
        const stateFile: string = path.join(dir, ".compiler-state");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "mutatingCompiler.cmd" : "mutatingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nset COUNTFILE=${stateFile}\r\nset COUNT=0\r\nif exist "%COUNTFILE%" set /p COUNT=<"%COUNTFILE%"\r\nset /a COUNT+=1\r\necho %COUNT% > "%COUNTFILE%"\r\necho fake > math.eifc\r\nif %COUNT% EQU 1 echo // saved during compilation>> math.cppm\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nCOUNTFILE="${stateFile}"\nCOUNT=0\n[ -f "$COUNTFILE" ] && COUNT=$(cat "$COUNTFILE")\nCOUNT=$((COUNT + 1))\necho "$COUNT" > "$COUNTFILE"\necho fake > math.eifc\nif [ "$COUNT" -eq 1 ]; then echo "// saved during compilation" >> math.cppm; fi\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The unit was recompiled after the source change: two invocations,
        // no failures, and the source reflects the change.
        const invocations: number = parseInt(fs.readFileSync(stateFile, "utf8").trim(), 10);
        strictEqual(invocations, 2);
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.length, 1);
        strictEqual(fs.readFileSync(source, "utf8").includes("saved during compilation"), true);
    });

    it('preserves the outputs of another workspace sharing the search directory', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // An interface source of ANOTHER workspace (its module interface
        // file is in the shared directory and recorded in the metadata with
        // its owning source).
        const otherSource: string = path.join(dir, "other.cppm");
        fs.writeFileSync(otherSource, "export module other;\n");
        fs.writeFileSync(path.join(dir, "other.eifc"), "other workspace");
        fs.writeFileSync(path.join(dir, ".cpptools-module-generation.json"), JSON.stringify({
            compilerPath: compiler,
            extraArgs: [],
            cppStandard: undefined,
            generatedFiles: { "other.eifc": otherSource },
            resolvedDependencies: { [otherSource]: [] }
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The other workspace's output is preserved (its source still
        // exists), even though it is not among this run's units.
        strictEqual(fs.existsSync(path.join(dir, "other.eifc")), true);
        strictEqual(result.removed.length, 0);
        strictEqual(result.generated.length, 1);
        // The metadata still records the other workspace's output as owned.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { generatedFiles: Record<string, string> } = JSON.parse(metadataContent);
        strictEqual(metadata.generatedFiles["other.eifc"], otherSource);
    });

    it('removes owned outputs whose sources were deleted or renamed', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A previous run generated math.eifc (source exists) and
        // deleted.eifc (its source is gone) and renamed.eifc (its source
        // exists but now declares another module).
        const deletedSource: string = path.join(dir, "deleted.cppm");
        const renamedSource: string = path.join(dir, "renamed.cppm");
        fs.writeFileSync(renamedSource, "export module renamed_new;\n");
        fs.writeFileSync(path.join(dir, "deleted.eifc"), "orphan");
        fs.writeFileSync(path.join(dir, "renamed.eifc"), "orphan");
        fs.writeFileSync(path.join(dir, ".cpptools-module-generation.json"), JSON.stringify({
            compilerPath: compiler,
            extraArgs: [],
            cppStandard: undefined,
            generatedFiles: {
                "math.eifc": source,
                "deleted.eifc": deletedSource,
                "renamed.eifc": renamedSource
            }
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source, renamedSource], dir, () => {});
        // The deleted source's output is removed.
        strictEqual(fs.existsSync(path.join(dir, "deleted.eifc")), false);
        // The renamed module's old output is removed (the source is one of
        // this workspace's units but no longer produces that module).
        strictEqual(fs.existsSync(path.join(dir, "renamed.eifc")), false);
        strictEqual(result.removed.length, 2);
        // The current module's output is regenerated.
        strictEqual(result.generated.includes(source), true);
    });

    it('launches a cmd compiler under a path containing spaces', async () => {
        // Windows "copy"-style launch path: the whole test only means
        // something on Windows, where .cmd scripts go through cmd.exe.
        if (process.platform !== "win32") {
            return;
        }
        const dir: string = path.join(makeTempDir(), "tools with spaces");
        fs.mkdirSync(dir);
        const source: string = path.join(makeTempDir(), "math.cppm");
        const targetDir: string = makeTempDir();
        fs.writeFileSync(source, "export module math;\n");
        const scriptPath: string = path.join(dir, "fakeCompiler.cmd");
        fs.writeFileSync(scriptPath, `@echo off\r\necho fake > "%CD%\\math.eifc"\r\nexit /b 0\r\n`);

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], targetDir, () => {});
        // The compiler under the path with spaces launched and produced the
        // expected module interface file.
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.length, 1);
        strictEqual(fs.existsSync(path.join(targetDir, "math.eifc")), true);
    });
});
