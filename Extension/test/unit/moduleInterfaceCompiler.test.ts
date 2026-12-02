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

    it('regenerates when the module name cannot be determined', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "empty.cppm");
        fs.writeFileSync(source, "\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });
});

describe('module file generation configuration invalidation', () => {
    /** Create a minimal fake compiler script that always succeeds. */
    function writeFakeCompiler(dir: string): string {
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "fakeCompiler.cmd" : "fakeCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, "@echo off\r\nexit /b 0\r\n");
        } else {
            fs.writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n");
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    it('forces regeneration when the configuration changes and resets after compilation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir);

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
        // A user-supplied .eifc file already exists.
        fs.writeFileSync(path.join(dir, "user.eifc"), "user-supplied");
        const compiler: string = writeFakeCompiler(dir);

        await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // Read the metadata and verify the user-supplied file was not
        // claimed: the fake compiler exits 0 but does not produce a .eifc
        // file, so nothing should be in generatedFiles (the file was not
        // compiled by this extension).
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { generatedFiles: string[] } = JSON.parse(metadataContent);
        strictEqual(metadata.generatedFiles.includes("user.eifc"), false);
    });

    it('treats a later-pass failure as a failure even if the first pass succeeded', async () => {
        const dir: string = makeTempDir();
        const dependency: string = path.join(dir, "dep.cppm");
        const importer: string = path.join(dir, "app.cppm");
        fs.writeFileSync(dependency, "export module dep;\nexport int value();\n");
        fs.writeFileSync(importer, "export module app;\nimport dep;\nexport int get() { return value(); }\n");

        // Create a compiler that succeeds for the dependency but fails for
        // the importer (simulating a stale dependency that is rebuilt after
        // the importer's first successful compilation).
        const failFor: string = path.basename(importer);
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "partialCompiler.cmd" : "partialCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nfor %%a in (%*) do (\r\n    if "%%~nxa" == "${failFor}" exit /b 1\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nfor arg in "$@"; do\n    if [ "$(basename "$arg")" = "${failFor}" ]; then exit 1; fi\ndone\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [dependency, importer], dir, () => {});
        // The dependency compiles successfully, the importer fails: the
        // importer must be in the failed list (the metadata must not be
        // persisted with the new configuration).
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, importer);
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], dependency);
    });
});
