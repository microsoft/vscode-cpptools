/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import * as child_process from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import {
    collectTrackedDependencies,
    compilerInvocationTimeouts,
    externalLockFirstRetryMs,
    externalLockMaxRetryMs,
    externallyLockedOutputRetryMs,
    extractIncludeDirs,
    extractModuleDirs,
    extractPreincludeFiles,
    generateModuleFiles,
    generationLockTimeouts,
    getEdgStandardArgs,
    getCompilerByProductFiles,
    getGeneratorArtifactFiles,
    isCaseInsensitiveDirectory,
    isGeneratorArtifact,
    isModuleInterfaceFileName,
    ModuleCompilerOptions,
    moduleFileNeedsRegeneration,
    ModuleFileGenerationResult,
    parseModuleFileCandidates,
    parseModuleFileName,
    parseModuleName,
    parseProcStat,
    planDependencyWatchers,
    planOutputLockRetry,
    realPathOf,
    symbolicLinksOnPath,
    TrackedDependencies,
    waitForFilesReleased
} from '../../src/LanguageServer/moduleInterfaceCompiler';
import { ProcessRoot, TrackedProcess, WindowsProcessTree } from '../../src/LanguageServer/processTree';
import { FileStamp } from '../../src/LanguageServer/watcherExclusions';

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
            // A killed compiler descendant can briefly keep the directory
            // open (as its working directory): retry the removal.
            let lastError: unknown;
            for (let attempt: number = 0; attempt < 10; ++attempt) {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                    lastError = undefined;
                    break;
                } catch (error) {
                    lastError = error;
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
                }
            }
            if (lastError !== undefined) {
                throw lastError;
            }
        }
    }
});

describe('module interface file name detection', () => {
    it('recognizes module interface extensions', () => {
        strictEqual(isModuleInterfaceFileName("math.cppm"), true);
        strictEqual(isModuleInterfaceFileName("math.ixx"), true);
        strictEqual(isModuleInterfaceFileName("math.CPPM"), true);
        // The uppercase spellings are recognized (and discovered/watched)
        // like the lowercase ones: the "eccp" driver accepts both.
        strictEqual(isModuleInterfaceFileName("math.IXX"), true);
        // ".ccm" is not advertised: the "eccp" driver's module-suffix
        // handling accepts .ixx/.cppm and rejects other source arguments.
        strictEqual(isModuleInterfaceFileName("math.ccm"), false);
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

    it('ignores module declarations inside preprocessor directive bodies', () => {
        // An unused macro definition whose body contains a declaration must
        // not shadow the real declaration.
        strictEqual(parseModuleName("#define EXAMPLE export module decoy;\nexport module math;\n"), "math");
        // ... including continued (multi-line) macro definitions.
        strictEqual(parseModuleName("#define EXAMPLE \\\n  export module decoy;\nexport module math;\n"), "math");
        // Non-directive lines are unaffected.
        strictEqual(parseModuleName("constexpr int x = 1;\nexport module math;\n"), "math");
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
        // "#elifdef" and "#elifndef": potentially active when no earlier
        // branch was known taken, and inactive after "#if 1".
        deepStrictEqual(
            parseModuleFileCandidates("#if 0\nexport module inactive;\n#elifdef ENABLE_API\nexport module api;\n#endif\n"),
            ["api"]);
        deepStrictEqual(
            parseModuleFileCandidates("#if 0\nexport module inactive;\n#elifndef DISABLE_API\nexport module fallback_api;\n#endif\n"),
            ["fallback_api"]);
        deepStrictEqual(
            parseModuleFileCandidates("#if 1\nexport module primary;\n#elifdef ENABLE_API\nexport module ignored;\n#elifndef DISABLE_API\nexport module ignored2;\n#endif\n"),
            ["primary"]);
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

    it('accepts module names outside ASCII, and their universal-character-name spellings', () => {
        // A module identifier may hold any character the Unicode standard
        // classifies as an identifier's ("export module géométrie;"), and a
        // character may be spelled as a universal-character-name: both
        // spellings denote the same identifier, so the same module name --
        // and the same module interface file. A name the pattern does not
        // accept has no predicted output name: its unit could not be
        // staged, recorded, or resolved for an importer.
        strictEqual(parseModuleName("export module g\u00e9om\u00e9trie;\n"), "g\u00e9om\u00e9trie");
        strictEqual(parseModuleFileName("export module g\u00e9om\u00e9trie;\n"), "g\u00e9om\u00e9trie");
        strictEqual(parseModuleName("export module g\\u00e9om\\u00e9trie;\n"), "g\u00e9om\u00e9trie");
        strictEqual(parseModuleFileName("export module g\\u00e9om\\u00e9trie;\n"), "g\u00e9om\u00e9trie");
        strictEqual(parseModuleName("export module g\\U000000e9om\\u00e9trie;\n"), "g\u00e9om\u00e9trie");
        strictEqual(parseModuleFileName("export module g\u00e9om\u00e9trie : p\\u00e0rt;\n"), "g\u00e9om\u00e9trie-p\u00e0rt");
        // A backslash that begins no universal-character-name is no
        // identifier either.
        strictEqual(parseModuleName("export module g\\x00e9om\u00e9trie;\n"), undefined);
    });

    it('takes no name spelled of universal-character-names that denote no identifier characters', () => {
        // The pattern takes any universal-character-name for an identifier
        // character, and one may denote anything. "\u002e" is a period: with it,
        // the "name" spells a path out of the output directory, and a file
        // was named after it -- staged and published -- before the compiler
        // rejected the source.
        strictEqual(parseModuleName('export module \\u002e\\u002e\\u002fvictim;\n'), undefined);
        deepStrictEqual(parseModuleFileCandidates('export module \\u002e\\u002e\\u002fvictim;\n'), []);
        // One that denotes nothing at all (beyond the Unicode range) is no
        // name either, and throws nothing.
        strictEqual(parseModuleName('export module g\\U00110000;\n'), undefined);
        // Nor a character that may not begin an identifier.
        strictEqual(parseModuleName('export module \\u0031d;\n'), undefined);
        // An invalid declaration is no declaration: it does not hide a
        // valid one.
        strictEqual(parseModuleName('export module \\u002e\\u002e\\u002fvictim;\nexport module real;\n'), "real");
        deepStrictEqual(parseModuleFileCandidates('#ifdef A\nexport module \\u002e\\u002e\\u002fvictim;\n#else\nexport module real;\n#endif\n'), ["real"]);
    });

    it('accepts an attribute sequence before the semicolon of a module declaration', () => {
        // "export module math [[vendor::tag]];" is valid C++20: attributes
        // may end the declaration. Not recognized as one, the unit had no
        // output name and no ownership record: it was compiled again and
        // again, and its output could not be cleaned up.
        strictEqual(parseModuleName("export module math [[vendor::tag]];\n"), "math");
        strictEqual(parseModuleFileName("export module math [[vendor::tag]];\n"), "math");
        // Several attributes, nested brackets in their arguments, and
        // whitespace wherever it may appear.
        strictEqual(parseModuleName("export module math [[omp::sequence(clause([[x]]))]] [[using: vendor]] ;\n"), "math");
        strictEqual(parseModuleFileName("export module math : parts [[deprecated]];\n"), "math-parts");
        deepStrictEqual(parseModuleFileCandidates("#ifdef A\nexport module x [[a]];\n#else\nexport module y [[b]];\n#endif\n"), ["x", "y"]);
        // What is no attribute is no end of the declaration either.
        strictEqual(parseModuleName("export module math [[vendor::tag;\n"), undefined);
    });

    it('collects all candidates of a conditionally ambiguous module declaration', () => {
        // The scanner cannot know which branch the compiler's preprocessing
        // configuration selects, so both candidates are reported (the
        // generation resolves the actual output from what the compiler
        // produces).
        const source: string = "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n";
        const candidates: string[] = parseModuleFileCandidates(source);
        strictEqual(candidates.length, 2);
        strictEqual(candidates[0], "alternate");
        strictEqual(candidates[1], "actual");
        // A single declaration yields one candidate.
        strictEqual(parseModuleFileCandidates("export module math;\n").length, 1);
        // Candidates use the file-name spelling: partitions map to the
        // "m-p" form, like parseModuleFileName.
        strictEqual(parseModuleFileCandidates("export module math:parts;\n")[0], "math-parts");
    });
});

describe('the case sensitivity of a directory', () => {
    // The platform's default when nothing can be compared: Windows file systems and macOS's default volumes are case-insensitive, Linux file systems are case-sensitive.
    const platformDefault: boolean = process.platform === "win32" || process.platform === "darwin";

    it('is told from an entry of the directory, with the directory\'s own path left as it is', async () => {
        // The whole path used to be case-varied, which needs every ANCESTOR to resolve under the variant spelling too. An entry of the directory is compared with its case variant instead.
        const dir: string = makeTempDir();
        fs.writeFileSync(path.join(dir, "MixedCase.eifc"), "");
        strictEqual(await isCaseInsensitiveDirectory(dir), platformDefault);
        // A directory that does not exist yet lies on the volume of its nearest existing ancestor: the same answer.
        strictEqual(await isCaseInsensitiveDirectory(path.join(dir, "not", "there", "yet")), platformDefault);
    });

    it('is the platform\'s default for a directory with no entry whose name holds a letter', async () => {
        // Nothing to compare the case of.
        const dir: string = makeTempDir();
        fs.mkdirSync(path.join(dir, "empty"));
        fs.writeFileSync(path.join(dir, "123"), "");
        strictEqual(await isCaseInsensitiveDirectory(path.join(dir, "empty")), platformDefault);
    });

    // A Windows drive mounted on a case-sensitive root, as WSL mounts them: "/mnt/c" exists, "/MNT" does not. Nothing to test on without one.
    const mountedDrive: string | undefined = process.platform === "linux"
        ? ["/mnt/c", "/mnt/d"].find((candidate: string): boolean => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
        : undefined;

    (mountedDrive !== undefined ? it : it.skip)('is that of a case-insensitive volume mounted under a case-sensitive directory', async (): Promise<void> => {
        // WSL mounts Windows drives, which are case-insensitive, at
        // /mnt/c -- on a case-sensitive root, where "/MNT" does not exist.
        // The case variant of a directory's whole path resolved to nothing
        // there, and the volume was reported case-sensitive: "Math.eifc"
        // and "math.eifc" overwrote each other.
        const mount: string = mountedDrive ?? "";
        strictEqual(await isCaseInsensitiveDirectory(mount), true);
        // A directory on the volume that does not exist yet.
        strictEqual(await isCaseInsensitiveDirectory(path.join(mount, `cpptools-not-there-${process.pid}`, "sub")), true);
        // The case-sensitive root around it is still reported as such.
        strictEqual(await isCaseInsensitiveDirectory("/mnt"), false);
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

    it('is stale when a header recorded as missing exists again, and not while it is missing', async () => {
        // A header the compiler found through a path of its own, and could
        // not read at the last compilation: the unit was compiled without
        // it. Its absence alone is no change; its return may be.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const missingHeader: string = path.join(makeTempDir(), "sdk.h");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { previousMissingImplicitHeaders: [missingHeader] }), false);
        fs.writeFileSync(missingHeader, "#define SDK 1\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir, { previousMissingImplicitHeaders: [missingHeader] }), true);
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
        // Resolved headers (recursively) are tracked, as is the imported
        // module interface file (not produced by these units: it can be
        // user-supplied or another workspace's); the unresolved include is
        // not.
        const dependencies: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
        strictEqual(dependencies.length, 3);
        strictEqual(dependencies.includes(header), true);
        strictEqual(dependencies.includes(inner), true);
        strictEqual(dependencies.includes(path.join(dir, "other.eifc")), true);
    });

    it('collects the candidate paths of unresolved includes so they can be watched', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n#include \"missing.h\"\n#include <also_missing.h>\n");
        // The candidate path of the unresolved quoted include is tracked
        // (watching it lets a header appearing there trigger a
        // regeneration); the angle include has no include directories to
        // resolve through, so it has no candidates.
        const dependencies: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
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

    it('tracks imports that do not start a line', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "app.cppm");
        const dependencyModuleFile: string = path.join(dir, "b.eifc");
        const moduleFile: string = path.join(dir, "app.eifc");
        // "export module app; import dep;" and "import a; import b;" are
        // valid: imports are scanned at token boundaries, independent of
        // the line layout, and the terminating semicolon of one import
        // remains the boundary of the next.
        fs.writeFileSync(source, "export module app; import dep;\nimport a; import b;\n");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        // The SECOND import of the same line is tracked (b).
        fs.writeFileSync(dependencyModuleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
        // A string literal containing an import does not match.
        const stringSource: string = path.join(dir, "strings.cppm");
        const stringModuleFile: string = path.join(dir, "strings.eifc");
        fs.writeFileSync(stringSource, "export module strings;\nconst char* doc = \"; import phantom;\";\n");
        fs.writeFileSync(stringModuleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(stringModuleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(stringSource, dir), false);
    });

    it('masks raw string bodies so their contents cannot act as directives', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const header: string = path.join(dir, "values.h");
        fs.writeFileSync(source, "export module math;\nconst char* config = R\"cfg(\n#if 0\n#include \"phantom.h\"\n)cfg\";\n#include \"values.h\"\n");
        fs.writeFileSync(header, "#define VALUE 1\n");
        // The raw string's contents (an "#if 0" region and an "#include")
        // are masked: the real include is tracked, and the phantom is not.
        const dependencies: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
        strictEqual(dependencies.length, 1);
        strictEqual(dependencies[0], header);
        // A change to the real header makes the unit stale (the "#if 0"
        // inside the raw string would otherwise remove the dependency).
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define VALUE 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('tracks headers inside #elifdef and #elifndef branches after #if 0', async () => {
        const dir: string = makeTempDir();
        const apiHeader: string = path.join(dir, "api.h");
        const fallbackHeader: string = path.join(dir, "fallback.h");
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(apiHeader, "#define API_V 1\n");
        fs.writeFileSync(fallbackHeader, "#define FALLBACK_V 1\n");
        fs.writeFileSync(source, [
            "module;",
            "#if 0",
            "#include \"unused.h\"",
            "#elifdef ENABLE_API",
            "#include \"api.h\"",
            "#elifndef DISABLE_FALLBACK",
            "#include \"fallback.h\"",
            "#endif",
            "export module math;"
        ].join("\n") + "\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), false);
        const tracked: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
        strictEqual(tracked.includes(apiHeader), true);
        strictEqual(tracked.includes(fallbackHeader), true);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(apiHeader, "#define API_V 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('tracks imports of module interface files not produced by the given units', async () => {
        const dir: string = makeTempDir();
        const appSource: string = path.join(dir, "app.cppm");
        const depSource: string = path.join(dir, "dep.cppm");
        fs.writeFileSync(appSource, "export module app;\nimport dep;\n");
        fs.writeFileSync(depSource, "export module dep;\n");
        fs.writeFileSync(path.join(dir, "dep.eifc"), "user-supplied");
        fs.writeFileSync(path.join(dir, "foreign.eifc"), "user-supplied");
        const appOnly: string[] = (await collectTrackedDependencies([appSource], dir)).dependencies;
        // dep.eifc is not produced by the given units (no dep.cppm among
        // them): it is an input to watch (user-supplied or another
        // workspace's).
        strictEqual(appOnly.includes(path.join(dir, "dep.eifc")), true);
        // With dep.cppm among the units, dep.eifc is the generator's own
        // output: not an input to watch.
        const withDep: string[] = (await collectTrackedDependencies([appSource, depSource], dir)).dependencies;
        strictEqual(withDep.includes(path.join(dir, "dep.eifc")), false);
    });

    it('marks a dependency scan cut off by the depth limit as unresolved', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        // A chain of headers deeper than the scan depth limit: the cut-off
        // scan cannot establish freshness, so the unit is conservatively
        // stale even when everything is older than the module interface
        // file.
        fs.writeFileSync(source, "export module math;\n#include \"h00.h\"\n");
        for (let i: number = 0; i < 40; ++i) {
            fs.writeFileSync(path.join(dir, `h${String(i).padStart(2, "0")}.h`),
                i < 39 ? `#include "h${String(i + 1).padStart(2, "0")}.h"\n` : "#define VALUE 1\n");
        }
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('resolves forced include files through the include search path', async () => {
        const srcDir: string = path.join(makeTempDir(), "src");
        const targetDir: string = path.join(makeTempDir(), "out");
        const includeDir: string = path.join(targetDir, "include");
        fs.mkdirSync(srcDir);
        fs.mkdirSync(includeDir, { recursive: true });
        const source: string = path.join(srcDir, "math.cppm");
        const forcedHeader: string = path.join(includeDir, "config.h");
        const moduleFile: string = path.join(targetDir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(forcedHeader, "#define VALUE 1\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        // The forced include file is resolved through the include
        // directories (EDG searches it on the include search path), so
        // editing it makes the unit stale.
        const scanOptions: { includeDirs: string[]; preincludeFiles: string[] } = { includeDirs: ["include"], preincludeFiles: ["config.h"] };
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, scanOptions), false);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(forcedHeader, "#define VALUE 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, targetDir, scanOptions), true);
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

    it('resolves absolute include names directly', async () => {
        const dir: string = makeTempDir();
        const srcDir: string = path.join(dir, "src");
        fs.mkdirSync(srcDir);
        const header: string = path.join(dir, "absolute", "values.h");
        fs.mkdirSync(path.dirname(header), { recursive: true });
        const source: string = path.join(srcDir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        // An ABSOLUTE angle include is its own candidate (the front end
        // resolves absolute names without the include search order), even
        // with no include directories configured.
        fs.writeFileSync(source, `export module math;\n#include <${header.replace(/\\/g, "/")}>\n`);
        fs.writeFileSync(header, "#define VALUE 1\n");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        // The header is tracked: its change makes the unit stale.
        strictEqual(await moduleFileNeedsRegeneration(source, dir), false);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define VALUE 2\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('marks #include_next as an unknown dependency', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // The #include_next semantics cannot be reproduced without knowing
        // which header the directive was found in: the unit is
        // conservatively stale on the first check of every run (verified
        // directly through the staleness check below).
        fs.writeFileSync(source, "export module math;\n#include_next \"values.h\"\n");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(moduleFile, "ifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('marks the compact and macro-operand forms of #include_next as unknown dependencies too', async () => {
        // "#include_next<api.h>" (no whitespace between the directive and
        // its operand) and "#include_next API_HEADER" (a macro operand) are
        // valid: neither matches the plain include regexes, so they used to
        // pass unnoticed -- the unit's dependencies looked fully known, and
        // a change to the forwarded header could not invalidate it.
        const forms: string[] = [
            "#include_next<api.h>",
            "#include_next \"api.h\"",
            "#include_next API_HEADER",
            "#include_next\tMACRO_HEADER"
        ];
        for (const [index, form] of forms.entries()) {
            const dir: string = makeTempDir();
            const source: string = path.join(dir, "math.cppm");
            fs.writeFileSync(source, `export module math;\n${form}\n`);
            const moduleFile: string = path.join(dir, "math.eifc");
            fs.writeFileSync(moduleFile, "ifc");
            await new Promise(r => setTimeout(r, 10));
            fs.writeFileSync(moduleFile, "ifc");
            strictEqual(await moduleFileNeedsRegeneration(source, dir), true, `form ${index}: ${form}`);
            const tracked = await collectTrackedDependencies([source], dir);
            strictEqual(tracked.hasUnknownDependencies, true, `form ${index}: ${form}`);
        }
        // A line that merely contains an identifier starting with
        // "include_next" is not an #include_next directive.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "plain.cppm");
        fs.writeFileSync(source, "export module plain;\n#define include_next_value 1\nint use_include_next_value = include_next_value;\n");
        strictEqual((await collectTrackedDependencies([source], dir)).hasUnknownDependencies, false,
            "an identifier that merely starts with the directive name is not a directive");
    });

    it('applies line splicing before scanning dependencies', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "app.cppm");
        // An import and an include directive continued with a
        // backslash-newline, which the front end splices into one logical
        // line (translation phase 2) before it scans for directives; and a
        // line comment that continues onto the next line the same way, so
        // the include on that line is commented out.
        fs.writeFileSync(source, [
            "export module app;",
            "im\\",
            "port dep;",
            "#inc\\",
            "lude \"api.h\"",
            "// a comment \\",
            "#include \"phantom.h\"",
            "#include \"plain.h\""
        ].join("\n") + "\n");
        fs.writeFileSync(path.join(dir, "dep.eifc"), "dep-v1");
        fs.writeFileSync(path.join(dir, "api.h"), "#define API 1\n");
        fs.writeFileSync(path.join(dir, "phantom.h"), "#define PHANTOM 1\n");
        fs.writeFileSync(path.join(dir, "plain.h"), "#define PLAIN 1\n");
        // The declaration of a module can be spliced as well.
        strictEqual(parseModuleName("export \\\nmodule spliced;"), "spliced");
        strictEqual(parseModuleFileName("export module \\\n  spliced : parts ;"), "spliced-parts");
        const moduleFile: string = path.join(dir, "app.eifc");
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "ifc");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), false);
        const tracked: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
        strictEqual(tracked.includes(path.join(dir, "dep.eifc")), true, "the spliced import is a dependency");
        strictEqual(tracked.includes(path.join(dir, "api.h")), true, "the spliced include is a dependency");
        strictEqual(tracked.includes(path.join(dir, "plain.h")), true);
        strictEqual(tracked.includes(path.join(dir, "phantom.h")), false, "the include in the continued comment is not a dependency");
        // A change to the spliced import's module interface file makes the
        // unit stale.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(path.join(dir, "dep.eifc"), "dep-v2");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });

    it('flags unknown dependencies for the include-directory watchers', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "module;\n#define API_HEADER \"api.h\"\n#include API_HEADER\nexport module math;\n");
        const plain: string = path.join(dir, "plain.cppm");
        fs.writeFileSync(plain, "export module plain;\n");
        // A macro include makes the scan unknowable: the flag propagates so
        // callers conservatively watch the configured include directories.
        const withMacro = await collectTrackedDependencies([source], dir);
        strictEqual(withMacro.hasUnknownDependencies, true);
        const withoutMacro = await collectTrackedDependencies([plain], dir);
        strictEqual(withoutMacro.hasUnknownDependencies, false);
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

    /** Create a fake compiler that produces <unit name>.eifc for every ".cppm" source it is given, and exits 0. */
    function writePerSourceFakeCompiler(dir: string): string {
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "perSourceCompiler.cmd" : "perSourceCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    /**
     * A fake compiler that writes <module name>.eifc for the LAST module
     * declaration of the source (the active `#else` branch of a conditional
     * declaration, or the single declaration), with the source's base name
     * as the content -- so tests can tell which unit's output is on disk.
     * It exits with code 1 for the sources whose base name is in failFor
     * (after writing the output), and 0 for the others.
     */
    function writeDeclarationCompiler(dir: string, failFor: string[] = []): string {
        const scriptPath: string = path.join(dir, "declarationCompiler.js");
        fs.writeFileSync(scriptPath, [
            "const fs = require('fs');",
            "const p = require('path');",
            "const source = process.argv[process.argv.length - 1];",
            "const names = Array.from(fs.readFileSync(source, 'utf8').matchAll(/export\\s+module\\s+([^\\s;]+)\\s*;/g), m => m[1].replace(/\\u([0-9a-fA-F]{4})/g, (h, x) => String.fromCharCode(parseInt(x, 16))).replace(':', '-'));",
            "fs.writeFileSync(p.join(process.cwd(), names[names.length - 1] + '.eifc'), p.basename(source));",
            `process.exit(${JSON.stringify(failFor)}.includes(p.basename(source)) ? 1 : 0);`
        ].join("\n"));
        const wrapperPath: string = path.join(dir, process.platform === "win32" ? "declarationCompiler.cmd" : "declarationCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(wrapperPath, `@echo off\r\nnode "${scriptPath}" %*\r\n`);
        } else {
            fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec node "${scriptPath}" "$@"\n`);
            fs.chmodSync(wrapperPath, "755");
        }
        return wrapperPath;
    }

    /**
     * A fake front end that writes the module interface file where it is
     * asked to ("--create_module_interface <file>", see the staging in
     * generateModuleFiles) and answers a "--preprocess" pass with the given
     * preprocessed text, like the EDG front end does. Without the output
     * request it writes "<module>.eifc" into the working directory. The
     * module is the last "export module" declaration of the source. The
     * file's content records the module, the working directory, and whether
     * a file named relatively ("relative_probe.inc") exists in it, so tests
     * can tell that relative paths still resolve against the output
     * directory. `partialMs`: the file holds "PARTIAL" for that long before
     * the completed content is written. `fail`: exit with code 1 (leaving a
     * partial file). `logArgs`: a file the arguments of every invocation are
     * appended to. `inPlace`: ignore the output request and always write
     * into the working directory, like a wrapper that does not know it.
     * `markers`: the files a "--preprocess" pass reports reading, as the
     * line markers of a preprocessed unit ("#line 1 "<file>"", a quote or a
     * backslash of the name escaped as the front end spells it). With neither
     * `preprocess` nor `markers` the pass is not known: the unit is compiled
     * instead. `preprocessExitCode`: the pass fails with this code.
     * `requires`: files the front end must be able to read: the pass reports
     * a marker for each, and fails -- as does the compilation -- when one is
     * missing.
     * `preprocessChunks`: the pass writes these pieces in separate writes, a
     * pause between them, so that each reaches the generator as a chunk of
     * its own (a number array is written as raw bytes: a multi-byte
     * character can be cut in two; an object with `stderr` is written to
     * the standard error, like a diagnostic the front end prints).
     */
    function writeStagedCompiler(dir: string, behavior?: { partialMs?: number; fail?: boolean; preprocess?: string; logArgs?: string; inPlace?: boolean; markers?: string[]; requires?: string[]; preprocessExitCode?: number; preprocessChunks?: (string | number[] | { stderr: string })[]; headerInOutput?: string; swapHeaderOnce?: { file: string; content: string } }): string {
        const scriptPath: string = path.join(dir, "stagedCompiler.js");
        fs.writeFileSync(scriptPath, [
            "const fs = require('fs');",
            "const p = require('path');",
            "const args = process.argv.slice(2);",
            `const behavior = ${JSON.stringify(behavior ?? {})};`,
            "if (behavior.logArgs) { fs.appendFileSync(behavior.logArgs, JSON.stringify(args) + '\\n'); }",
            "if (args.includes('--preprocess') && behavior.preprocessExitCode !== undefined) { process.exit(behavior.preprocessExitCode); }",
            // Like a front end that cannot do without a file it must read:
            // without one of `requires`, the pass gives no answer and the
            // compilation fails.
            "const missingRequired = (behavior.requires ?? []).filter(file => !fs.existsSync(file));",
            "if (args.includes('--preprocess') && missingRequired.length > 0) { process.exit(1); }",
            "if (args.includes('--preprocess') && behavior.preprocessChunks !== undefined) {",
            "  (async () => {",
            "    for (const chunk of behavior.preprocessChunks) {",
            "      if (chunk && chunk.stderr !== undefined) { process.stderr.write(chunk.stderr); } else { process.stdout.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk)); }",
            "      await new Promise(resolve => setTimeout(resolve, 100));",
            "    }",
            "  })();",
            "  return;",
            "}",
            "if (args.includes('--preprocess') && (behavior.preprocess !== undefined || behavior.markers !== undefined || behavior.requires !== undefined)) {",
            // No process.exit here: on Linux a pipe write is asynchronous,
            // and exiting explicitly can cut the output short. The process
            // ends by itself once the write is through.
            "  for (const marker of [...(behavior.markers ?? []), ...(behavior.requires ?? [])]) { process.stdout.write('#line 1 \"' + marker.replace(/[\\\\\"]/g, '\\\\$&') + '\"\\n'); }",
            "  if (behavior.preprocess !== undefined) { process.stdout.write(behavior.preprocess); }",
            "  return;",
            "}",
            "const source = args[args.length - 1];",
            "const names = Array.from(fs.readFileSync(source, 'utf8').matchAll(/export\\s+module\\s+([^\\s;]+)\\s*;/g), m => m[1].replace(/\\u([0-9a-fA-F]{4})/g, (h, x) => String.fromCharCode(parseInt(x, 16))).replace(':', '-'));",
            "const outputIndex = behavior.inPlace ? -1 : args.indexOf('--create_module_interface');",
            "const output = outputIndex === -1 ? p.join(process.cwd(), names[names.length - 1] + '.eifc') : args[outputIndex + 1];",
            "const complete = behavior.headerInOutput !== undefined ? fs.readFileSync(behavior.headerInOutput, 'utf8') : names[names.length - 1] + ' built in ' + fs.realpathSync.native(process.cwd()) + ' relative:' + fs.existsSync('relative_probe.inc');",
            "fs.writeFileSync(output, behavior.partialMs ? 'PARTIAL' : complete);",
            "if (behavior.swapHeaderOnce !== undefined) {",
            // Once: the first compilation that runs replaces a header with
            // other contents of the same size, at the same modification time,
            // after this compilation read it.
            "  const marker = p.join(p.dirname(process.argv[1]), 'header-swapped');",
            "  if (!fs.existsSync(marker)) {",
            "    const file = behavior.swapHeaderOnce.file;",
            "    const before = fs.statSync(file);",
            "    fs.writeFileSync(file, behavior.swapHeaderOnce.content);",
            "    fs.utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);",
            "    fs.writeFileSync(marker, '');",
            "  }",
            "}",
            "if (behavior.partialMs) {",
            "  const end = Date.now() + behavior.partialMs;",
            "  while (Date.now() < end) {}",
            "  if (!behavior.fail) { fs.writeFileSync(output, complete); }",
            "}",
            "process.exit(behavior.fail || missingRequired.length > 0 ? 1 : 0);"
        ].join("\n"));
        const wrapperPath: string = path.join(dir, process.platform === "win32" ? "stagedCompiler.cmd" : "stagedCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
        } else {
            fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
            fs.chmodSync(wrapperPath, "755");
        }
        return wrapperPath;
    }

    /** The staging directories left in the given output directory. */
    function stagingDirectories(dir: string): string[] {
        return fs.readdirSync(dir).filter((name: string): boolean => name.startsWith(".cpptools-module-generation.staging."));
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
        const metadata: { units: Record<string, { file: string }> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[source]?.file, "user.eifc");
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

    it('does not delete a pre-existing module file when the compiler fails to run', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // A pre-existing module interface file with a FUTURE modification
        // time (e.g. from a clock-skewed filesystem): the timestamp check
        // alone would mistake it for this run's output.
        fs.writeFileSync(moduleFile, "user-supplied");
        const futureTime: Date = new Date(Date.now() + 60000);
        fs.utimesSync(moduleFile, futureTime, futureTime);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        // A compiler path that cannot be spawned at all.
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: path.join(dir, "doesNotExist.cmd"), extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The compilation failed, but the pre-existing file -- which this
        // invocation never wrote -- was not deleted.
        strictEqual(result.failed.length, 1);
        strictEqual(fs.existsSync(moduleFile), true);
        strictEqual(fs.readFileSync(moduleFile, "utf8"), "user-supplied");
    });

    it('rejects a successful wrapper when a future-mtime output is unchanged', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // A pre-existing module interface file with a FUTURE modification
        // time and a wrapper that exits 0 without writing: the success
        // check must not accept the file on the strength of its mtime
        // alone (only a file this invocation created or changed counts).
        fs.writeFileSync(moduleFile, "user-supplied");
        const futureTime: Date = new Date(Date.now() + 60000);
        fs.utimesSync(moduleFile, futureTime, futureTime);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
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
        strictEqual(result.failed.length, 1);
        strictEqual(result.generated.length, 0);
        strictEqual(fs.readFileSync(moduleFile, "utf8"), "user-supplied");
    });

    it('regenerates when the output was rewritten by a different generator', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A first generation produces the output and records its identity.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);

        // Another workspace sharing the directory regenerates the same
        // module name: the file is rewritten (a different identity) while
        // all of this unit's inputs stay unchanged.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(path.join(dir, "math.eifc"), "another workspaces module");

        // The next run detects that the output is no longer the one this
        // unit produced and regenerates it.
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 1);
        strictEqual(fs.readFileSync(path.join(dir, "math.eifc"), "utf8").includes("fake"), true);
    });

    it('reports duplicate module names as failures and generates only the first', async () => {
        const dir: string = makeTempDir();
        const first: string = path.join(dir, "first.cppm");
        const second: string = path.join(dir, "second.cppm");
        fs.writeFileSync(first, "export module dup;\n");
        fs.writeFileSync(second, "export module dup;\n");
        // The fake compiler writes "dup.eifc" regardless of which unit it
        // is invoked for.
        const compiler: string = writeFakeCompiler(dir, "dup");

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [first, second], dir, () => {});
        // Only the first declaration is generated; the duplicate is
        // reported as a failure so the user can see why an importer would
        // resolve the wrong module.
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], first);
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, second);
        ok(result.failed[0].error.includes("duplicate module interface file 'dup.eifc'"));
    });

    it('detects output collisions between case-variant module names on case-insensitive file systems', async () => {
        const dir: string = makeTempDir();
        // Two units whose declarations differ only in case: their module
        // names are distinct, but their outputs collide on a
        // case-INSENSITIVE file system ("Math.eifc" and "math.eifc" are the
        // same file there) while being distinct files on a case-sensitive
        // one. The declaration compiler writes the file named after the
        // DECLARED module (like the EDG front end does), with the source's
        // base name as content.
        const upper: string = path.join(dir, "a_upper.cppm");
        const lower: string = path.join(dir, "b_lower.cppm");
        fs.writeFileSync(upper, "export module Math;\n");
        fs.writeFileSync(lower, "export module math;\n");
        const compiler: string = writeDeclarationCompiler(dir);

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [upper, lower], dir, () => {});
        // The collision is a property of the FILE SYSTEM the target
        // directory lives on (detected the same way the generator detects
        // it), not of the platform.
        const caseInsensitive: boolean = await isCaseInsensitiveDirectory(dir);
        if (caseInsensitive) {
            // The second declaration is a duplicate of the first one's
            // output: only the first unit is generated, and the collision
            // is reported (before the fix, both units compiled and each
            // silently overwrote the other's output).
            deepStrictEqual(result.generated, [upper]);
            strictEqual(result.failed.length, 1);
            strictEqual(result.failed[0].file, lower);
            ok(result.failed[0].error.includes("duplicate module interface file"));
            // The first declaration's output is the one on disk, and only
            // it is recorded in the metadata.
            strictEqual(fs.readFileSync(path.join(dir, "Math.eifc"), "utf8"), "a_upper.cppm");
            const metadata: { units: Record<string, { file: string }> } =
                JSON.parse(fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8"));
            strictEqual(metadata.units[upper]?.file, "Math.eifc");
            strictEqual(metadata.units[lower], undefined);
            // A later run reports the same collision again -- this time
            // before anything is compiled: the first unit is up to date
            // (its output is the one on disk), and the duplicate neither
            // compiles nor overwrites it, so nothing is regenerated.
            const secondRun: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
                [upper, lower], dir, () => {});
            deepStrictEqual(secondRun.generated, []);
            deepStrictEqual(secondRun.skipped, [upper]);
            strictEqual(secondRun.failed.length, 1);
            strictEqual(secondRun.failed[0].file, lower);
            strictEqual(fs.readFileSync(path.join(dir, "Math.eifc"), "utf8"), "a_upper.cppm");
        } else {
            // Case-sensitive file system: the two names are distinct files,
            // and both units are generated.
            deepStrictEqual(result.generated, [upper, lower]);
            strictEqual(result.failed.length, 0);
            strictEqual(fs.readFileSync(path.join(dir, "Math.eifc"), "utf8"), "a_upper.cppm");
            strictEqual(fs.readFileSync(path.join(dir, "math.eifc"), "utf8"), "b_lower.cppm");
        }
    });

    it('fingerprints a path-qualified relative compiler against the target directory', async () => {
        const srcDir: string = makeTempDir();
        const targetDir: string = makeTempDir();
        const source: string = path.join(srcDir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // The compiler is invoked with the target directory as its working
        // directory: a relative, path-qualified command resolves there, not
        // against the extension host's working directory.
        const compilerPath: string = writeFakeCompiler(targetDir, "math");
        const relativeCompilerPath: string = `.${path.sep}${path.basename(compilerPath)}`;
        const options: ModuleCompilerOptions = { compilerPath: relativeCompilerPath, extraArgs: [], cppStandard: undefined };

        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(first.generated, [source]);
        // The revision fingerprint of the executable in the target directory
        // is recorded (before the fix it was undefined: the command was
        // resolved against the extension host's working directory).
        const metadata: { units: Record<string, { compilerRevision?: string }> } =
            JSON.parse(fs.readFileSync(path.join(targetDir, ".cpptools-module-generation.json"), "utf8"));
        strictEqual(typeof metadata.units[source]?.compilerRevision, "string");
        strictEqual((await generateModuleFiles(options, [source], targetDir, () => {})).skipped.length, 1);

        // Replace the compiler at that relative location (even preserving
        // its modification time): the revision changes and the cached output
        // is regenerated.
        const statBefore: fs.Stats = fs.statSync(compilerPath);
        const originalScript: string = fs.readFileSync(compilerPath, "utf8");
        fs.writeFileSync(compilerPath, `${originalScript}\n${process.platform === "win32" ? "rem upgraded" : "# upgraded"}\n`);
        if (process.platform !== "win32") {
            fs.chmodSync(compilerPath, "755");
        }
        fs.utimesSync(compilerPath, statBefore.atime, statBefore.mtime);

        const afterUpgrade: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterUpgrade.generated, [source]);
        strictEqual(afterUpgrade.failed.length, 0);
    });

    it('launches a PATH-resolved cmd wrapper given as a bare command on Windows', async () => {
        // A bare compiler command such as "eccp" can resolve to "eccp.cmd"
        // on PATH (or in the working directory). Direct spawning cannot
        // launch a batch file: the launch branch must be chosen for the
        // RESOLVED executable.
        if (process.platform !== "win32") {
            return;
        }
        const toolsDir: string = makeTempDir();
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(path.join(toolsDir, "eccp.cmd"), `@echo off\r\necho fake > "%CD%\\math.eifc"\r\nexit /b 0\r\n`);
        const originalPath: string | undefined = process.env.PATH;
        process.env.PATH = `${toolsDir};${originalPath ?? ""}`;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: "eccp", extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            strictEqual(result.failed.length, 0, `the compiler failed to launch: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
        }
    });

    it('continues the PATH search past a non-executable file of the command\'s name on Linux and macOS', async () => {
        // A regular file is not necessarily executable on Linux and macOS.
        // When an earlier directory on PATH holds a non-executable "eccp"
        // and a later one the real compiler, the command resolves to the
        // latter: the search goes on past the former, as it does when the
        // command is spawned. It used to stop at the former, and the
        // invocation failed with EACCES.
        if (process.platform === "win32") {
            return;
        }
        const earlyDir: string = makeTempDir();
        const laterDir: string = makeTempDir();
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(path.join(earlyDir, "eccp"), "#!/bin/sh\necho wrong > \"$PWD/math.eifc\"\nexit 0\n");
        fs.chmodSync(path.join(earlyDir, "eccp"), 0o644);
        fs.writeFileSync(path.join(laterDir, "eccp"), "#!/bin/sh\necho fake > \"$PWD/math.eifc\"\nexit 0\n");
        fs.chmodSync(path.join(laterDir, "eccp"), 0o755);
        const originalPath: string | undefined = process.env.PATH;
        const options: ModuleCompilerOptions = { compilerPath: "eccp", extraArgs: [], cppStandard: undefined };
        try {
            process.env.PATH = `${earlyDir}${path.delimiter}${laterDir}${path.delimiter}${originalPath ?? ""}`;
            const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            strictEqual(result.failed.length, 0, `the compiler failed to launch: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            strictEqual(fs.readFileSync(path.join(dir, "math.eifc"), "utf8").trim(), "fake", "expected the output of the executable compiler further down PATH");

            // Without an executable of that name anywhere on PATH, the
            // non-executable file is not taken for the compiler either: the
            // command is launched as configured, and fails as that does.
            const otherDir: string = makeTempDir();
            const otherSource: string = path.join(otherDir, "math.cppm");
            fs.writeFileSync(otherSource, "export module math;\n");
            process.env.PATH = `${earlyDir}${path.delimiter}${originalPath ?? ""}`;
            const failed: ModuleFileGenerationResult = await generateModuleFiles(options, [otherSource], otherDir, () => {});
            strictEqual(failed.failed.length, 1, "expected the launch of a command that is not executable anywhere to fail");
            ok(/EACCES|ENOENT/.test(failed.failed[0].error), `expected the launch to fail with EACCES or ENOENT, got: ${JSON.stringify(failed.failed[0].error)}`);
            strictEqual(fs.existsSync(path.join(otherDir, "math.eifc")), false);
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
        }
    });

    it('publishes a staged module interface file atomically, with the output directory as the working directory', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // A file only a compiler running in the output directory can see
        // through a relative path.
        fs.writeFileSync(path.join(dir, "relative_probe.inc"), "// probe\n");
        // The front end writes its output where it is asked to and takes a
        // moment to complete it.
        const compiler: string = writeStagedCompiler(dir, { partialMs: 1500 });
        // Observe the output file from the first moment it exists: it must
        // never hold the partial content in the output directory.
        let firstSeenContent: string | undefined;
        let firstSeenAfterMs: number = -1;
        const startedAt: number = Date.now();
        const observing: Promise<void> = (async (): Promise<void> => {
            while (firstSeenContent === undefined && Date.now() - startedAt < 10000) {
                if (fs.existsSync(moduleFile)) {
                    firstSeenContent = fs.readFileSync(moduleFile, "utf8");
                    firstSeenAfterMs = Date.now() - startedAt;
                    return;
                }
                await new Promise(r => setTimeout(r, 5));
            }
        })();
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        await observing;
        strictEqual(result.failed.length, 0, `the compiler failed: ${result.failed.map(failure => failure.error).join("; ")}`);
        deepStrictEqual(result.generated, [source]);
        ok(firstSeenContent !== undefined, "expected the module interface file to appear");
        ok(!firstSeenContent.startsWith("PARTIAL"), `the output directory held a partially written module interface file: ${firstSeenContent}`);
        strictEqual(firstSeenContent, fs.readFileSync(moduleFile, "utf8"));
        // The complete file, written by a compiler that ran in the output
        // directory: its relative paths still resolve there. Both sides of
        // the comparison are REAL paths: a process reports the directory it
        // runs in under the platform's own spelling -- resolved where it lies
        // behind a link (macOS: "/var" -> "/private/var"), as spelled where
        // the spelling is a short name (the Windows CI runner's temporary
        // directory is "C:\Users\RUNNER~1\..."), which resolving expands.
        strictEqual(firstSeenContent, `math built in ${realPathOf(dir)} relative:true`);
        ok(firstSeenAfterMs >= 1000, `the file was published before the compiler completed it (${firstSeenAfterMs} ms)`);
        // The run reports its own write, and leaves no staging directory.
        deepStrictEqual(result.touchedOutputs, [moduleFile]);
        deepStrictEqual(stagingDirectories(dir), []);
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);
    });

    it('keeps the previous output when a staged compilation fails', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const argsLog: string = path.join(dir, "compilerArgs.log");
        fs.writeFileSync(source, "export module math;\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { logArgs: argsLog }), extraArgs: [], cppStandard: undefined };
        deepStrictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated, [source]);
        const previousContent: string = fs.readFileSync(moduleFile, "utf8");
        strictEqual(previousContent.startsWith("math built in"), true);

        // The source changes, and the compiler now fails after writing a
        // partial file: nothing of it reaches the output directory, and the
        // previous output stays as it was.
        await new Promise(r => setTimeout(r, 20));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        const failing: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { partialMs: 100, fail: true }), extraArgs: [], cppStandard: undefined };
        const failed: ModuleFileGenerationResult = await generateModuleFiles(failing, [source], dir, () => {});
        strictEqual(failed.failed.length, 1);
        strictEqual(fs.readFileSync(moduleFile, "utf8"), previousContent);
        deepStrictEqual(failed.touchedOutputs, []);
        deepStrictEqual(stagingDirectories(dir), []);
    });

    it('resolves a conditionally ambiguous declaration through the preprocess-only pass', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "cond.cppm");
        // Which module the compiler builds depends on its preprocessing.
        fs.writeFileSync(source, "#ifdef USE_FIRST\nexport module first;\n#else\nexport module second;\n#endif\n");
        const argsLog: string = path.join(dir, "compilerArgs.log");
        // The front end's preprocess-only pass names the module its
        // preprocessing selects: the second candidate, not the first.
        const compiler: string = writeStagedCompiler(dir, { preprocess: "# 1 \"cond.cppm\"\nexport module second ;\n", logArgs: argsLog });
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        deepStrictEqual(result.generated, [source]);
        // Published under the name of the module actually built.
        strictEqual(fs.existsSync(path.join(dir, "second.eifc")), true);
        strictEqual(fs.existsSync(path.join(dir, "first.eifc")), false);
        deepStrictEqual(result.touchedOutputs, [path.join(dir, "second.eifc")]);
        const metadata: { units: Record<string, { file: string }> } =
            JSON.parse(fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8"));
        strictEqual(metadata.units[source]?.file, "second.eifc");
        // Two invocations: the preprocess-only pass, then the compilation
        // asked to write into the staging directory under that name.
        const invocations: string[][] = fs.readFileSync(argsLog, "utf8").split(/\r?\n/).filter((line: string): boolean => line !== "")
            .map((line: string): string[] => JSON.parse(line) as string[]);
        strictEqual(invocations.length, 2);
        ok(invocations[0].includes("--preprocess"), "expected the preprocess-only pass first");
        strictEqual(invocations[0][invocations[0].length - 1], source);
        strictEqual(invocations[1].includes("--preprocess"), false);
        const outputIndex: number = invocations[1].indexOf("--create_module_interface");
        ok(outputIndex > 0, "expected the compilation to be asked for a staged output");
        strictEqual(path.basename(invocations[1][outputIndex + 1]), "second.eifc");
        strictEqual(invocations[1][invocations[1].length - 1], source);
        deepStrictEqual(stagingDirectories(dir), []);
    });

    it('finds a module declaration at the beginning of a large chunk of preprocessed output', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "cond.cppm");
        fs.writeFileSync(source, "#ifdef USE_FIRST\nexport module first;\n#else\nexport module second;\n#endif\n");
        // The preprocessed output begins with a line of exactly 64 KiB, so
        // the declaration starts at a chunk boundary whatever the pipe's
        // buffer size is, and it is followed by a lot more output: it lies
        // near the beginning of a large chunk. Truncating the chunk before
        // searching would lose it.
        const preprocess: string = `//${"x".repeat(65536 - 3)}\nexport module second ;\n${"// filler line\n".repeat(10000)}`;
        const compiler: string = writeStagedCompiler(dir, { preprocess });
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        deepStrictEqual(result.generated, [source]);
        // Resolved through the pass and published under that name.
        strictEqual(fs.existsSync(path.join(dir, "second.eifc")), true);
        strictEqual(fs.existsSync(path.join(dir, "first.eifc")), false);
    });

    it('compiles in place when the preprocessed output declares more than one module', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "cond.cppm");
        fs.writeFileSync(source, "#ifdef USE_FIRST\nexport module first;\n#else\nexport module second;\n#endif\n");
        const argsLog: string = path.join(dir, "compilerArgs.log");
        // Two declarations, in chunks far apart.
        const preprocess: string = `export module second ;\n${"// filler line\n".repeat(10000)}export module first ;\n`;
        const compiler: string = writeStagedCompiler(dir, { preprocess, logArgs: argsLog });
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        deepStrictEqual(result.generated, [source]);
        // Nothing was extracted from an ambiguous output: the compilation
        // was in place, where the compiler names its output itself.
        const invocations: string[][] = fs.readFileSync(argsLog, "utf8").split(/\r?\n/).filter((line: string): boolean => line !== "")
            .map((line: string): string[] => JSON.parse(line) as string[]);
        strictEqual(invocations.length, 2);
        ok(invocations[1].includes("--module_interface"), "expected an in-place compilation");
        strictEqual(invocations[1].includes("--create_module_interface"), false);
    });

    it('falls back to the output directory when the compiler ignores the staged output request', async () => {
        const dir: string = makeTempDir();
        const first: string = path.join(dir, "first.cppm");
        const second: string = path.join(dir, "second.cppm");
        fs.writeFileSync(first, "export module first;\n");
        fs.writeFileSync(second, "export module second;\n");
        // This compiler always writes into its working directory, whatever
        // it is asked for.
        const argsLog: string = path.join(dir, "compilerArgs.log");
        const compiler: string = writeStagedCompiler(dir, { logArgs: argsLog, inPlace: true });
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [first, second], dir, () => {});
        deepStrictEqual(result.failed.length, 0);
        deepStrictEqual(result.generated.length, 2);
        strictEqual(fs.existsSync(path.join(dir, "first.eifc")), true);
        strictEqual(fs.existsSync(path.join(dir, "second.eifc")), true);
        // The in-place writes are reported as touched, like published ones.
        deepStrictEqual(result.touchedOutputs?.length, 2);
        deepStrictEqual(stagingDirectories(dir), []);
        // After the first compilation revealed that the compiler ignores the
        // request, the remaining units are compiled in place: the front end
        // names its output itself again.
        const invocations: string[][] = fs.readFileSync(argsLog, "utf8").split(/\r?\n/).filter((line: string): boolean => line !== "")
            .map((line: string): string[] => JSON.parse(line) as string[]);
        strictEqual(invocations.length, 2);
        ok(invocations[0].includes("--create_module_interface"), "the first compilation asks for a staged output");
        strictEqual(invocations[1].includes("--create_module_interface"), false);
        ok(invocations[1].includes("--module_interface"), "the second compilation is in place");
    });

    it('skips a unit with a stable set of unresolved includes on later runs', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // A system header include that cannot be resolved through the
        // source directory or any configured include directory: the unit
        // records the unresolved set, and a STABLE set does not make it
        // stale on every later run.
        fs.writeFileSync(source, "module;\n#include <vector>\nexport module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");

        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);

        // Nothing changed: the second run skips the unit (the unresolved
        // set is the same as at the last successful compilation).
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.generated.length, 0);
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.skipped.includes(source), true);
    });

    /** What the metadata records for a unit: its implicit headers and the rest of its record. */
    function recordedUnit(dir: string, source: string): { file?: string; implicitHeaders?: string[] | null; missingImplicitHeaders?: string[]; unresolvedIncludes?: string[]; fingerprint?: string } {
        const metadata: { units: Record<string, { file?: string; implicitHeaders?: string[] | null; missingImplicitHeaders?: string[]; unresolvedIncludes?: string[]; fingerprint?: string }> } =
            JSON.parse(fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8"));
        return metadata.units[source];
    }

    /** A line marker as the front end writes it: a quote or a backslash of the file name escaped with a backslash. */
    function lineMarker(file: string): string {
        return `#line 1 "${file.replace(/[\\"]/g, "\\$&")}"\n`;
    }

    it('tracks the headers the compiler finds through paths of its own', async () => {
        // The unit includes a header that neither its directory nor a
        // configured include directory holds: the compiler finds it through
        // a path of its own (a built-in include directory, an SDK's). Asked
        // for the preprocessed unit, it names the files it reads in its
        // line markers; those the scan did not resolve are the unit's
        // implicit headers: fingerprinted and watched like resolved
        // dependencies. (Nothing recorded them before: an edit to such a
        // header left the output stale on every later generation.)
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }), extraArgs: [], cppStandard: undefined };
        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(first.failed, []);
        deepStrictEqual(first.generated, [source]);
        // Recorded, and tracked for watching like a resolved dependency.
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        const tracked: TrackedDependencies = await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] });
        ok(tracked.dependencies.includes(sdkHeader), `the header the compiler found should be tracked for watching: ${JSON.stringify(tracked.dependencies)}`);
        // The header changes: the unit is regenerated, although nothing the
        // scan resolves changed.
        await new Promise(r => setTimeout(r, 15));
        fs.writeFileSync(sdkHeader, "#define SDK 2\n");
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(second.failed, []);
        deepStrictEqual(second.generated, [source], "the unit was not regenerated after a header the compiler found through a path of its own changed");
        // Nothing changed: skipped.
        const third: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(third.generated, []);
        ok(third.skipped.includes(source));
        // The header is gone: regenerated again (whatever the compiler makes
        // of that now).
        fs.rmSync(sdkHeader);
        const fourth: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(fourth.generated, [source], "the unit was not regenerated after a header the compiler found disappeared");
    });

    it('asks the compiler for the preprocessed unit of a conditionally ambiguous declaration once, also when its includes resolve through nothing', async () => {
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "amb.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        const logFile: string = path.join(dir, "invocations.log");
        fs.writeFileSync(source, '#ifdef USE_ALT\nexport module alt;\n#else\nexport module real;\n#endif\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        // The pass names the files it read, and declares the module.
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source], preprocess: "export module real;\n", logArgs: logFile }), extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(result.generated, [source]);
        const preprocessPasses: number = fs.readFileSync(logFile, "utf8").split(/\r?\n/)
            .filter((line: string): boolean => line.includes("--preprocess")).length;
        strictEqual(preprocessPasses, 1, "the compiler should be asked for the preprocessed unit once");
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
    });

    it('records when the compiler cannot say which files it read, and does not rebuild the unit for that on every run', async () => {
        // A compiler without a preprocess-only pass, or one whose pass
        // fails: nothing can be recorded about the headers it found through
        // paths of its own. That is recorded too (null), so the unit is not
        // asked again on every generation -- only when it is compiled again.
        for (const behavior of [{ preprocessExitCode: 2 }, {}]) {
            // A fresh output directory per compiler.
            const dir: string = makeTempDir();
            const source: string = path.join(dir, "math.cppm");
            fs.writeFileSync(source, 'export module math;\n#include <vector>\n');
            const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, behavior), extraArgs: [], cppStandard: undefined };
            const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            deepStrictEqual(first.failed, [], JSON.stringify(behavior));
            deepStrictEqual(first.generated, [source]);
            strictEqual(recordedUnit(dir, source).implicitHeaders, null, JSON.stringify(behavior));
            const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            deepStrictEqual(second.generated, [], `regenerated for its unresolved includes although the compiler gave no answer: ${JSON.stringify(behavior)}`);
            ok(second.skipped.includes(source));
        }
    });

    it('regenerates once a unit whose unresolved includes were never put to the compiler', async () => {
        // A record from before the headers were tracked (nothing recorded
        // about them): the unit is regenerated once, for the answer, and not
        // again.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }), extraArgs: [], cppStandard: undefined };
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        const metadata = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
        delete metadata.units[source].implicitHeaders;
        fs.writeFileSync(metadataFile, JSON.stringify(metadata, null, 2));
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(second.generated, [source], "the unit should be regenerated once for the headers the compiler finds through paths of its own");
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        const third: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(third.generated, []);
        ok(third.skipped.includes(source));
    });

    it('collects a line marker that a chunk boundary cut in two', async () => {
        // The compiler's output reaches the generator in chunks whose
        // boundaries fall where they may -- one can end inside a line
        // marker. Its beginning must be kept for the chunk that completes
        // it, or the header it names is recorded by nothing: neither
        // fingerprinted nor watched.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "api.h");
        fs.writeFileSync(source, 'export module math;\n#include "api.h"\n');
        fs.writeFileSync(sdkHeader, "#define API 1\n");
        // The marker of the header, cut inside its file name.
        const marker: string = lineMarker(sdkHeader);
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { preprocessChunks: [
                lineMarker(source), marker.substring(0, marker.length - 4), marker.substring(marker.length - 4)] }),
            extraArgs: [], cppStandard: undefined
        };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader], "the header of a line marker cut by a chunk boundary should be recorded");
    });

    it('collects a line marker whose path holds a character that a chunk boundary cut in two', async () => {
        // A character outside ASCII takes several bytes in UTF-8, and a
        // chunk can end between them: decoding each chunk on its own turns
        // the halves into replacement characters, and the path names no
        // file.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "api-\u00e9.h");
        fs.writeFileSync(source, 'export module math;\n#include "api-\u00e9.h"\n');
        fs.writeFileSync(sdkHeader, "#define API 1\n");
        // The marker in the bytes the compiler writes, cut between the two
        // bytes of the "\u00e9".
        const bytes: number[] = Array.from(Buffer.from(lineMarker(sdkHeader), "utf8"));
        const firstByte: number = bytes.indexOf(0xc3);
        ok(firstByte > 0, "the marker should hold the two-byte character");
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { preprocessChunks: [
                Array.from(Buffer.from(lineMarker(source), "utf8")), bytes.slice(0, firstByte + 1), bytes.slice(firstByte + 1)] }),
            extraArgs: [], cppStandard: undefined
        };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader], "the header of a line marker whose character a chunk boundary cut in two should be recorded");
    });

    it('does not take the rest of a line too long for a line marker for a line of its own', async () => {
        // A partial line longer than any line marker is not waited for. The
        // rest of that line must not pass for a line of its own in the next
        // chunk -- wherever the boundary fell.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        const decoy: string = path.join(sdkDir, "decoy.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n#include "decoy.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        fs.writeFileSync(decoy, "#define DECOY 1\n");
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { preprocessChunks: [
                // A line too long for a marker, not ended in its chunk...
                `#line 1 "${"a".repeat(70000)}`,
                // ...whose rest happens to start like a marker.
                ` # 12 "${decoy}"\n`,
                `#line 1 "${sdkHeader}"\n`
            ] }),
            extraArgs: [], cppStandard: undefined
        };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
    });

    it('keeps a header the compiler found through a path of its own tracked while it is missing, and regenerates the unit when it returns', async () => {
        // Such a header is outside the workspace and every configured
        // include directory: only the generator's record makes anything
        // watch its path. Deleted, it must not drop out of the record on
        // the generation the deletion triggers -- nothing would report its
        // return, and the module would stay as it was compiled without it.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }), extraArgs: [], cppStandard: undefined };
        const generate = async (): Promise<ModuleFileGenerationResult> => generateModuleFiles(options, [source], dir, () => {});
        const tracked = async (): Promise<string[]> => (await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] })).dependencies;
        deepStrictEqual((await generate()).generated, [source]);
        ok((await tracked()).includes(sdkHeader));
        // Deleted. The generation this triggers compiles the unit without
        // the header (this front end does not check includes)...
        fs.rmSync(sdkHeader);
        const withoutHeader: ModuleFileGenerationResult = await generate();
        deepStrictEqual(withoutHeader.failed, []);
        deepStrictEqual(withoutHeader.generated, [source]);
        // ...and keeps it in the record, as missing: still tracked.
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, []);
        deepStrictEqual(recordedUnit(dir, source).missingImplicitHeaders, [sdkHeader]);
        ok((await tracked()).includes(sdkHeader), "a missing header should stay tracked, so that its return is noticed");
        // Its absence alone does not make the unit stale on every run.
        const whileMissing: ModuleFileGenerationResult = await generate();
        deepStrictEqual(whileMissing.generated, []);
        ok(whileMissing.skipped.includes(source));
        // Back, with the very contents it had: the compiler may read it
        // again, so the unit is regenerated...
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const restored: ModuleFileGenerationResult = await generate();
        deepStrictEqual(restored.generated, [source], "the unit should be regenerated when a header recorded as missing returns");
        // ...and the header is an input again, none being recorded as missing.
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        strictEqual(recordedUnit(dir, source).missingImplicitHeaders, undefined);
        deepStrictEqual((await generate()).generated, []);
    });

    it('keeps a header the compiler found through a path of its own tracked while its unit fails without it', async () => {
        // A front end that cannot do without the header. The compilation
        // that fails keeps the record of the last successful one -- the
        // header in it --, whose path stays tracked; restored, the failed
        // unit is compiled again.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { requires: [sdkHeader] }), extraArgs: [], cppStandard: undefined };
        const generate = async (): Promise<ModuleFileGenerationResult> => generateModuleFiles(options, [source], dir, () => {});
        const tracked = async (): Promise<string[]> => (await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] })).dependencies;
        deepStrictEqual((await generate()).generated, [source]);
        fs.rmSync(sdkHeader);
        const failing: ModuleFileGenerationResult = await generate();
        deepStrictEqual(failing.failed.map((failure: { file: string; error: string }): string => failure.file), [source]);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        ok((await tracked()).includes(sdkHeader), "the header a failed unit needs should stay tracked while it is missing");
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const restored: ModuleFileGenerationResult = await generate();
        deepStrictEqual(restored.failed, []);
        deepStrictEqual(restored.generated, [source], "the failed unit should be compiled again once the header it needs is back");
    });

    it('keeps the headers recorded so far when the compiler no longer says which files it read', async () => {
        // A pass that gives no answer says nothing about the headers
        // recorded earlier: they were inputs when the compiler could last
        // say, and stay fingerprinted and watched.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const compiler: string = writeStagedCompiler(dir, { markers: [sdkHeader, source] });
        strictEqual((await generateModuleFiles({ compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {})).generated.length, 1);
        // The front end, rewritten in place, no longer answers the pass;
        // a source change has the unit compiled again.
        strictEqual(writeStagedCompiler(dir, {}), compiler);
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\nexport int version();\n');
        const result: ModuleFileGenerationResult = await generateModuleFiles({ compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(result.generated, [source]);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        ok((await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] })).dependencies.includes(sdkHeader));
    });

    it('asks about the headers the compiler reads for dependencies the scan cannot establish', async () => {
        // A macro include ("#include API_HEADER"), an #include_next: the
        // scan cannot see what the compiler reads. The preprocessed unit
        // names the files all the same, so those the compiler reads through
        // paths of its own are fingerprinted and watched like the ones a
        // resolved include leads to -- a unit with ONLY such includes used
        // to have none of that: its headers were invisible.
        for (const sourceText of [
            'module;\n#define SDK_HEADER "sdk.h"\n#include SDK_HEADER\nexport module math;\n',
            'export module math;\n#include_next <sdk.h>\n'
        ]) {
            const context: string = JSON.stringify(sourceText);
            const dir: string = makeTempDir();
            const sdkDir: string = makeTempDir();
            const source: string = path.join(dir, "math.cppm");
            const sdkHeader: string = path.join(sdkDir, "sdk.h");
            fs.writeFileSync(source, sourceText);
            fs.writeFileSync(sdkHeader, "#define SDK 1\n");
            const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }), extraArgs: [], cppStandard: undefined };
            const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            deepStrictEqual(result.failed, [], context);
            deepStrictEqual(result.generated, [source], context);
            deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader], context);
            ok((await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] })).dependencies.includes(sdkHeader),
                `the header the compiler found should be tracked: ${context}`);
        }
    });

    it('asks about the headers the compiler finds for an unresolved forced include', async () => {
        // A forced include that resolves through no configured path: the
        // compiler may still find it through a path of its own (a built-in
        // include directory, an SDK's). The preprocessed unit is asked
        // about it, and the file it reads is fingerprinted and watched.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }),
            extraArgs: ["--preinclude", "sdk.h"],
            cppStandard: undefined
        };
        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(first.failed, []);
        deepStrictEqual(first.generated, [source]);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
        ok((await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: ["sdk.h"], moduleDirs: [] })).dependencies.includes(sdkHeader),
            "the header the compiler found for the forced include should be tracked");
        // Its content is an input like any other: an edit regenerates the unit.
        await new Promise(r => setTimeout(r, 15));
        fs.writeFileSync(sdkHeader, "#define SDK 2\n");
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(second.failed, []);
        deepStrictEqual(second.generated, [source], "the unit should be regenerated after the header its forced include found changed");
    });

    it('generates the module interface file of a unit whose module name is outside ASCII', async () => {
        // The predicted output name decides where the unit is staged, what
        // the record names, and where an importer looks the module up. A
        // name the scanner rejects would leave the unit without any of
        // that.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "g\u00e9om\u00e9trie.cppm");
        fs.writeFileSync(source, "export module g\u00e9om\u00e9trie;\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, {}), extraArgs: [], cppStandard: undefined };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(result.generated, [source]);
        strictEqual(recordedUnit(dir, source).file, "g\u00e9om\u00e9trie.eifc");
        ok(fs.existsSync(path.join(dir, "g\u00e9om\u00e9trie.eifc")), "the module interface file should be named after the module");
        // The universal-character-name spelling of the same name denotes
        // the same module, and the same output file.
        const spelled: string = path.join(dir, "geom.cppm");
        fs.writeFileSync(spelled, "export module g\\u00e9om\\u00e9trie;\n");
        const spelledResult: ModuleFileGenerationResult = await generateModuleFiles(options, [spelled], dir, () => {});
        deepStrictEqual(spelledResult.failed, []);
        deepStrictEqual(spelledResult.generated, [spelled]);
        strictEqual(recordedUnit(dir, spelled).file, "g\u00e9om\u00e9trie.eifc");
    });

    it('resolves an import of a module whose name is outside ASCII or spelled with universal-character-names', async () => {
        // Both spellings of one identifier are one module name: the
        // importer's dependency is the exporter's module interface file.
        const dir: string = makeTempDir();
        const moduleFile: string = path.join(dir, "g\u00e9om\u00e9trie.eifc");
        fs.writeFileSync(moduleFile, "");
        for (const importText of ['import g\u00e9om\u00e9trie;\n', 'import g\\u00e9om\\u00e9trie;\n']) {
            const importer: string = path.join(dir, `importer-${importText.includes("\\") ? "ucn" : "literal"}.cppm`);
            fs.writeFileSync(importer, `${importText}export module importer;\n`);
            const tracked: TrackedDependencies = await collectTrackedDependencies([importer], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] });
            ok(tracked.dependencies.includes(moduleFile), `the import should resolve to the module interface file: ${JSON.stringify(tracked.dependencies)}`);
        }
    });

    (process.platform === "win32" ? it.skip : it)('collects a line marker of a header whose name holds a quote and a backslash', async () => {
        // On Linux a file name may hold both. The front end escapes them in
        // a line marker ("we\"ird\\.h"); the pattern must accept the escapes,
        // and the name must be decoded from them -- or the header is recorded
        // by nothing, and neither fingerprinted nor watched.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, 'we"ird\\.h');
        fs.writeFileSync(source, 'export module math;\n#include "we\\"ird\\\\.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source] }), extraArgs: [], cppStandard: undefined };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader]);
    });

    it('resolves an import through the EDG_MODULES_PATH the compiler inherits', async () => {
        // The compiler inherits the extension host's environment. When that
        // names a module directory, the front end looks imports up there
        // too -- after the configured module directories (see
        // init_module_search_path in its host_envir.c) --, and the file it
        // finds is an input like any other: resolved, fingerprinted, watched.
        const dir: string = makeTempDir();
        const inheritedDir: string = path.join(dir, "inherited");
        const configuredDir: string = path.join(dir, "configured");
        fs.mkdirSync(inheritedDir);
        fs.mkdirSync(configuredDir);
        const source: string = path.join(dir, "importer.cppm");
        fs.writeFileSync(source, "export module importer;\nimport other;\n");
        const inheritedFile: string = path.join(inheritedDir, "other.eifc");
        fs.writeFileSync(inheritedFile, "");
        const scan = async (moduleDirs: string[]): Promise<string[]> => (await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs })).dependencies;
        const previous: string | undefined = process.env.EDG_MODULES_PATH;
        try {
            for (const spelling of [inheritedDir, "inherited"]) {
                // An absolute directory, and a relative one, which resolves
                // against the compiler's working directory.
                process.env.EDG_MODULES_PATH = spelling;
                ok((await scan([])).includes(inheritedFile), `the import should resolve through EDG_MODULES_PATH=${spelling}: ${JSON.stringify(await scan([]))}`);
            }
            // After the configured directories: a copy there shadows it.
            const configuredFile: string = path.join(configuredDir, "other.eifc");
            fs.writeFileSync(configuredFile, "");
            const shadowing: string[] = await scan([configuredDir]);
            ok(shadowing.includes(configuredFile), JSON.stringify(shadowing));
            ok(!shadowing.includes(inheritedFile), `the inherited directory was searched before the configured one: ${JSON.stringify(shadowing)}`);
        } finally {
            if (previous === undefined) {
                delete process.env.EDG_MODULES_PATH;
            } else {
                process.env.EDG_MODULES_PATH = previous;
            }
        }
    });

    it('replaces the generation metadata as a whole', async () => {
        // Another window reads the metadata before it takes the generation
        // lock (for the implicit headers to watch). While a plain write is in
        // progress it would find the file truncated or half written, take it
        // for no metadata, and drop the watchers -- and a generation that then
        // skips every unit writes nothing back to restore them. The metadata is
        // therefore written to a temporary file and renamed over the old one:
        // a reader sees the previous or the new content, complete.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        fs.writeFileSync(source, "export module math;\n");
        const options: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined };
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);
        const firstContent: string = fs.readFileSync(metadataFile, "utf8");
        await new Promise(r => setTimeout(r, 15));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        // What a reader finds while the metadata is being written, and where
        // it is written to.
        const seenWhileWriting: (string | undefined)[] = [];
        const writtenTo: string[] = [];
        const originalWriteFile: typeof fs.promises.writeFile = fs.promises.writeFile;
        fs.promises.writeFile = async (file, data, encoding): Promise<void> => {
            const target: string = String(file);
            if (path.basename(target).startsWith(".cpptools-module-generation.json")) {
                writtenTo.push(target);
                const content: string = String(data);
                await originalWriteFile(file, content.substring(0, Math.floor(content.length / 2)), encoding);
                let seen: string | undefined;
                try {
                    seen = fs.readFileSync(metadataFile, "utf8");
                } catch {
                    seen = undefined;
                }
                seenWhileWriting.push(seen);
                await originalWriteFile(file, data, encoding);
                return;
            }
            await originalWriteFile(file, data, encoding);
        };
        try {
            const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            deepStrictEqual(second.failed, []);
            deepStrictEqual(second.generated, [source]);
        } finally {
            fs.promises.writeFile = originalWriteFile;
        }
        strictEqual(writtenTo.length, 1, `the metadata should be written once: ${JSON.stringify(writtenTo)}`);
        ok(path.basename(path.dirname(writtenTo[0])).startsWith(".cpptools-module-generation.lock"), `the metadata should be written to a temporary file in the lock directory: ${writtenTo[0]}`);
        deepStrictEqual(seenWhileWriting, [firstContent], "a reader during the write should see the previous metadata, complete");
        const finalContent: string = fs.readFileSync(metadataFile, "utf8");
        strictEqual(finalContent === firstContent, false, "the source changed: the record should");
        ok(JSON.parse(finalContent).units[source] !== undefined, "the metadata should be complete JSON");
        deepStrictEqual(fs.readdirSync(dir).filter((name: string): boolean => name.startsWith(".cpptools-module")), [".cpptools-module-generation.json"], "no temporary file should be left behind");
    });

    it('names no file after a module declaration spelled with universal-character-names that denote no identifier characters', async () => {
        // "\u002e" is a period: the declaration spells "../victim". The
        // compiler rejects the source -- but a file was named after it
        // before that: staged as "victim.eifc" and published to the output
        // directory's parent. An invalid name is no module declaration as
        // far as the generator is concerned.
        const outer: string = makeTempDir();
        const dir: string = path.join(outer, "out");
        fs.mkdirSync(dir);
        const source: string = path.join(dir, "victim.cppm");
        const good: string = path.join(dir, "good.cppm");
        const fileOutside: string = path.join(outer, "victim.eifc");
        fs.writeFileSync(source, 'export module \\u002e\\u002e\\u002fvictim;\n');
        fs.writeFileSync(good, "export module good;\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, {}), extraArgs: [], cppStandard: undefined };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source, good], dir, () => {});
        strictEqual(fs.existsSync(fileOutside), false, "a file was named after an invalid module name, outside the output directory");
        // The other unit is generated all the same: an invalid declaration
        // does not stop the generation.
        ok(result.generated.includes(good), JSON.stringify(result));
    });

    it('resolves no import spelled with universal-character-names that denote no identifier characters', async () => {
        const outer: string = makeTempDir();
        const dir: string = path.join(outer, "out");
        fs.mkdirSync(dir);
        const source: string = path.join(dir, "importer.cppm");
        const fileOutside: string = path.join(outer, "victim.eifc");
        fs.writeFileSync(source, 'export module importer;\nimport \\u002e\\u002e\\u002fvictim;\n');
        fs.writeFileSync(fileOutside, "");
        const tracked: TrackedDependencies = await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] });
        ok(!tracked.dependencies.includes(fileOutside), `an invalid import named a file outside the searched directories: ${JSON.stringify(tracked.dependencies)}`);
    });

    it('keeps a line marker whole across a diagnostic the compiler prints between its halves', async () => {
        // The standard error carries the diagnostics, the standard output
        // the preprocessed unit with its line markers. Fed to the same
        // search, a warning on the error stream between two halves of a
        // marker on the output stream got between them -- and the marker,
        // with the header it names, was lost.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "api.h");
        fs.writeFileSync(source, 'export module math;\n#include "api.h"\n');
        fs.writeFileSync(sdkHeader, "#define API 1\n");
        const marker: string = lineMarker(sdkHeader);
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { preprocessChunks: [
                lineMarker(source), marker.substring(0, marker.length - 4), { stderr: "warning: something\n" }, marker.substring(marker.length - 4)] }),
            extraArgs: [], cppStandard: undefined
        };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(recordedUnit(dir, source).implicitHeaders, [sdkHeader], "the header of a line marker with a diagnostic between its halves should be recorded");
    });

    it('finds a module declaration after a line longer than any declaration in the preprocessed output', async () => {
        // The tail the extraction keeps for the next chunk is bounded: a
        // partial line too long for a declaration is dropped, and what
        // follows on a line of its own is found all the same.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "amb.cppm");
        fs.writeFileSync(source, '#ifdef USE_ALT\nexport module alt;\n#else\nexport module real;\n#endif\n');
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { preprocessChunks: ["x".repeat(70000), "\nexport module real;\n"] }),
            extraArgs: [], cppStandard: undefined
        };
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(result.generated, [source]);
        strictEqual(recordedUnit(dir, source).file, "real.eifc");
    });

    it('does not defer an existing output for a staged rebuild identical to it when deferExistingOutputs is set', async () => {
        // A unit stale on the first check of every run (unknowable
        // dependencies) was deferred before anything was compiled whenever
        // its output existed -- on Linux and macOS, where an existing output
        // may be mapped by the running language server. Every header edit of
        // the workspace then restarted the language server, for a rebuild
        // that changed nothing. A compiler known to write where it is asked
        // to has its staged rebuild compared with the existing file first:
        // an identical one leaves the file, and nothing is deferred.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeStagedCompiler(dir, {});
        // The first generation proves the compiler honors the output request.
        strictEqual((await generateModuleFiles({ compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {})).generated.length, 1);
        const contentBefore: string = fs.readFileSync(moduleFile, "utf8");
        const mtimeBefore: number = fs.statSync(moduleFile).mtimeMs;
        // The configuration changes, the output does not depend on it: the
        // rebuild is identical to the existing file.
        const rebuiltIdentically: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: ["-DNOTED=1"], cppStandard: undefined, deferExistingOutputs: true };
        const same: ModuleFileGenerationResult = await generateModuleFiles(rebuiltIdentically, [source], dir, () => {});
        deepStrictEqual(same.failed, []);
        deepStrictEqual(same.outputsInUse, [], "an identical rebuild should not defer the output");
        deepStrictEqual(same.generated, [], "an identical rebuild changes nothing");
        ok(same.skipped.includes(source));
        strictEqual(fs.readFileSync(moduleFile, "utf8"), contentBefore, "the existing file should stay as it is");
        strictEqual(fs.statSync(moduleFile).mtimeMs, mtimeBefore, "the existing file should stay as it is");
        // The record is current for the new configuration: nothing is rebuilt again.
        const current: ModuleFileGenerationResult = await generateModuleFiles(rebuiltIdentically, [source], dir, () => {});
        deepStrictEqual(current.generated, []);
        deepStrictEqual(current.outputsInUse, []);
        // A rebuild that DIFFERS (the output records whether a file named
        // relatively exists in the working directory) defers the unit like
        // an output in use: the existing file is not touched.
        await new Promise(r => setTimeout(r, 15));
        fs.writeFileSync(path.join(dir, "relative_probe.inc"), "// probe\n");
        const rebuiltDifferently: ModuleCompilerOptions = { ...rebuiltIdentically, extraArgs: ["-DNOTED=2"] };
        const deferred: ModuleFileGenerationResult = await generateModuleFiles(rebuiltDifferently, [source], dir, () => {});
        deepStrictEqual(deferred.failed, []);
        deepStrictEqual(deferred.outputsInUse, [moduleFile], "a rebuild that differs from the existing file should defer its replacement");
        ok(deferred.deferredUnits?.includes(source));
        strictEqual(fs.readFileSync(moduleFile, "utf8"), contentBefore, "the deferred output must not be modified");
        strictEqual(fs.statSync(moduleFile).mtimeMs, mtimeBefore, "the deferred output must not be modified");
        // With the language server stopped, the differing rebuild is published.
        const published: ModuleFileGenerationResult = await generateModuleFiles({ ...rebuiltDifferently, deferExistingOutputs: false }, [source], dir, () => {});
        deepStrictEqual(published.generated, [source]);
        ok(fs.readFileSync(moduleFile, "utf8").endsWith("relative:true"), fs.readFileSync(moduleFile, "utf8"));
    });

    it('keeps the implicit headers of a failed compilation attempt tracked, and retries the unit once one changed', async () => {
        // The preprocess-only pass found the SDK header; the compilation
        // that followed failed -- the error may be in that very header,
        // outside the workspace and every configured include directory. The
        // failed attempt is the only record that knows the header (the
        // unit keeps the record of its last successful generation): its
        // path must be watched, or fixing the header never triggers the
        // regeneration.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source], fail: true }), extraArgs: [], cppStandard: undefined };
        const failed: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        strictEqual(failed.failed.length, 1);
        ok((await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] })).dependencies.includes(sdkHeader),
            "the header a failed attempt found should be tracked");
        const metadata: { failedUnitRecords: Record<string, { implicitHeaders?: string[] | null }> } = JSON.parse(fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8"));
        deepStrictEqual(metadata.failedUnitRecords[source]?.implicitHeaders, [sdkHeader]);
        // A post-stop startup run takes the failed attempt for unchanged while nothing changed...
        const postStop: ModuleCompilerOptions = { ...options, assumeUnknownDependenciesUnchanged: true };
        const unchanged: ModuleFileGenerationResult = await generateModuleFiles(postStop, [source], dir, () => {});
        deepStrictEqual(unchanged.failed, []);
        ok(unchanged.skipped.includes(source));
        // ...but not once that header was edited: the unit is compiled again.
        await new Promise(r => setTimeout(r, 15));
        fs.writeFileSync(sdkHeader, "#define SDK 2\n");
        const retried: ModuleFileGenerationResult = await generateModuleFiles(postStop, [source], dir, () => {});
        strictEqual(retried.failed.length, 1, "the failed unit should be compiled again after a header of its attempt changed");
    });

    it('tracks an import that ends with an attribute sequence', async () => {
        // "export import math [[vendor::tag]];" is valid C++20. Left out of
        // the dependency scan, rebuilding math.eifc invalidated neither the
        // importing unit's dependency list nor its fingerprint: its
        // interface could stay stale.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "importer.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, 'export module importer;\nexport import math [[vendor::tag]];\nimport geometry [[omp::sequence(clause([[x]]))]];\n');
        fs.writeFileSync(moduleFile, "");
        fs.writeFileSync(path.join(dir, "geometry.eifc"), "");
        const tracked: TrackedDependencies = await collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] });
        ok(tracked.dependencies.includes(moduleFile), `the attributed import should resolve to the module interface file: ${JSON.stringify(tracked.dependencies)}`);
        ok(tracked.dependencies.includes(path.join(dir, "geometry.eifc")), JSON.stringify(tracked.dependencies));
    });

    it('resolves a conditionally ambiguous declaration whose branches end with attribute sequences through the preprocess-only pass', async () => {
        // The front end's answer names the module; attributes in the
        // declaration's branches are no obstacle, in the sources or in the
        // preprocessed unit.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "amb.cppm");
        fs.writeFileSync(source, '#ifdef USE_ALT\nexport module alt [[vendor::alt]];\n#else\nexport module real [[vendor::real]];\n#endif\n');
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: writeStagedCompiler(dir, { preprocess: "export module real [[vendor::real]];\n" }), extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        deepStrictEqual(result.failed, []);
        deepStrictEqual(result.generated, [source]);
        strictEqual(recordedUnit(dir, source).file, "real.eifc");
    });

    it('reports a lock-contended run as having touched nothing', async () => {
        // The caller takes the outputs of a run as its own according to
        // what the run says it touched; a run that could not even acquire
        // the lock says so explicitly, so that what another process wrote
        // meanwhile is not absorbed into the caller's state as this run's.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner"), `${process.pid} ${Date.now()}`);
        const originalAcquireMs: number = generationLockTimeouts.acquireMs;
        generationLockTimeouts.acquireMs = 300;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            strictEqual(result.lockContended, true);
            deepStrictEqual(result.touchedOutputs, []);
        } finally {
            generationLockTimeouts.acquireMs = originalAcquireMs;
        }
    });

    it('defers removing an orphaned module interface file while existing outputs are deferred, and removes it with the server stopped', async () => {
        // On Linux and macOS, unlinking an orphaned output succeeds even
        // while the IntelliSense engine retains its mapping: the engine
        // would keep serving the old exports for the rest of its life. With
        // the language server running, the removal is deferred like the
        // replacement of an output in use -- the file is reported, and its
        // record kept --, and the generation with the server stopped
        // removes it.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        fs.writeFileSync(source, "export module math;\n");
        const options: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined };
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);
        fs.unlinkSync(source);
        const deferred: ModuleFileGenerationResult = await generateModuleFiles({ ...options, deferExistingOutputs: true }, [], dir, () => {});
        deepStrictEqual(deferred.removed, []);
        deepStrictEqual(deferred.outputsInUse, [moduleFile], "the orphaned output should be reported as in use while existing outputs are deferred");
        strictEqual(fs.existsSync(moduleFile), true, "the orphaned output should stay until the language server is stopped");
        strictEqual(JSON.parse(fs.readFileSync(metadataFile, "utf8")).units[source]?.file, "math.eifc", "the record of the deferred orphan should be kept");
        // The generation with the language server stopped removes it.
        const stopped: ModuleFileGenerationResult = await generateModuleFiles({ ...options, deferExistingOutputs: false }, [], dir, () => {});
        deepStrictEqual(stopped.removed, [moduleFile]);
        strictEqual(fs.existsSync(moduleFile), false);
        deepStrictEqual(stopped.outputsInUse, []);
    });

    it('recompiles a unit whose implicit header was replaced during its compilation at a preserved size and modification time, and records what it consumed', async () => {
        // An SDK header the compiler read, replaced after that with other
        // contents of the same size at the same modification time: the
        // revision check, which compares modification times, saw nothing.
        // The fingerprint was then hashed from the REPLACEMENT, and the old
        // output -- built from the replaced contents -- appeared current on
        // every later run. The contents are read before the compiler runs
        // now, compared after it, and the retry records what it consumed.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = {
            compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source], headerInOutput: sdkHeader, swapHeaderOnce: { file: sdkHeader, content: "#define SDK 2\n" } }),
            extraArgs: [], cppStandard: undefined
        };
        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(first.failed, []);
        strictEqual(fs.readFileSync(moduleFile, "utf8"), "#define SDK 2\n", "the unit should be recompiled from the replacement its first compilation could not have consumed");
        // The record is current for what is on disk: nothing is rebuilt again.
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(second.generated, []);
        deepStrictEqual(second.failed, []);
    });

    it('reports the implicit headers of a failed compilation for watching, with their state before it', async () => {
        // A failed first compilation discovers SDK headers outside every
        // watched directory too: the client must learn of them, or fixing
        // one of them never triggers the retry.
        const dir: string = makeTempDir();
        const sdkDir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const sdkHeader: string = path.join(sdkDir, "sdk.h");
        fs.writeFileSync(source, 'export module math;\n#include "sdk.h"\n');
        fs.writeFileSync(sdkHeader, "#define SDK 1\n");
        const options: ModuleCompilerOptions = { compilerPath: writeStagedCompiler(dir, { markers: [sdkHeader, source], fail: true }), extraArgs: [], cppStandard: undefined };
        const failed: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        strictEqual(failed.failed.length, 1);
        const stamps: Map<string, FileStamp | undefined> | undefined = failed.recordedImplicitHeaderStamps;
        ok(stamps !== undefined && stamps.has(sdkHeader), "the header a failed attempt found should be reported for watching");
        ok(stamps?.get(sdkHeader) !== undefined, "with its state as it was before the compilation");
    });

    (process.platform === "win32" ? it.skip : it)('resolves a bare command through an empty PATH component to the compiler in the working directory', async () => {
        // On POSIX an empty PATH component ("::" inside PATH, or a trailing
        // ":") is the working directory. Dropped, a bare command selected a
        // later compiler on PATH -- and the resolved absolute path is what
        // gets launched and fingerprinted: the wrong front end ran.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const laterDir: string = makeTempDir();
        const here: string = path.join(dir, "eccp");
        const later: string = path.join(laterDir, "eccp");
        fs.writeFileSync(here, "#!/bin/sh\necho working directory compiler > \"$PWD/math.eifc\"\n");
        fs.writeFileSync(later, "#!/bin/sh\necho later on PATH > \"$PWD/math.eifc\"\n");
        fs.chmodSync(here, "755");
        fs.chmodSync(later, "755");
        const originalPath: string | undefined = process.env.PATH;
        process.env.PATH = [path.join(dir, "not-there"), "", laterDir].join(path.delimiter) + path.delimiter;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: "eccp", extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            deepStrictEqual(result.failed, []);
            strictEqual(fs.readFileSync(path.join(dir, "math.eifc"), "utf8"), "working directory compiler\n");
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
        }
    });

    it('recompiles a unit with a macro include on every run', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // A macro include: the actual dependency ("api.h") is invisible to
        // the scanner, so the unit is conservatively stale on the first
        // check of EVERY run (a stable recorded set must not hide edits to
        // the macro's header).
        fs.writeFileSync(source, "module;\n#define API_HEADER \"api.h\"\n#include API_HEADER\nexport module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");

        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);

        // Nothing changed, but the macro include's dependency is unknown:
        // the unit is regenerated on the next run too.
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.generated.length, 1);
        strictEqual(result2.failed.length, 0);
    });

    it('adopts the compiler-chosen output of a conditionally ambiguous declaration', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // A conditional module declaration: with USE_ALTERNATE undefined,
        // the compiler produces "actual.eifc" while the first candidate is
        // "alternate". The generation must adopt the compiler's choice
        // instead of reporting the successful compilation as failed.
        fs.writeFileSync(source, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        // The fake compiler produces only "actual.eifc".
        const compiler: string = writeFakeCompiler(dir, "actual");

        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.failed.length, 0);
        strictEqual(result1.generated.length, 1);
        strictEqual(fs.existsSync(path.join(dir, "actual.eifc")), true);
        // The record uses the adopted name, so the next run is up to date
        // (no churn).
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 0);
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { units: Record<string, { file: string }> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[source]?.file, "actual.eifc");
    });

    it('never adopts a non-candidate file, even with a future timestamp', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        // An unrelated, user-supplied module interface file with a FUTURE
        // mtime, and a compiler that exits successfully without writing
        // anything: the file is not one of the source's candidates and was
        // not changed by the invocation, so it must not be adopted (and its
        // ownership must not be recorded).
        const foreignFile: string = path.join(dir, "foreign.eifc");
        fs.writeFileSync(foreignFile, "user-supplied");
        const futureTime: Date = new Date(Date.now() + 60000);
        fs.utimesSync(foreignFile, futureTime, futureTime);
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
        strictEqual(result.generated.length, 0);
        strictEqual(result.failed.length, 1);
        strictEqual(fs.existsSync(foreignFile), true);
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        strictEqual(metadataContent.includes("foreign.eifc"), false);
    });

    it('removes the superseded output when a conditional declaration switches branches', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        // First configuration: the compiler selects "actual".
        const actualCompiler: string = writeFakeCompiler(dir, "actual");
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: actualCompiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        strictEqual(fs.existsSync(path.join(dir, "actual.eifc")), true);
        // Compiler arguments change so the other branch is selected: the
        // previously owned output ("actual.eifc") is removed after the new
        // output ("alternate.eifc") is verified -- it would otherwise stay
        // importable and untrackable (the adoption replaces its record).
        const alternateCompiler: string = writeFakeCompiler(dir, "alternate");
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: alternateCompiler, extraArgs: ["--define_macro", "USE_ALTERNATE"], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 1);
        strictEqual(fs.existsSync(path.join(dir, "alternate.eifc")), true);
        strictEqual(fs.existsSync(path.join(dir, "actual.eifc")), false);
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { units: Record<string, { file: string }> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[source]?.file, "alternate.eifc");
    });

    it('keeps a superseded output that was replaced by the user', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        const actualCompiler: string = writeFakeCompiler(dir, "actual");
        await generateModuleFiles(
            { compilerPath: actualCompiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The previously owned output is replaced by the user (a different
        // identity) before the branch switch: the superseded output is NOT
        // removed -- only a file still matching its recorded identity is.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(path.join(dir, "actual.eifc"), "replaced by the user");
        const alternateCompiler: string = writeFakeCompiler(dir, "alternate");
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: alternateCompiler, extraArgs: ["--define_macro", "USE_ALTERNATE"], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.failed.length, 0);
        strictEqual(fs.readFileSync(path.join(dir, "actual.eifc"), "utf8"), "replaced by the user");
    });

    it('removes a changed non-predicted candidate after a failed compilation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // Predicting "alternate" (the first candidate) while the compiler
        // writes a partial "actual.eifc" and exits nonzero: the partial
        // file must be removed by the failure cleanup.
        fs.writeFileSync(source, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "partialActualCompiler.cmd" : "partialActualCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\necho partial > actual.eifc\r\nexit /b 1\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\necho partial > actual.eifc\nexit 1\n`);
            fs.chmodSync(scriptPath, "755");
        }
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.failed.length, 1);
        strictEqual(fs.existsSync(path.join(dir, "actual.eifc")), false);
    });

    it('excludes only the confirmed outputs from the dependency watches', async () => {
        const dir: string = makeTempDir();
        const producer: string = path.join(dir, "producer.cppm");
        const importer: string = path.join(dir, "importer.cppm");
        const unusedImporter: string = path.join(dir, "unused_importer.cppm");
        // The producer's declaration is conditionally ambiguous and its
        // adopted output is "actual.eifc" (not the first candidate): an
        // importer of "actual" must not watch the generator's own output.
        fs.writeFileSync(producer, "#ifdef USE_ALTERNATE\nexport module alternate;\n#else\nexport module actual;\n#endif\n");
        fs.writeFileSync(importer, "export module importer;\nimport actual;\n");
        // The compiler emits only "actual.eifc". A file named after the
        // OTHER candidate is not its output: when it exists in the output
        // directory, it is a user-supplied module interface file, and a
        // unit importing it must watch it.
        fs.writeFileSync(path.join(dir, "alternate.eifc"), "user-supplied");
        fs.writeFileSync(unusedImporter, "export module unused_importer;\nimport alternate;\n");
        // The declaration compiler writes the file of each unit's declared
        // module: "actual.eifc" for the producer (its last declaration).
        const compiler: string = writeDeclarationCompiler(dir);
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [producer, importer, unusedImporter], dir, () => {});
        deepStrictEqual(result.generated.length, 3, "expected every unit to be generated");
        const tracked: string[] = (await collectTrackedDependencies([producer, importer, unusedImporter], dir)).dependencies;
        strictEqual(tracked.includes(path.join(dir, "actual.eifc")), false, "the recorded output is the generator's own");
        strictEqual(tracked.includes(path.join(dir, "alternate.eifc")), true, "an unused candidate's file is user-supplied: watched");
        // The same distinction in the artifact set that filters the
        // generator's own events.
        const artifactFiles: Set<string> = await getGeneratorArtifactFiles([producer, importer, unusedImporter], dir);
        strictEqual(isGeneratorArtifact(path.join(dir, "actual.eifc"), dir, artifactFiles), true);
        strictEqual(isGeneratorArtifact(path.join(dir, "alternate.eifc"), dir, artifactFiles), false);
    });

    it('excludes own outputs when the search path ends with a separator', async () => {
        const dir: string = makeTempDir();
        const producer: string = path.join(dir, "math.cppm");
        const importer: string = path.join(dir, "app.cppm");
        fs.writeFileSync(producer, "export module math;\n");
        fs.writeFileSync(importer, "export module app;\nimport math;\n");
        // An absolute search path ending in a separator (preserved by the
        // search-path resolution): the own-output comparison must still
        // recognize the generator's output, or it becomes a watched
        // dependency that schedules a run after every regeneration.
        const targetDirWithSeparator: string = dir + path.sep;
        const tracked = await collectTrackedDependencies([producer, importer], targetDirWithSeparator);
        strictEqual(tracked.dependencies.includes(path.join(dir, "math.eifc")), false);
    });

    it('recognizes only the generator\'s own artifacts', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const artifactFiles: Set<string> = await getGeneratorArtifactFiles([source], dir);
        // The generator's own output and its compiler by-products, the
        // metadata, and the lock directories (including the renamed
        // takeover/release variants).
        strictEqual(isGeneratorArtifact(path.join(dir, "math.eifc"), dir, artifactFiles), true);
        for (const byProduct of ["math.int.c", "math.ti", "math.o", "math.obj"]) {
            strictEqual(isGeneratorArtifact(path.join(dir, byProduct), dir, artifactFiles), true, byProduct);
        }
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-generation.json"), dir, artifactFiles), true);
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-generation.lock"), dir, artifactFiles), true);
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-generation.lock", "owner"), dir, artifactFiles), true);
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-generation.lock.stale.1.2"), dir, artifactFiles), true);
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-backup.1.2.1.math.eifc"), dir, artifactFiles), true);
        // Anything inside a run's staging directory.
        strictEqual(isGeneratorArtifact(path.join(dir, ".cpptools-module-generation.staging.1.2", "math.eifc"), dir, artifactFiles), true);
        // Any other file under the output directory is a compilation
        // input (e.g. a macro-included header living there), and anything
        // outside the directory is unrelated: neither is an artifact.
        strictEqual(isGeneratorArtifact(path.join(dir, "api.inc"), dir, artifactFiles), false);
        strictEqual(isGeneratorArtifact(path.join(dir, "sub", "values.h"), dir, artifactFiles), false);
        strictEqual(isGeneratorArtifact(path.join(dir, "..", "elsewhere.h"), dir, artifactFiles), false);
        // A user-supplied module interface file the generator does not
        // produce is NOT an artifact (its replacement must schedule a run)
        // -- and neither is a by-product named after a source that is not
        // one of the generator's units.
        strictEqual(isGeneratorArtifact(path.join(dir, "foreign.eifc"), dir, artifactFiles), false);
        strictEqual(isGeneratorArtifact(path.join(dir, "foreign.o"), dir, artifactFiles), false);
    });

    it('recognizes the generator\'s own artifacts whatever the casing of the reported path on Windows', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const artifactFiles: Set<string> = await getGeneratorArtifactFiles([source], dir);
        // VS Code reports paths with a lower-case drive letter on Windows
        // (Uri.fsPath), while the configured paths keep the setting's
        // spelling: an exact string comparison would not recognize the
        // generator's own outputs there. The same path in another casing is
        // the same file only on Windows.
        const differentlyCased: string = path.join(dir, "math.eifc").toUpperCase();
        strictEqual(isGeneratorArtifact(differentlyCased, dir, artifactFiles), process.platform === "win32");
        strictEqual(isGeneratorArtifact(path.join(dir, "MATH.O"), dir, artifactFiles), process.platform === "win32");
    });

    it('recognizes the generator\'s own artifacts through a symbolic link to the workspace', async () => {
        // The workspace is opened through a symbolic link: the output
        // directory keeps the link's spelling (that of the workspace folder
        // and of the search path setting), while the units are discovered --
        // and their directories watched -- through the real path. In the
        // spelling of one, the other's artifacts are not recognized, and
        // every generated file would schedule another generation.
        const root: string = makeTempDir();
        const real: string = path.join(root, "real");
        const link: string = path.join(root, "link");
        fs.mkdirSync(path.join(real, "generatedModules"), { recursive: true });
        fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
        const source: string = path.join(real, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const targetDirThroughTheLink: string = path.join(link, "generatedModules");
        const realTargetDir: string = realPathOf(targetDirThroughTheLink);
        const artifactFiles: Set<string> = await getGeneratorArtifactFiles([source], realTargetDir);
        const isArtifact: (filePath: string) => boolean = (filePath: string): boolean =>
            isGeneratorArtifact(realPathOf(filePath), realTargetDir, artifactFiles);
        // An event of a directory watcher rooted at the real path...
        fs.writeFileSync(path.join(real, "generatedModules", "math.eifc"), "module interface file");
        strictEqual(isArtifact(path.join(real, "generatedModules", "math.eifc")), true);
        // ...and events about deleted files, reported through the link.
        strictEqual(isArtifact(path.join(link, "generatedModules", "math.o")), true);
        strictEqual(isArtifact(path.join(link, "generatedModules", ".cpptools-module-generation.lock", "owner")), true);
        // The user's files under the output directory are not artifacts,
        // whatever spelling they are reported in.
        strictEqual(isArtifact(path.join(link, "generatedModules", "api.inc")), false);
        strictEqual(isArtifact(path.join(real, "generatedModules", "api.inc")), false);
    });

    it('resolves the real path of a deleted file through its nearest existing directory', () => {
        // A file that does not exist any more (the subject of a deletion
        // event) has no real path of its own; the nearest directory of its
        // path that still exists has.
        const root: string = path.parse(process.cwd()).root;
        const throughTheLink: string = path.join(root, "link", "generatedModules");
        const real: string = path.join(root, "real", "generatedModules");
        const realPaths: Record<string, string> = { [throughTheLink]: real };
        const realpathSync: (resolvedPath: string) => string = (resolvedPath: string): string => {
            const resolved: string | undefined = realPaths[resolvedPath];
            if (resolved === undefined) {
                throw new Error("ENOENT");
            }
            return resolved;
        };
        strictEqual(realPathOf(throughTheLink, realpathSync), real);
        strictEqual(realPathOf(path.join(throughTheLink, "math.eifc"), realpathSync), path.join(real, "math.eifc"));
        // The file's DIRECTORY is gone too (a generation lock that was
        // already removed when the event about its file arrives): the
        // nearest existing directory above it decides.
        strictEqual(realPathOf(path.join(throughTheLink, ".cpptools-module-generation.lock", "owner"), realpathSync),
            path.join(real, ".cpptools-module-generation.lock", "owner"));
        // No directory of the path exists: the path as resolved, which
        // cannot be an artifact of another directory.
        const gone: string = path.join(root, "gone", "generatedModules", "math.eifc");
        strictEqual(realPathOf(gone, realpathSync), path.resolve(gone));
    });

    it('names the compiler by-products after the source file', () => {
        const dir: string = makeTempDir();
        // The module interface file is named after the MODULE, the
        // compiler's by-products after the SOURCE file (only the last
        // extension is dropped).
        const byProducts: string[] = getCompilerByProductFiles(path.join(dir, "alpha.part.cppm"), dir);
        strictEqual(byProducts.map((byProduct: string): string => path.basename(byProduct)).join("|"), "alpha.part.int.c|alpha.part.ti|alpha.part.o|alpha.part.obj");
    });

    /**
     * A fake compiler that produces math.eifc and leaves the by-products a
     * module interface compilation leaves (named after the source file) in
     * its working directory.
     */
    function writeByProductCompiler(dir: string, exitCode: number): string {
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "byProductCompiler.cmd" : "byProductCompiler.sh");
        const files: [string, string][] = [["math.eifc", "fake"], ["math.o", "object"], ["math.ti", "instantiations"], ["math.int.c", "intermediate"]];
        const lines: string[] = files.map(([name, content]: [string, string]): string => `echo ${content} > ${name}`);
        lines.push(`exit ${exitCode}`);
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\n${lines.join("\r\n")}\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\n${lines.join("\n")}\n`);
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    it('removes the compiler by-products its invocations write, and leaves the ones it does not', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A by-product-looking file the invocation does not write (e.g. a
        // real build's object file in a shared directory) must survive.
        fs.writeFileSync(path.join(dir, "math.obj"), "the user's object file");
        const compiler: string = writeByProductCompiler(dir, 0);
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        strictEqual(result.generated.length, 1);
        // The module interface file is kept; the by-products the invocation
        // wrote are removed, so the output directory holds nothing the
        // IntelliSense cannot use -- and no file is left whose rewrite
        // would schedule another generation.
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);
        for (const byProduct of ["math.o", "math.ti", "math.int.c"]) {
            strictEqual(fs.existsSync(path.join(dir, byProduct)), false, byProduct);
        }
        strictEqual(fs.readFileSync(path.join(dir, "math.obj"), "utf8"), "the user's object file");
    });

    it('removes the compiler by-products of a failed compilation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: writeByProductCompiler(dir, 1), extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        strictEqual(result.failed.length, 1);
        for (const file of ["math.eifc", "math.o", "math.ti", "math.int.c"]) {
            strictEqual(fs.existsSync(path.join(dir, file)), false, file);
        }
    });

    it('requests a front-end-only compilation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A fake compiler that records its arguments instead of compiling.
        const argsLog: string = path.join(dir, "compilerArgs.txt");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "argRecorder.cmd" : "argRecorder.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\n:next\r\nif "%~1"=="" exit /b 0\r\necho %~1 >> "${argsLog}"\r\nshift\r\ngoto next\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nfor arg in "$@"; do echo "$arg" >> "${argsLog}"; done\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: ["--define_macro", "REBUILD"], cppStandard: "c++23" }, [source], dir, () => {});
        strictEqual(fs.existsSync(argsLog), true, "expected the compiler to be invoked");
        const args: string[] = fs.readFileSync(argsLog, "utf8").split(/\r?\n/).map((arg: string): string => arg.trim()).filter((arg: string): boolean => arg !== "");
        // The front-end-only request travels with the module options, ahead
        // of the configured arguments; the staged output is requested after
        // them (so that it prevails over an output option of theirs), and
        // the source comes last.
        const expectedPrefix: string[] = ["--c++23", "--modules", "--cpfe_only", "--define_macro", "REBUILD"];
        strictEqual(args.slice(0, expectedPrefix.length).join(" "), expectedPrefix.join(" "));
        strictEqual(args.length, expectedPrefix.length + 3);
        strictEqual(args[args.length - 3], "--create_module_interface");
        ok(args[args.length - 2].startsWith(path.join(dir, ".cpptools-module-generation.staging.")), `expected a staged output, got: ${args[args.length - 2]}`);
        strictEqual(path.basename(args[args.length - 2]), "math.eifc");
        strictEqual(args[args.length - 1], source);
        // Not the front-end option that also skips the lowering: it changes
        // the written module interface file.
        strictEqual(args.includes("--no_code_gen"), false);
    });

    // The IntelliSense engine keeps a module interface file it has read
    // mapped for the lifetime of its process, permitting other readers only:
    // on Windows such a file can be neither overwritten nor removed while
    // the language server runs.
    const windowsOnlyIt: Mocha.TestFunction | Mocha.PendingTestFunction = process.platform === "win32" ? it : it.skip;

    windowsOnlyIt('reports module interface files that another process keeps from being replaced, instead of compiling or removing them', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        const options: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined };
        fs.writeFileSync(source, "export module math;\n");
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);

        // A child process holds the module interface file the way the engine
        // does: open for reading, permitting other readers only -- until the
        // test writes the release file.
        const releaseFile: string = path.join(dir, "release");
        const holder: child_process.ChildProcess = child_process.spawn("powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command",
                `$f = [System.IO.File]::Open('${moduleFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
                `while (-not (Test-Path -LiteralPath '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
            { stdio: ["ignore", "pipe", "inherit"] });
        const holderExited: Promise<void> = new Promise<void>((resolve: () => void) => holder.on("exit", () => resolve()));
        try {
            await new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
                let announced: boolean = false;
                holder.stdout?.setEncoding("utf8");
                holder.stdout?.on("data", (data: string) => {
                    if (!announced && data.includes("held")) {
                        announced = true;
                        resolve();
                    }
                });
                holder.on("error", reject);
                // Only a holder that ends BEFORE it announced itself is a failure: one that ends afterwards
                // (the test's release) must not reject a promise that was settled already.
                holder.on("exit", (code: number | null) => { if (!announced) { reject(new Error(`the holder exited before it held the file (${code})`)); } });
            });

            // The unit changes: its module interface file must be
            // regenerated, but cannot be replaced while it is held.
            await new Promise(r => setTimeout(r, 10));
            fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
            const contentBefore: string = fs.readFileSync(moduleFile, "utf8");
            const blocked: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            deepStrictEqual(blocked.outputsInUse, [moduleFile]);
            strictEqual(blocked.generated.length + blocked.failed.length, 0, "the compilation must not be attempted");
            strictEqual(fs.readFileSync(moduleFile, "utf8"), contentBefore, "the held file is left alone");

            // The module's source is removed: its file is an orphan now, but
            // cannot be removed while it is held. The ownership record is
            // kept, so that a later generation removes the file.
            fs.unlinkSync(source);
            const blockedOrphan: ModuleFileGenerationResult = await generateModuleFiles(options, [], dir, () => {});
            deepStrictEqual(blockedOrphan.outputsInUse, [moduleFile]);
            strictEqual(blockedOrphan.removed.length, 0);
            strictEqual(fs.existsSync(moduleFile), true, "the held orphan is left alone");
            const metadata: { units: Record<string, { file: string }> } = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
            strictEqual(metadata.units[source]?.file, "math.eifc", "the record of the held orphan is kept");
            // Waiting for a release gives up while the holder has the file.
            strictEqual(await waitForFilesReleased([moduleFile], 300), false, "the held file is not released while the holder has it");
        } finally {
            fs.writeFileSync(releaseFile, "");
            await holderExited;
        }

        // Released: waiting for it returns at once.
        strictEqual(await waitForFilesReleased([moduleFile], 300), true);
        strictEqual(await waitForFilesReleased([], 300), true);

        // Released: the orphan is removed.
        const released: ModuleFileGenerationResult = await generateModuleFiles(options, [], dir, () => {});
        deepStrictEqual(released.removed, [moduleFile]);
        // A run that ran to completion examined the outputs: none in use.
        deepStrictEqual(released.outputsInUse, []);
        strictEqual(fs.existsSync(moduleFile), false);
    });

    windowsOnlyIt('keeps the record of the last successful generation for a unit whose compilation is deferred because its output is in use', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        const builtWith: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: ["-DBUILT_WITH=1"], cppStandard: "c++20" };
        // Only the configuration changes (the compiler arguments and the
        // C++ standard): the source stays as it is.
        const changedTo: ModuleCompilerOptions = { ...builtWith, extraArgs: ["-DBUILT_WITH=2"], cppStandard: "c++23" };
        fs.writeFileSync(source, "export module math;\n");
        strictEqual((await generateModuleFiles(builtWith, [source], dir, () => {})).generated.length, 1);

        const releaseFile: string = path.join(dir, "release");
        const holder: child_process.ChildProcess = child_process.spawn("powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command",
                `$f = [System.IO.File]::Open('${moduleFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
                `while (-not (Test-Path -LiteralPath '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
            { stdio: ["ignore", "pipe", "inherit"] });
        const holderExited: Promise<void> = new Promise<void>((resolve: () => void) => holder.on("exit", () => resolve()));
        try {
            await new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
                let announced: boolean = false;
                holder.stdout?.setEncoding("utf8");
                holder.stdout?.on("data", (data: string) => {
                    if (!announced && data.includes("held")) {
                        announced = true;
                        resolve();
                    }
                });
                holder.on("error", reject);
                // Only a holder that ends BEFORE it announced itself is a failure (see above).
                holder.on("exit", (code: number | null) => { if (!announced) { reject(new Error(`the holder exited before it held the file (${code})`)); } });
            });

            // The configuration changed, so the unit must be rebuilt -- but
            // its output is in use, and the compilation is deferred.
            const deferred: ModuleFileGenerationResult = await generateModuleFiles(changedTo, [source], dir, () => {});
            deepStrictEqual(deferred.outputsInUse, [moduleFile]);
            strictEqual(deferred.generated.length + deferred.failed.length, 0, "the compilation must not be attempted");
            // The output was built with the previous configuration, and the
            // record says so: were it stamped with the new one, the
            // generation that regenerates the unit (with the language
            // server stopped) would take the output for fresh.
            const record: { extraArgs: string[]; cppStandard: string | undefined } =
                JSON.parse(fs.readFileSync(metadataFile, "utf8")).units[source];
            deepStrictEqual(record.extraArgs, ["-DBUILT_WITH=1"]);
            strictEqual(record.cppStandard, "c++20");
        } finally {
            fs.writeFileSync(releaseFile, "");
            await holderExited;
        }

        // The output can be replaced again: the unit is rebuilt with the
        // changed configuration.
        const regenerated: ModuleFileGenerationResult = await generateModuleFiles(changedTo, [source], dir, () => {});
        deepStrictEqual(regenerated.generated, [source]);
        const record: { extraArgs: string[]; cppStandard: string | undefined } =
            JSON.parse(fs.readFileSync(metadataFile, "utf8")).units[source];
        deepStrictEqual(record.extraArgs, ["-DBUILT_WITH=2"]);
        strictEqual(record.cppStandard, "c++23");
    });

    it('takes the inputs of a unit with unknowable dependencies as unchanged when the run may', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        // A macro include: the scan cannot tell what the unit includes, so
        // the unit is stale on the first check of every run.
        const sourceText: (suffix: string) => string = (suffix: string): string =>
            `module;\n#define PROBE_HEADER "probe.h"\n#include PROBE_HEADER\n\nexport module math;\n${suffix}`;
        fs.writeFileSync(source, sourceText(""));
        const options: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined };
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);
        const assumeUnchanged: ModuleCompilerOptions = { ...options, assumeUnknownDependenciesUnchanged: true };
        // An ordinary run rebuilds the unit; a run that may take the
        // inputs as unchanged (the first of a client recreated after a
        // generation with the language server stopped, when nothing has
        // been requested since) finds it up to date.
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1, "rebuilt by an ordinary run");
        const current: ModuleFileGenerationResult = await generateModuleFiles(assumeUnchanged, [source], dir, () => {});
        deepStrictEqual(current.generated, []);
        deepStrictEqual(current.skipped, [source]);
        // A change is still detected: the unit's source is newer than its
        // output.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, sourceText("export int add(int a, int b);\n"));
        strictEqual((await generateModuleFiles(assumeUnchanged, [source], dir, () => {})).generated.length, 1, "rebuilt after its source changed");
    });

    it('examines the units a stopped-server generation left deferred although the inputs of units with unknowable dependencies may be assumed unchanged', async () => {
        // The startup generation of a client recreated after a generation
        // with the language server stopped may take such inputs as unchanged
        // -- except for the units that generation left DEFERRED (their
        // output was in use even then): it did not regenerate them, and
        // skipping them as unchanged would neither defer them again nor
        // keep the retry that regenerates them once the other process lets
        // go.
        const dir: string = makeTempDir();
        const deferredSource: string = path.join(dir, "deferred.cppm");
        const currentSource: string = path.join(dir, "current.cppm");
        const sourceText: (module: string) => string = (module: string): string =>
            `module;\n#define PROBE_HEADER "probe.h"\n#include PROBE_HEADER\n\nexport module ${module};\n`;
        fs.writeFileSync(path.join(dir, "probe.h"), "// macro-included\n");
        fs.writeFileSync(deferredSource, sourceText("deferred"));
        fs.writeFileSync(currentSource, sourceText("current"));
        const options: ModuleCompilerOptions = { compilerPath: writePerSourceFakeCompiler(dir), extraArgs: [], cppStandard: undefined };
        // One unit has its output already; the other one has none.
        strictEqual((await generateModuleFiles(options, [currentSource], dir, () => {})).generated.length, 1);
        // A run that must defer existing outputs (the language server is
        // running): the unit whose output exists is deferred and reported,
        // the other one is compiled.
        const deferred: ModuleFileGenerationResult = await generateModuleFiles({ ...options, deferExistingOutputs: true }, [deferredSource, currentSource], dir, () => {});
        deepStrictEqual(deferred.failed, []);
        deepStrictEqual(deferred.generated, [deferredSource]);
        deepStrictEqual(deferred.deferredUnits, [currentSource]);
        // The startup generation of the recreated client: the unit left
        // deferred is examined (it is stale on the first check, as on any
        // other run), the other one is found up to date.
        const startup: ModuleFileGenerationResult = await generateModuleFiles(
            { ...options, assumeUnknownDependenciesUnchanged: true, deferredUnits: deferred.deferredUnits }, [deferredSource, currentSource], dir, () => {});
        deepStrictEqual(startup.failed, []);
        deepStrictEqual(startup.generated, [currentSource]);
        deepStrictEqual(startup.skipped, [deferredSource]);
    });

    it('resolves a relative entry of PATH against the working directory the compiler is invoked with', async () => {
        // PATH may hold relative entries ("./bin"): like a relative command,
        // they mean the compiler's working directory (the output directory),
        // not the extension host's -- resolved otherwise, the intended
        // compiler would be passed over for one further down PATH.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const binDir: string = path.join(dir, "bin");
        fs.mkdirSync(binDir);
        const compilerName: string = process.platform === "win32" ? "eccp.cmd" : "eccp";
        const compilerScript: string = path.join(binDir, compilerName);
        if (process.platform === "win32") {
            fs.writeFileSync(compilerScript, "@echo off\r\necho fake > math.eifc\r\nexit /b 0\r\n");
        } else {
            fs.writeFileSync(compilerScript, "#!/bin/sh\necho fake > math.eifc\nexit 0\n");
            fs.chmodSync(compilerScript, "755");
        }
        const originalPath: string | undefined = process.env.PATH;
        process.env.PATH = [`.${path.sep}bin`, originalPath ?? ""].join(path.delimiter);
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: "eccp", extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            strictEqual(result.failed.length, 0, `the compiler was not found through the relative entry of PATH: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
        }
    });

    it('defers replacing existing outputs when deferExistingOutputs is set and rebuilds once cleared', async () => {
        const dir: string = makeTempDir();
        const mathSource: string = path.join(dir, "math.cppm");
        const extraSource: string = path.join(dir, "extra.cppm");
        const ambiguousSource: string = path.join(dir, "ambiguous.cppm");
        const mathModuleFile: string = path.join(dir, "math.eifc");
        const extraModuleFile: string = path.join(dir, "extra.eifc");
        const altModuleFile: string = path.join(dir, "alt_mod.eifc");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        fs.writeFileSync(mathSource, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const baseOptions: ModuleCompilerOptions = {
            compilerPath: compiler,
            extraArgs: ["-DBUILT_WITH=1"],
            cppStandard: "c++20",
            deferExistingOutputs: true
        };

        // First generation: math.eifc does not exist yet, so it compiles
        // immediately even with deferExistingOutputs set.
        const initial: ModuleFileGenerationResult = await generateModuleFiles(baseOptions, [mathSource], dir, () => {});
        deepStrictEqual(initial.generated, [mathSource]);
        deepStrictEqual(initial.outputsInUse, []);
        strictEqual(fs.existsSync(mathModuleFile), true);
        const originalContent: string = fs.readFileSync(mathModuleFile, "utf8");
        const originalMtimeMs: number = fs.statSync(mathModuleFile).mtimeMs;

        // An up-to-date existing output is skipped without deferring.
        const upToDate: ModuleFileGenerationResult = await generateModuleFiles(baseOptions, [mathSource], dir, () => {});
        deepStrictEqual(upToDate.generated, []);
        deepStrictEqual(upToDate.skipped, [mathSource]);
        deepStrictEqual(upToDate.outputsInUse, []);

        // Adding a brand-new unit while math.cppm is stale: the brand-new
        // unit (no existing .eifc) compiles immediately while math.cppm is
        // deferred without touching math.eifc or overwriting its recorded
        // configuration.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(mathSource, "export module math;\nexport int add(int a, int b);\n");
        fs.writeFileSync(extraSource, "export module extra;\n");
        const multiCompiler: string = path.join(dir, process.platform === "win32" ? "multiCompiler.cmd" : "multiCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(multiCompiler, `@echo off\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo rebuilt > "%%~na.eifc"\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(multiCompiler, `#!/bin/sh\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo rebuilt > "$name.eifc" ;;\n    esac\ndone\nexit 0\n`);
            fs.chmodSync(multiCompiler, "755");
        }
        const changedOptions: ModuleCompilerOptions = {
            compilerPath: multiCompiler,
            extraArgs: ["-DBUILT_WITH=2"],
            cppStandard: "c++23",
            deferExistingOutputs: true
        };
        const deferred: ModuleFileGenerationResult = await generateModuleFiles(changedOptions, [extraSource, mathSource], dir, () => {});
        deepStrictEqual(deferred.generated, [extraSource]);
        deepStrictEqual(deferred.failed, []);
        deepStrictEqual(deferred.outputsInUse, [mathModuleFile]);
        strictEqual(fs.existsSync(extraModuleFile), true);
        strictEqual(fs.readFileSync(mathModuleFile, "utf8"), originalContent, "deferred output must not be modified or truncated");
        strictEqual(fs.statSync(mathModuleFile).mtimeMs, originalMtimeMs);
        const retainedRecord: { extraArgs: string[]; cppStandard: string | undefined } =
            JSON.parse(fs.readFileSync(metadataFile, "utf8")).units[mathSource];
        deepStrictEqual(retainedRecord.extraArgs, ["-DBUILT_WITH=1"]);
        strictEqual(retainedRecord.cppStandard, "c++20");

        // A conditionally ambiguous unit whose non-predicted candidate output
        // already exists on disk is also deferred so the compiler cannot
        // truncate that candidate in place.
        fs.writeFileSync(ambiguousSource, "#ifdef ALT\nexport module alt_mod;\n#else\nexport module primary_mod;\n#endif\n");
        fs.writeFileSync(altModuleFile, "existing-alt");
        const ambiguousDeferred: ModuleFileGenerationResult = await generateModuleFiles(
            { ...changedOptions, deferExistingOutputs: true },
            [ambiguousSource], dir, () => {});
        deepStrictEqual(ambiguousDeferred.generated, []);
        deepStrictEqual(ambiguousDeferred.outputsInUse, [altModuleFile]);
        strictEqual(fs.readFileSync(altModuleFile, "utf8"), "existing-alt");

        // Once the language server is stopped (deferExistingOutputs: false),
        // the deferred unit is rebuilt and outputsInUse is empty.
        const rebuilt: ModuleFileGenerationResult = await generateModuleFiles(
            { ...changedOptions, deferExistingOutputs: false },
            [extraSource, mathSource], dir, () => {});
        deepStrictEqual(rebuilt.generated, [mathSource]);
        deepStrictEqual(rebuilt.outputsInUse, []);
        const updatedRecord: { extraArgs: string[]; cppStandard: string | undefined } =
            JSON.parse(fs.readFileSync(metadataFile, "utf8")).units[mathSource];
        deepStrictEqual(updatedRecord.extraArgs, ["-DBUILT_WITH=2"]);
        strictEqual(updatedRecord.cppStandard, "c++23");
    });

    /**
     * A compiler that rewrites the output with DIFFERENT, same-sized content
     * (toggling every byte of what it wrote the time before, which it
     * records itself: on Linux and macOS the previous output may be moved
     * aside for protection while a compilation runs, see
     * moveCandidateOutputsAside) and restores the mtime of that previous
     * output: only the content digest can tell that the invocation wrote the
     * file.
     */
    function writeTimestampPreservingCompiler(dir: string, moduleName: string, exitCode: number): string {
        const scriptPath: string = path.join(dir, "preservingCompiler.js");
        fs.writeFileSync(scriptPath, [
            "const fs = require('fs');",
            "const p = require('path');",
            `const out = p.join(process.cwd(), ${JSON.stringify(moduleName + ".eifc")});`,
            "const state = p.join(process.cwd(), '.preserving-compiler-state');",
            "const previous = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : undefined;",
            "if (previous !== undefined) {",
            "    const changed = Buffer.from(Buffer.from(previous.content, 'hex').map(b => b ^ 0x01));",
            "    fs.writeFileSync(out, changed);",
            "    const t = new Date(previous.mtimeMs);",
            "    fs.utimesSync(out, t, t);",
            "} else {",
            "    fs.writeFileSync(out, 'fake');",
            "}",
            "const st = fs.statSync(out);",
            "fs.writeFileSync(state, JSON.stringify({ content: fs.readFileSync(out).toString('hex'), mtimeMs: st.mtimeMs }));",
            `process.exit(${exitCode});`
        ].join("\n"));
        const wrapperPath: string = path.join(dir, process.platform === "win32" ? "preservingCompiler.cmd" : "preservingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(wrapperPath, `@echo off\r\nnode "${scriptPath}"\r\n`);
        } else {
            fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec node "${scriptPath}"\n`);
            fs.chmodSync(wrapperPath, "755");
        }
        return wrapperPath;
    }

    it('accepts a rebuild that rewrote same-sized content at a preserved timestamp', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeTimestampPreservingCompiler(dir, "math", 0);
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        const contentBefore: string = fs.readFileSync(path.join(dir, "math.eifc"), "utf8");
        // The CONFIGURATION changes (compiler arguments), forcing a rebuild.
        // The rebuild rewrites the output with same-sized content at the
        // preserved mtime -- the digest comparison must recognize it as
        // produced (a stat-only comparison would reject the valid rebuild
        // and report the unit as failed).
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: ["--define_macro", "REBUILD"], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 1);
        const contentAfter: string = fs.readFileSync(path.join(dir, "math.eifc"), "utf8");
        strictEqual(contentAfter.length, contentBefore.length);
        strictEqual(contentAfter !== contentBefore, true);
    });

    it('removes a partial output rewritten at a preserved timestamp after a failure', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // An output of an earlier compilation of this compiler, and then a
        // FAILING invocation that rewrites it with same-sized content at
        // the preserved mtime: the digest comparison must recognize the
        // invocation's write and remove the partial output.
        const first: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: writeTimestampPreservingCompiler(dir, "math", 0), extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(first.failed.length, 0);
        // The compiler fails from now on; the configuration changes, which
        // forces the rebuild.
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: writeTimestampPreservingCompiler(dir, "math", 1), extraArgs: ["--define_macro", "REBUILD"], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.failed.length, 1);
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
    });

    it('does not reject duplicates on the inactive branch of ambiguous declarations', async () => {
        const dir: string = makeTempDir();
        const first: string = path.join(dir, "a.cppm");
        const second: string = path.join(dir, "b.cppm");
        // Both units declare "dup" in an inactive #ifdef branch and
        // distinct names in their active #else branches: they are not
        // duplicates (the compiler produces a.eifc and b.eifc), so both
        // must be generated -- the up-front detection defers ambiguous
        // declarations to their resolved names.
        fs.writeFileSync(first, "#ifdef USE_DUP\nexport module dup;\n#else\nexport module a;\n#endif\n");
        fs.writeFileSync(second, "#ifdef USE_DUP\nexport module dup;\n#else\nexport module b;\n#endif\n");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "perSourceCompiler.cmd" : "perSourceCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [first, second], dir, () => {});
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.length, 2);
        ok(result.generated.includes(first));
        ok(result.generated.includes(second));
    });

    it('reports a duplicate that only appears once ambiguous declarations resolve', async () => {
        const dir: string = makeTempDir();
        const certain: string = path.join(dir, "b.cppm");
        const ambiguous: string = path.join(dir, "a.cppm");
        // "b" certainly declares "dup"; "a"'s active #else branch also
        // resolves to "dup" (its compiler writes dup.eifc). The collision
        // is only visible once "a" resolves, and "a" (later in file order)
        // is then reported as a duplicate.
        fs.writeFileSync(certain, "export module dup;\n");
        fs.writeFileSync(ambiguous, "#ifdef USE_OTHER\nexport module other;\n#else\nexport module dup;\n#endif\n");
        const compiler: string = writeDeclarationCompiler(dir);
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [certain, ambiguous], dir, () => {});
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], certain);
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, ambiguous);
        ok(result.failed[0].error.includes("duplicate module interface file 'dup.eifc' (also declared by " + certain));
        // The duplicate compiled AFTER the first declaration and overwrote
        // its module interface file: the first declaration's output is
        // regenerated, so it is the one left on disk.
        strictEqual(fs.readFileSync(path.join(dir, "dup.eifc"), "utf8"), "b.cppm");
    });

    it('lets the first declaration in file order win a duplicate resolved from an ambiguous declaration', async () => {
        const dir: string = makeTempDir();
        const ambiguous: string = path.join(dir, "a.cppm");
        const certain: string = path.join(dir, "b.cppm");
        // The ambiguous unit comes FIRST in file order and resolves to the
        // name the certain unit declares: the ambiguous unit wins -- the
        // same rule as the up-front detection, whichever unit compiled
        // first -- and the certain unit is the duplicate.
        fs.writeFileSync(ambiguous, "#ifdef USE_OTHER\nexport module other;\n#else\nexport module dup;\n#endif\n");
        fs.writeFileSync(certain, "export module dup;\n");
        const compiler: string = writeDeclarationCompiler(dir);
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [ambiguous, certain], dir, () => {});
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], ambiguous);
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, certain);
        ok(result.failed[0].error.includes("duplicate module interface file 'dup.eifc'"));
        strictEqual(fs.readFileSync(path.join(dir, "dup.eifc"), "utf8"), "a.cppm");
    });

    it('keeps the first declaration\'s output when an up-to-date owner is overwritten by a resolved duplicate', async () => {
        const dir: string = makeTempDir();
        const certain: string = path.join(dir, "b.cppm");
        const ambiguous: string = path.join(dir, "a.cppm");
        fs.writeFileSync(certain, "export module dup;\n");
        fs.writeFileSync(ambiguous, "#ifdef USE_OTHER\nexport module other;\n#else\nexport module dup;\n#endif\n");
        const options: ModuleCompilerOptions = { compilerPath: writeDeclarationCompiler(dir), extraArgs: [], cppStandard: undefined };
        // The first declaration is generated alone, and is up to date.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(options, [certain], dir, () => {});
        strictEqual(result1.generated.length, 1);
        // The duplicate appears. It compiles BEFORE the up-to-date owner is
        // re-checked, and overwrites the owner's output: "first to resolve"
        // would make it the winner here and flip the result between runs.
        // The owner -- first in file order -- wins instead: it is
        // regenerated, the duplicate is reported, and every later run
        // produces the same outcome.
        for (let run: number = 0; run < 2; ++run) {
            const result: ModuleFileGenerationResult = await generateModuleFiles(options, [certain, ambiguous], dir, () => {});
            strictEqual(result.generated.length, 1, `run ${run}: generated`);
            strictEqual(result.generated[0], certain, `run ${run}: generated unit`);
            strictEqual(result.failed.length, 1, `run ${run}: failed`);
            strictEqual(result.failed[0].file, ambiguous, `run ${run}: failed unit`);
            ok(result.failed[0].error.includes("duplicate module interface file 'dup.eifc'"), `run ${run}: error`);
            strictEqual(fs.readFileSync(path.join(dir, "dup.eifc"), "utf8"), "b.cppm", `run ${run}: output on disk`);
        }
    });

    it('regenerates the owner\'s output when a resolved duplicate fails after overwriting it', async () => {
        const dir: string = makeTempDir();
        const certain: string = path.join(dir, "b.cppm");
        const ambiguous: string = path.join(dir, "a.cppm");
        fs.writeFileSync(certain, "export module dup;\n");
        fs.writeFileSync(ambiguous, "#ifdef USE_OTHER\nexport module other;\n#else\nexport module dup;\n#endif\n");
        // The duplicate's compilation writes its output over the first
        // declaration's and then FAILS: the partial output is removed (not
        // left for IntelliSense), the duplicate is reported once and not
        // retried in this run, and the first declaration's output is
        // regenerated.
        const compiler: string = writeDeclarationCompiler(dir, ["a.cppm"]);
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [certain, ambiguous], dir, () => {});
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, ambiguous);
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], certain);
        strictEqual(fs.readFileSync(path.join(dir, "dup.eifc"), "utf8"), "b.cppm");
    });

    it('regenerates an up-to-date owner\'s output when a resolved duplicate fails after overwriting it', async () => {
        const dir: string = makeTempDir();
        const certain: string = path.join(dir, "b.cppm");
        const ambiguous: string = path.join(dir, "a.cppm");
        fs.writeFileSync(certain, "export module dup;\n");
        fs.writeFileSync(ambiguous, "#ifdef USE_OTHER\nexport module other;\n#else\nexport module dup;\n#endif\n");
        const options: ModuleCompilerOptions = { compilerPath: writeDeclarationCompiler(dir, ["a.cppm"]), extraArgs: [], cppStandard: undefined };
        // The first declaration is generated alone, and is up to date.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(options, [certain], dir, () => {});
        strictEqual(result1.generated.length, 1);
        // The duplicate appears. Its compilation overwrites the up-to-date
        // owner's output and then FAILS: the partial output is removed, and
        // the owner -- skipped by this run, so not registered as compiled --
        // must still be found as the owner of the file and regenerated.
        // Otherwise the pass would be the last one (nothing compiled
        // successfully), leaving the owner's valid output deleted.
        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [certain, ambiguous], dir, () => {});
        strictEqual(result.failed.length, 1);
        strictEqual(result.failed[0].file, ambiguous);
        strictEqual(result.generated.length, 1);
        strictEqual(result.generated[0], certain);
        strictEqual(fs.readFileSync(path.join(dir, "dup.eifc"), "utf8"), "b.cppm");
    });

    it('regenerates when the output was replaced with different contents preserving size and mtime', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        const moduleFile: string = path.join(dir, "math.eifc");
        const original: Buffer = fs.readFileSync(moduleFile);
        const preservedTime: Date = new Date(fs.statSync(moduleFile).mtimeMs);
        // Replace the output with different contents of the SAME SIZE, at
        // the preserved mtime: the content digest in the recorded output
        // identity still detects the replacement.
        const replacement: Buffer = Buffer.from(original.toString("utf8").split("").reverse().join(""));
        fs.writeFileSync(moduleFile, replacement);
        fs.utimesSync(moduleFile, preservedTime, preservedTime);
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 1);
    });

    it('regenerates an importer whose imported module file content changed without a timestamp change', async () => {
        const dir: string = makeTempDir();
        const appSource: string = path.join(dir, "app.cppm");
        const depSource: string = path.join(dir, "dep.cppm");
        const importedModuleFile: string = path.join(dir, "dep.eifc");
        fs.writeFileSync(appSource, "export module app;\nimport dep;\n");
        fs.writeFileSync(depSource, "export module dep;\n");
        fs.writeFileSync(importedModuleFile, "user-supplied");
        const compiler: string = writeFakeCompiler(dir, "app");
        // The first generation compiles the importer, whose input
        // fingerprint covers the imported module file's CONTENT.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [appSource], dir, () => {});
        strictEqual(result1.generated.length, 1);

        // The imported module file is replaced with DIFFERENT content whose
        // mtime is preserved (older than the importer's output): the
        // fingerprint mismatch makes the importer regenerate.
        const preservedTime: Date = new Date(Date.now() - 60000);
        fs.writeFileSync(importedModuleFile, "replaced");
        fs.utimesSync(importedModuleFile, preservedTime, preservedTime);
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [appSource], dir, () => {});
        strictEqual(result2.failed.length, 0);
        strictEqual(result2.generated.length, 1);
    });

    it('removes a partial output whose size changed while its timestamp was preserved', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // A pre-existing module interface file...
        fs.writeFileSync(moduleFile, "user-supplied-with-a-longer-content");
        const preservedTime: Date = new Date(Date.now() - 60000);
        fs.utimesSync(moduleFile, preservedTime, preservedTime);
        // ...and a failing compiler that replaces it with a DIFFERENT SIZE
        // while preserving the timestamp (Windows `copy` and POSIX `cp -p`
        // preserve the source's mtime): the size comparison must still
        // recognize the invocation's output and remove it.
        const partialFixture: string = path.join(dir, "partial.math.eifc");
        fs.writeFileSync(partialFixture, "partial");
        fs.utimesSync(partialFixture, preservedTime, preservedTime);
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "timestampPreservingCompiler.cmd" : "timestampPreservingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\ncopy /Y "${partialFixture}" "${moduleFile}" >nul\r\nexit /b 1\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\ncp -p "${partialFixture}" "${moduleFile}"\nexit 1\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.failed.length, 1);
        strictEqual(fs.existsSync(moduleFile), false);
    });

    it('does not delete a replaced orphan output', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A successful generation records the output's identity.
        await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        const moduleFile: string = path.join(dir, "math.eifc");

        // The source is deleted and the output is REPLACED (by the user or
        // another workspace): the file no longer matches the recorded
        // identity. The obsolete ownership record is discarded, but the
        // replacement file must be left alone.
        fs.unlinkSync(source);
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(moduleFile, "a replacement with a different size");
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [], dir, () => {});
        strictEqual(fs.existsSync(moduleFile), true);
        strictEqual(result.removed.length, 0);
        strictEqual(fs.readFileSync(moduleFile, "utf8"), "a replacement with a different size");
        // The ownership record was discarded: the metadata no longer claims
        // the file.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { units: Record<string, unknown> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[source], undefined);
    });

    it('retries a unit that failed in a previous run even when the configuration matches', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: [], cppStandard: undefined };
        // Establish a successful generation FIRST: the unit then has a
        // record with the current configuration and an output that is fully
        // up to date, so nothing but a recorded failure can make it compile
        // again. (Without the record, the unit would be compiled for that
        // reason alone, and the test could not tell whether the
        // previous-failure retry works.)
        const result1: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        const metadataPath: string = path.join(dir, ".cpptools-module-generation.json");
        const metadata: { units: Record<string, { file: string }>; failedSources: string[] } = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
        strictEqual(metadata.units[source]?.file, "math.eifc", "expected the successful generation's record");
        strictEqual(metadata.failedSources.length, 0);
        // Mark the UNCHANGED unit as failed while retaining its record (as
        // the metadata looks after a run whose rebuild of a previously
        // generated unit failed): the configuration and the output identity
        // of the record still match.
        metadata.failedSources = [source];
        fs.writeFileSync(metadataPath, JSON.stringify(metadata));

        const result: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        // The unit is recompiled although its configuration and its output
        // are up to date: only the recorded failure requires it.
        strictEqual(result.generated.length, 1);
        strictEqual(result.failed.length, 0);
        // The failure record is cleared after the successful compilation.
        const metadataAfter: { failedSources: string[] } = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
        strictEqual(metadataAfter.failedSources.length, 0);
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
        // A lock directory, held by another process, whose heartbeat (the
        // owner file's modification time) is older than the staleness
        // threshold: the holder crashed and cannot release it.
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        const abandonedTime: Date = new Date(Date.now() - generationLockTimeouts.staleMs - 1000);
        fs.writeFileSync(path.join(lockPath, "owner"), `123456 ${abandonedTime.getTime()}`);
        fs.utimesSync(path.join(lockPath, "owner"), abandonedTime, abandonedTime);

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
        // A lock directory with a fresh heartbeat, held by a live process
        // (this one -- process.kill(pid, 0) must report it alive).
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner"), `${process.pid} ${Date.now()}`);
        // Shorten the acquire timeout so the test does not wait a minute.
        const originalAcquireMs: number = generationLockTimeouts.acquireMs;
        generationLockTimeouts.acquireMs = 300;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            // The run is skipped entirely: nothing generated, nothing
            // failed, and no compilation was attempted. The result is
            // marked as contended so the caller retries later.
            strictEqual(result.generated.length, 0);
            strictEqual(result.failed.length, 0);
            strictEqual(result.skipped.length, 1);
            strictEqual(result.skipped[0], source);
            strictEqual(result.lockContended, true);
            // No output was examined: the result must not read as "no output
            // is in use" (see ModuleFileGenerationResult.outputsInUse).
            strictEqual(result.outputsInUse, undefined);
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
        // its own record).
        const otherSource: string = path.join(dir, "other.cppm");
        fs.writeFileSync(otherSource, "export module other;\n");
        fs.writeFileSync(path.join(dir, "other.eifc"), "other workspace");
        fs.writeFileSync(path.join(dir, ".cpptools-module-generation.json"), JSON.stringify({
            units: {
                [otherSource]: {
                    file: "other.eifc",
                    compilerPath: "another/workspace/compiler",
                    extraArgs: [],
                    cppStandard: undefined,
                    dependencies: []
                }
            }
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        // The other workspace's output is preserved (its source still
        // exists), even though it is not among this run's units.
        strictEqual(fs.existsSync(path.join(dir, "other.eifc")), true);
        strictEqual(result.removed.length, 0);
        strictEqual(result.generated.length, 1);
        // The metadata still records the other workspace's unit with its
        // own record (and its own configuration).
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { units: Record<string, { file: string; compilerPath: string }> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[otherSource]?.file, "other.eifc");
        strictEqual(metadata.units[otherSource]?.compilerPath, "another/workspace/compiler");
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
            units: {
                [source]: { file: "math.eifc", compilerPath: compiler, extraArgs: [], cppStandard: undefined, dependencies: [] },
                [deletedSource]: { file: "deleted.eifc", compilerPath: compiler, extraArgs: [], cppStandard: undefined, dependencies: [] },
                [renamedSource]: { file: "renamed.eifc", compilerPath: compiler, extraArgs: [], cppStandard: undefined, dependencies: [] }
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

    it('preserves percent-containing arguments and paths when invoking a cmd compiler on Windows', async () => {
        if (process.platform !== "win32") {
            return;
        }
        const root: string = makeTempDir();
        const compilerDir: string = path.join(root, "tools %TEMP%");
        const sourceDir: string = path.join(root, "%TEMP%");
        const targetDir: string = path.join(root, "out");
        fs.mkdirSync(compilerDir);
        fs.mkdirSync(sourceDir);
        fs.mkdirSync(targetDir);

        const source: string = path.join(sourceDir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const receivedFile: string = path.join(root, "received-args.json");
        const scriptPath: string = path.join(compilerDir, "echoArgs.cmd");
        fs.writeFileSync(scriptPath,
            `@echo off\r\n"${process.execPath}" -e "const fs = require('fs'); fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))); fs.writeFileSync('math.eifc', 'fake');" "${receivedFile}" %*\r\nexit /b 0\r\n`);

        const extraArgs: string[] = [
            "-DFOO=%TEMP%",
            "-DBAR=100%",
            "-DBAZ=%TEMP%%PATH%",
            "-I", path.join(root, "%TEMP%", "inc")
        ];
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs, cppStandard: "c++20" },
            [source], targetDir, () => {});
        strictEqual(result.failed.length, 0);
        deepStrictEqual(result.generated, [source]);
        const received: string[] = JSON.parse(fs.readFileSync(receivedFile, "utf8"));
        // The configured arguments reach the wrapper verbatim, with the
        // percent signs intact; the staged output request and the source
        // (with its own percent sign) follow them.
        deepStrictEqual(received.slice(0, 3 + extraArgs.length), ["--c++20", "--modules", "--cpfe_only", ...extraArgs]);
        strictEqual(received[received.length - 3], "--create_module_interface");
        ok(received[received.length - 2].startsWith(path.join(targetDir, ".cpptools-module-generation.staging.")));
        strictEqual(received[received.length - 1], source);
    });

    it('rejects a wrapper that exits zero while a descendant holds the output pipes until the timeout', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A wrapper that writes a (partial) module interface file, starts a
        // background process inheriting its output pipes, and exits 0: the
        // invocation only settles at the timeout, when the descendant is
        // killed. The timeout must override the successful exit code.
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "pipeHoldingCompiler.cmd" : "pipeHoldingCompiler.sh");
        if (process.platform === "win32") {
            // The background process runs in a different directory so it
            // does not keep the test's directory open when it outlives the
            // (already exited) wrapper.
            fs.writeFileSync(scriptPath, `@echo off\r\necho partial > math.eifc\r\nstart "" /b /d "%TEMP%" ping -n 30 127.0.0.1\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\necho partial > math.eifc\n(cd "${os.tmpdir()}" && sleep 30) &\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        const originalTimeoutMs: number = compilerInvocationTimeouts.timeoutMs;
        const originalGraceMs: number = compilerInvocationTimeouts.killGraceMs;
        compilerInvocationTimeouts.timeoutMs = 1000;
        compilerInvocationTimeouts.killGraceMs = 1500;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            // The invocation is treated as failed (the timeout overrides
            // the wrapper's exit code 0), and the partial output is
            // removed.
            strictEqual(result.failed.length, 1);
            strictEqual(result.failed[0].file, source);
            strictEqual(result.generated.length, 0);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
        } finally {
            compilerInvocationTimeouts.timeoutMs = originalTimeoutMs;
            compilerInvocationTimeouts.killGraceMs = originalGraceMs;
        }
    });

    /**
     * A wrapper (Windows: a batch file; elsewhere: a shell script) that
     * returns at once and leaves a DETACHED process behind which holds none
     * of the invocation's output pipes, waits about the given number of
     * seconds, and then writes "<module>.eifc" into the working directory.
     * On Windows the process is created through PowerShell's Start-Process,
     * by way of a PowerShell that lives only a few hundred milliseconds.
     */
    function writeDetachingCompiler(dir: string, waitSeconds: number): string {
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "detachingCompiler.cmd" : "detachingCompiler.sh");
        if (process.platform === "win32") {
            // "ping -n N" waits about N - 1 seconds.
            fs.writeFileSync(scriptPath, [
                "@echo off",
                "setlocal enabledelayedexpansion",
                "set \"source=\"",
                "for %%a in (%*) do set \"source=%%~a\"",
                "set \"module=\"",
                "for /f \"tokens=3\" %%m in ('findstr /r /c:\"^export module\" \"!source!\"') do set \"module=%%m\"",
                "if \"!module:~-1!\"==\";\" set \"module=!module:~0,-1!\"",
                `powershell.exe -NoProfile -NonInteractive -Command "Start-Process -WindowStyle Hidden cmd.exe -ArgumentList '/c','ping -n ${waitSeconds + 1} 127.0.0.1 >nul & echo fake > !module!.eifc'"`,
                "exit /b 0"
            ].join("\r\n") + "\r\n");
        } else {
            // A background job with its output redirected: it holds no pipe.
            fs.writeFileSync(scriptPath, `#!/bin/sh\n(sleep ${waitSeconds}; echo fake > "$PWD/math.eifc") >/dev/null 2>&1 &\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    it('waits for a detached process the compiler left behind until its output is written', async () => {
        // A wrapper that returns before the work is done: the process that
        // writes the output holds none of the pipes whose closing announces
        // the compiler's exit. The invocation must not settle -- and the
        // generation lock must not be released -- while it can still write.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeDetachingCompiler(dir, 2);
        const startedAt: number = Date.now();
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        const elapsedMs: number = Date.now() - startedAt;
        // The generation waited for the detached process, and takes its
        // output for what the compiler produced.
        strictEqual(result.failed.length, 0, `the detached process was not waited for: ${result.failed.map(failure => failure.error).join("; ")}`);
        deepStrictEqual(result.generated, [source]);
        strictEqual(fs.existsSync(moduleFile), true, "expected the output the detached process writes");
        ok(elapsedMs >= 1500, `the invocation settled before the detached process wrote its output (${elapsedMs} ms)`);
    });

    it('fails and terminates a detached process the compiler left behind that does not finish in time', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        // The detached process would write its output after a minute.
        const compiler: string = writeDetachingCompiler(dir, 60);
        const originalTimeoutMs: number = compilerInvocationTimeouts.timeoutMs;
        compilerInvocationTimeouts.timeoutMs = 2000;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            // The invocation is treated as failed once the processes the
            // compiler left behind reached its deadline.
            strictEqual(result.failed.length, 1);
            ok(result.failed[0].error.includes("timeout"), `expected a timeout, got: ${JSON.stringify(result.failed[0].error)}`);
            strictEqual(fs.existsSync(moduleFile), false);
            // They were terminated: nothing writes the output afterwards.
            await new Promise(r => setTimeout(r, 3000));
            strictEqual(fs.existsSync(moduleFile), false, "a process of the failed invocation wrote its output after the generation lock was released");
        } finally {
            compilerInvocationTimeouts.timeoutMs = originalTimeoutMs;
        }
    });

    /**
     * A wrapper that returns at once and leaves a CHAIN of processes behind,
     * none holding the invocation's output pipes: an intermediary that
     * lives about 1.5 seconds, starts the process that writes the output
     * (which takes another 1.5 seconds) one second into its life, and then
     * exits before that process is done. (Windows: through PowerShell's
     * Start-Process, by way of a PowerShell that lives a few hundred
     * milliseconds; elsewhere: a background job with its output
     * redirected.)
     */
    function writeChainedDetachingCompiler(dir: string): string {
        const writer: string = path.join(dir, "chainedWriter.js");
        fs.writeFileSync(writer, [
            "const fs = require('fs');",
            "setTimeout(() => { fs.writeFileSync(process.argv[2], 'fake'); process.exit(0); }, 1500);"
        ].join("\n"));
        const intermediary: string = path.join(dir, "chainedIntermediary.js");
        fs.writeFileSync(intermediary, [
            "const path = require('path');",
            "const { spawn } = require('child_process');",
            "const output = path.resolve(process.argv[2]);",
            "setTimeout(() => { spawn(process.execPath, [path.join(__dirname, 'chainedWriter.js'), output], { stdio: 'ignore', detached: process.platform === 'win32' }); }, 1000);",
            "setTimeout(() => process.exit(0), 1500);"
        ].join("\n"));
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "chainedCompiler.cmd" : "chainedCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, [
                "@echo off",
                "setlocal enabledelayedexpansion",
                "set \"source=\"",
                "for %%a in (%*) do set \"source=%%~a\"",
                "set \"module=\"",
                "for /f \"tokens=3\" %%m in ('findstr /r /c:\"^export module\" \"!source!\"') do set \"module=%%m\"",
                "if \"!module:~-1!\"==\";\" set \"module=!module:~0,-1!\"",
                `powershell.exe -NoProfile -NonInteractive -Command "Start-Process -WindowStyle Hidden -FilePath '${process.execPath}' -ArgumentList '${intermediary}','!module!.eifc'"`,
                "exit /b 0"
            ].join("\r\n") + "\r\n");
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\n"${process.execPath}" "${intermediary}" "$PWD/math.eifc" >/dev/null 2>&1 &\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        return scriptPath;
    }

    it('waits for a process started by an intermediary that exited before the process finished', async () => {
        // The process the compiler left behind starts another one and
        // exits: the invocation must still wait for that other one -- it is
        // found through the record of the process that started it (Windows),
        // or through the compiler's process group (elsewhere) -- and must
        // not settle while it can still write the output.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeChainedDetachingCompiler(dir);
        const startedAt: number = Date.now();
        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
        const elapsedMs: number = Date.now() - startedAt;
        strictEqual(result.failed.length, 0, `the chained process was not waited for: ${result.failed.map(failure => failure.error).join("; ")}`);
        deepStrictEqual(result.generated, [source]);
        strictEqual(fs.existsSync(moduleFile), true, "expected the output the chained process writes");
        // The writer starts about a second after the compiler returned, and
        // writes about 1.5 seconds later.
        ok(elapsedMs >= 2400, `the invocation settled before the chained process wrote its output (${elapsedMs} ms)`);
    });

    (process.platform === "win32" ? it : it.skip)('settles a timed-out invocation only once the processes the compiler started are terminated', async () => {
        // When the processes a compiler left behind reach the deadline, they
        // are terminated; the invocation -- and with it the generation lock
        // -- must not settle while that is still going on.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // The detached process would write its output after a minute.
        const compiler: string = writeDetachingCompiler(dir, 60);
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        const terminate: typeof helper.terminate = helper.terminate.bind(helper);
        let terminationFinishedAt: number = 0;
        let terminationError: unknown;
        helper.terminate = async (root: ProcessRoot, known: ReadonlyMap<number, TrackedProcess>): Promise<TrackedProcess[]> => {
            try {
                const terminated: TrackedProcess[] = await terminate(root, known);
                // The termination "takes" a while -- longer than the grace
                // period after the kill.
                await new Promise(r => setTimeout(r, 3000));
                terminationFinishedAt = Date.now();
                return terminated;
            } catch (error) {
                terminationError = error;
                throw error;
            }
        };
        const originalTimeoutMs: number = compilerInvocationTimeouts.timeoutMs;
        const originalGraceMs: number = compilerInvocationTimeouts.killGraceMs;
        compilerInvocationTimeouts.timeoutMs = 1500;
        compilerInvocationTimeouts.killGraceMs = 500;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            const settledAt: number = Date.now();
            strictEqual(result.failed.length, 1);
            ok(result.failed[0].error.includes("timeout"), `expected a timeout, got: ${JSON.stringify(result.failed[0].error)}`);
            ok(terminationFinishedAt > 0, `the processes the compiler started were not terminated${terminationError !== undefined ? `: ${String(terminationError)}` : ""}`);
            ok(settledAt >= terminationFinishedAt, `the invocation settled ${terminationFinishedAt - settledAt} ms before the termination of the compiler's processes was over`);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
        } finally {
            compilerInvocationTimeouts.timeoutMs = originalTimeoutMs;
            compilerInvocationTimeouts.killGraceMs = originalGraceMs;
            helper.terminate = terminate;
        }
    });

    /** Whether python3 can run here: the zombie of the tests below is kept by a python3 process. */
    function python3Available(): boolean {
        const python: child_process.SpawnSyncReturns<Buffer> = child_process.spawnSync("python3", ["-c", "import os"], { stdio: "ignore" });
        return python.error === undefined && python.status === 0;
    }

    /**
     * A wrapper (Linux) that leaves the compiler's process group holding a
     * ZOMBIE only: a process of the group that already ended, which a
     * process that left the group never waits for.
     */
    function writeZombieLeavingCompiler(dir: string): string {
        const scriptPath: string = path.join(dir, "zombieLeavingCompiler.sh");
        fs.writeFileSync(scriptPath, [
            "#!/bin/sh",
            "# Keeps a process of this group that already ended, never waited for,",
            "# while leaving the group itself: the group ends up holding a zombie only.",
            "python3 -c '",
            "import os, time",
            "pid = os.fork()",
            "if pid == 0:",
            "    os._exit(0)",
            "os.setsid()",
            "time.sleep(10)",
            "' >/dev/null 2>&1 </dev/null &",
            "echo fake > math.eifc",
            "exit 0"
        ].join("\n"));
        fs.chmodSync(scriptPath, "755");
        return scriptPath;
    }

    (process.platform === "linux" ? it : it.skip)('does not wait for a process the compiler left behind that already ended and was not waited for (a zombie)', async (): Promise<void> => {
        // A zombie is still a member of the compiler's process group, but
        // nothing in it can run -- or write an output -- any more. A normal
        // init waits for the children it inherits at once; a container whose
        // first process does not keeps them, and a wrapper that leaves a
        // finished background job behind would cost every invocation its
        // timeout there. The invocation must settle as soon as the group
        // holds nothing but zombies. (Kept alive by a process that LEFT the
        // group and never waits for it: python3, where available.)
        if (!python3Available()) {
            // Without python3 the zombie cannot be made: nothing to test here.
            return;
        }
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const scriptPath: string = writeZombieLeavingCompiler(dir);
        const originalTimeoutMs: number = compilerInvocationTimeouts.timeoutMs;
        compilerInvocationTimeouts.timeoutMs = 6000;
        try {
            const startedAt: number = Date.now();
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            const elapsedMs: number = Date.now() - startedAt;
            strictEqual(result.failed.length, 0, `the invocation waited for a process that cannot run any more: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            ok(elapsedMs < compilerInvocationTimeouts.timeoutMs, `the invocation took ${elapsedMs} ms`);
        } finally {
            compilerInvocationTimeouts.timeoutMs = originalTimeoutMs;
        }
    });

    (process.platform === "linux" ? it : it.skip)('still waits for a running process of the next invocation, right after one whose group held a zombie only', async (): Promise<void> => {
        // The look at a group's members is remembered briefly -- for the
        // group it was taken for ONLY. The zombie-only group of the first
        // invocation must not make the next invocation's group look
        // finished: its background writer is still running, and the
        // invocation (and with it the generation lock) must not settle
        // before it has written the output.
        if (!python3Available()) {
            return;
        }
        const dir: string = makeTempDir();
        const zombieSource: string = path.join(dir, "math.cppm");
        const writerSource: string = path.join(dir, "other.cppm");
        fs.writeFileSync(zombieSource, "export module math;\n");
        fs.writeFileSync(writerSource, "export module other;\n");
        const zombieCompiler: string = writeZombieLeavingCompiler(dir);
        // A wrapper that returns at once and leaves a background job that
        // writes the output a second later.
        const writerCompiler: string = path.join(dir, "lateWriter.sh");
        fs.writeFileSync(writerCompiler, `#!/bin/sh\n(sleep 1; echo fake > "$PWD/other.eifc") >/dev/null 2>&1 &\nexit 0\n`);
        fs.chmodSync(writerCompiler, "755");
        const options: ModuleCompilerOptions = { compilerPath: zombieCompiler, extraArgs: [], cppStandard: undefined };
        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [zombieSource], dir, () => {});
        strictEqual(first.failed.length, 0, `the first invocation failed: ${first.failed.map(failure => failure.error).join("; ")}`);
        // At once: an invocation whose group holds a process still running.
        const startedAt: number = Date.now();
        const second: ModuleFileGenerationResult = await generateModuleFiles(
            { ...options, compilerPath: writerCompiler }, [writerSource], dir, () => {});
        const elapsedMs: number = Date.now() - startedAt;
        strictEqual(second.failed.length, 0, `the running process was not waited for: ${second.failed.map(failure => failure.error).join("; ")}`);
        deepStrictEqual(second.generated, [writerSource]);
        ok(fs.existsSync(path.join(dir, "other.eifc")), "expected the output the running process writes");
        ok(elapsedMs >= 900, `the invocation settled after ${elapsedMs} ms, before its process had written the output`);
    });

    /** The module interface backups (".cpptools-module-backup.*") left in the given directory. */
    function moduleBackups(dir: string): string[] {
        return fs.readdirSync(dir).filter((name: string): boolean => name.startsWith(".cpptools-module-backup."));
    }

    (process.platform === "win32" ? it.skip : it)('keeps the old inode of an existing module interface file intact when the compiler ignores the output request and writes in place', async (): Promise<void> => {
        // On Linux and macOS a write in place truncates the existing file: a
        // process that still has the old file mapped (another window's
        // language server sharing the output directory) would read partial
        // content or hit SIGBUS. The compiler is asked to write elsewhere
        // (the staging), but a wrapper that does not know that request
        // writes in place all the same: the existing output is moved aside
        // before the compiler runs, so the writer creates a fresh inode and
        // the old one stays intact.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(source, "export module math;\n");
        fs.writeFileSync(moduleFile, "the old interface");
        // A reader that keeps the old file open, as a mapping would.
        const reader: number = fs.openSync(moduleFile, "r");
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: writeStagedCompiler(dir, { inPlace: true }), extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            strictEqual(result.failed.length, 0, `the compilation failed: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            strictEqual(fs.readFileSync(reader, "utf8"), "the old interface", "the compiler truncated the existing module interface file under the reader");
            ok(fs.readFileSync(moduleFile, "utf8").startsWith("math built in"), "expected the compiler's new output in place of the old file");
            deepStrictEqual(moduleBackups(dir), []);
        } finally {
            fs.closeSync(reader);
        }
    });

    (process.platform === "win32" ? it.skip : it)('keeps the old inode of an existing module interface file intact when the preprocess probe compiles instead', async (): Promise<void> => {
        // A conditionally ambiguous declaration needs the preprocess-only
        // pass to name the module the compiler builds. A compiler that does
        // not know that pass compiles the unit instead -- in place. Like an
        // in-place compilation, the probe must not truncate a file another
        // process may still have mapped.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "amb.cppm");
        const realFile: string = path.join(dir, "real.eifc");
        fs.writeFileSync(source, "#ifdef USE_ALT\nexport module alt;\n#else\nexport module real;\n#endif\n");
        fs.writeFileSync(realFile, "the old interface");
        const reader: number = fs.openSync(realFile, "r");
        try {
            // The front end does not answer the preprocess pass: it compiles.
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: writeStagedCompiler(dir), extraArgs: [], cppStandard: undefined }, [source], dir, () => {});
            strictEqual(result.failed.length, 0, `the compilation failed: ${result.failed.map(failure => failure.error).join("; ")}`);
            deepStrictEqual(result.generated, [source]);
            strictEqual(fs.readFileSync(reader, "utf8"), "the old interface", "the preprocess probe truncated the existing module interface file under the reader");
            ok(fs.readFileSync(realFile, "utf8").startsWith("real built in"), "expected the compiler's new output in place of the old file");
            deepStrictEqual(moduleBackups(dir), []);
        } finally {
            fs.closeSync(reader);
        }
    });

    it('takes over a lock whose holder process is dead and heartbeat is aging', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A lock whose holder process is dead AND whose heartbeat has aged
        // past the dead-pid bound: a crash stops the heartbeat, so this is
        // the common crash-recovery shape (the heartbeat age requirement
        // keeps a live holder in another PID namespace -- whose process id
        // looks dead to this host -- safe while it is actively generating,
        // because its heartbeat is fresh).
        const deadPid: number = 2147483647;
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        const agingTime: Date = new Date(Date.now() - generationLockTimeouts.deadPidStaleMs - 1000);
        fs.writeFileSync(path.join(lockPath, "owner"), `${deadPid} ${agingTime.getTime()}`);
        fs.utimesSync(path.join(lockPath, "owner"), agingTime, agingTime);

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.generated.length, 1);
        strictEqual(result.failed.length, 0);
        strictEqual(fs.existsSync(lockPath), false);
    });

    it('does not take over a dead-pid lock while its heartbeat is still fresh', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A lock whose holder process id looks dead to this host but whose
        // heartbeat is FRESH: the holder may be alive in another PID
        // namespace (a container or another host sharing the directory),
        // actively generating -- the dead-pid probe alone must not take the
        // lock over. The run waits (and times out) instead.
        const deadPid: number = 2147483647;
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner"), `${deadPid} ${Date.now()}`);
        const originalAcquireMs: number = generationLockTimeouts.acquireMs;
        generationLockTimeouts.acquireMs = 300;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            strictEqual(result.generated.length, 0);
            strictEqual(result.lockContended, true);
            strictEqual(result.outputsInUse, undefined);
            strictEqual(fs.existsSync(lockPath), true);
        } finally {
            generationLockTimeouts.acquireMs = originalAcquireMs;
        }
    });

    it('aborts the generation when the lock is taken over during the run', async () => {
        const dir: string = makeTempDir();
        const first: string = path.join(dir, "first.cppm");
        const second: string = path.join(dir, "second.cppm");
        fs.writeFileSync(first, "export module first;\n");
        fs.writeFileSync(second, "export module second;\n");
        // A fake compiler that takes over the generation lock during its
        // first invocation (removes it and creates a fresh one owned by
        // another process): the run must abort instead of continuing to
        // write to a directory owned by another generator.
        const stateFile: string = path.join(dir, ".compiler-state");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "lockStealingCompiler.cmd" : "lockStealingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nif not exist "${stateFile}" (\r\necho 1 > "${stateFile}"\r\necho fake > first.eifc\r\nrd /s /q "%CD%\\.cpptools-module-generation.lock"\r\nmd "%CD%\\.cpptools-module-generation.lock"\r\necho 424242 9999999999999 > "%CD%\\.cpptools-module-generation.lock\\owner"\r\nexit /b 0\r\n)\r\necho fake > second.eifc\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nSTATE="${stateFile}"\nif [ ! -f "$STATE" ]; then\necho 1 > "$STATE"\necho fake > first.eifc\nrm -rf "$PWD/.cpptools-module-generation.lock"\nmkdir -p "$PWD/.cpptools-module-generation.lock"\necho "424242 9999999999999" > "$PWD/.cpptools-module-generation.lock/owner"\nexit 0\nfi\necho fake > second.eifc\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
            [first, second], dir, () => {});
        // The run aborted after the takeover: the first unit's compilation
        // straddled the takeover, so it is NOT recorded as generated (its
        // output belongs to the new owner's timeline now), the second unit
        // is never compiled, and the result is marked as contended so the
        // caller retries later. The file the first compilation wrote is
        // left in place: the run no longer owns the directory, so it must
        // not clean up (the new owner may already have rewritten it).
        strictEqual(result.generated.length, 0);
        strictEqual(result.generated.includes(second), false);
        strictEqual(result.generated.includes(first), false);
        strictEqual(fs.existsSync(path.join(dir, "first.eifc")), true);
        strictEqual(fs.existsSync(path.join(dir, "second.eifc")), false);
        strictEqual(result.lockContended, true);
        // The outputs of the units this run did not reach were not examined:
        // the result reports none at all rather than an incomplete list of
        // the ones in use.
        strictEqual(result.outputsInUse, undefined);
    });

    it('kills a compiler whose generation lock is taken over mid-invocation', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A fake compiler that takes over the generation lock at the START
        // of its invocation and then lingers: the invocation's lock monitor
        // detects the takeover and kills the compiler instead of letting it
        // write to a directory owned by another process.
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "lingeringLockStealer.cmd" : "lingeringLockStealer.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nrd /s /q "%CD%\\.cpptools-module-generation.lock"\r\nmd "%CD%\\.cpptools-module-generation.lock"\r\necho 424242 9999999999999 > "%CD%\\.cpptools-module-generation.lock\\owner"\r\nping -n 20 127.0.0.1 >nul\r\necho fake > math.eifc\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nrm -rf "$PWD/.cpptools-module-generation.lock"\nmkdir -p "$PWD/.cpptools-module-generation.lock"\necho "424242 9999999999999" > "$PWD/.cpptools-module-generation.lock/owner"\nsleep 20\necho fake > math.eifc\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }
        const originalMonitorIntervalMs: number = compilerInvocationTimeouts.lockMonitorIntervalMs;
        compilerInvocationTimeouts.lockMonitorIntervalMs = 300;
        try {
            const result: ModuleFileGenerationResult = await generateModuleFiles(
                { compilerPath: scriptPath, extraArgs: [], cppStandard: undefined },
                [source], dir, () => {});
            // The invocation was killed (the lock was lost) and the run
            // aborted: nothing was generated and the compiler never got to
            // write its output.
            strictEqual(result.lockContended, true);
            strictEqual(result.generated.length, 0);
            strictEqual(result.outputsInUse, undefined);
            strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
        } finally {
            compilerInvocationTimeouts.lockMonitorIntervalMs = originalMonitorIntervalMs;
        }
    });

    it('does not overwrite metadata when the generation lock is taken over during an all-skip run', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: [], cppStandard: undefined };

        // First run builds math.eifc so the second run is an all-skip run.
        const initial: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(initial.generated, [source]);

        // Simulate another window taking over the lock and writing its own
        // metadata while this run is checking the cached unit (an all-skip
        // run never enters the compilation branch's lock checks).
        const otherWindowMetadata: string = JSON.stringify({
            units: {
                [path.join(dir, "other_window.cppm")]: {
                    file: "other_window.eifc",
                    compilerPath: compiler,
                    extraArgs: [],
                    dependencies: []
                }
            },
            failedSources: []
        });
        const originalReadFile: typeof fs.promises.readFile = fs.promises.readFile;
        let hijacked: boolean = false;
        (fs.promises as { readFile: typeof fs.promises.readFile }).readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
            const result = await originalReadFile.apply(fs.promises, args);
            if (!hijacked && String(args[0]) === source && fs.existsSync(lockPath)) {
                hijacked = true;
                fs.writeFileSync(path.join(lockPath, "owner"), "424242 9999999999999");
                fs.writeFileSync(metadataFile, otherWindowMetadata);
            }
            return result;
        }) as typeof fs.promises.readFile;
        try {
            const preempted: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
            strictEqual(hijacked, true, "expected the takeover hook to fire during cached-unit inspection");
            strictEqual(preempted.lockContended, true);
            strictEqual(preempted.generated.length, 0);
            strictEqual(preempted.outputsInUse, undefined);
            strictEqual(fs.readFileSync(metadataFile, "utf8"), otherWindowMetadata,
                "preempted all-skip run must not overwrite the new lock owner's metadata");
            strictEqual(fs.existsSync(lockPath), true, "preempted run must not release the new owner's lock");
        } finally {
            (fs.promises as { readFile: typeof fs.promises.readFile }).readFile = originalReadFile;
        }
    });

    it('does not remove an orphan or overwrite metadata when the generation lock is taken over before orphan cleanup', async () => {
        const dir: string = makeTempDir();
        const orphanSource: string = path.join(dir, "orphan.cppm");
        const keepSource: string = path.join(dir, "keep.cppm");
        const orphanModuleFile: string = path.join(dir, "orphan.eifc");
        const metadataFile: string = path.join(dir, ".cpptools-module-generation.json");
        const lockPath: string = path.join(dir, ".cpptools-module-generation.lock");
        fs.writeFileSync(orphanSource, "export module orphan;\n");
        fs.writeFileSync(keepSource, "export module keep;\n");
        const compiler: string = path.join(dir, process.platform === "win32" ? "twoUnitCompiler.cmd" : "twoUnitCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(compiler, `@echo off\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(compiler, `#!/bin/sh\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nexit 0\n`);
            fs.chmodSync(compiler, "755");
        }
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: [], cppStandard: undefined };
        strictEqual((await generateModuleFiles(options, [orphanSource, keepSource], dir, () => {})).generated.length, 2);
        fs.unlinkSync(orphanSource);

        // Take over the lock while keepSource is being scanned, right before
        // orphan cleanup would unlink orphan.eifc.
        const originalReadFile: typeof fs.promises.readFile = fs.promises.readFile;
        let hijacked: boolean = false;
        (fs.promises as { readFile: typeof fs.promises.readFile }).readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
            const result = await originalReadFile.apply(fs.promises, args);
            if (!hijacked && String(args[0]) === keepSource && fs.existsSync(lockPath)) {
                hijacked = true;
                fs.writeFileSync(path.join(lockPath, "owner"), "424242 9999999999999");
            }
            return result;
        }) as typeof fs.promises.readFile;
        const metadataBefore: string = fs.readFileSync(metadataFile, "utf8");
        try {
            const preempted: ModuleFileGenerationResult = await generateModuleFiles(options, [keepSource], dir, () => {});
            strictEqual(hijacked, true);
            strictEqual(preempted.lockContended, true);
            strictEqual(preempted.outputsInUse, undefined);
            strictEqual(preempted.removed.length, 0);
            strictEqual(fs.existsSync(orphanModuleFile), true, "preempted run must not unlink files after losing the lock");
            strictEqual(fs.readFileSync(metadataFile, "utf8"), metadataBefore);
            strictEqual(fs.existsSync(lockPath), true);
        } finally {
            (fs.promises as { readFile: typeof fs.promises.readFile }).readFile = originalReadFile;
        }
    });

    it('ignores metadata entries with unsafe file names', async () => {
        const base: string = makeTempDir();
        const targetDir: string = path.join(base, "a", "b");
        fs.mkdirSync(targetDir, { recursive: true });
        const source: string = path.join(makeTempDir(), "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(targetDir, "math");
        // A workspace-provided metadata entry whose "file" escapes the
        // module directory: it must be dropped, never used to remove files
        // outside the directory.
        const outsideFile: string = path.join(base, "important.txt");
        fs.writeFileSync(outsideFile, "important");
        fs.writeFileSync(path.join(targetDir, ".cpptools-module-generation.json"), JSON.stringify({
            units: {
                "C:\\nowhere\\ghost.cppm": { file: "../../important.txt", compilerPath: compiler, extraArgs: [], cppStandard: undefined, dependencies: [] }
            }
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], targetDir, () => {});
        // The file outside the module directory was not touched, and the
        // generation ran normally.
        strictEqual(fs.existsSync(outsideFile), true);
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.length, 1);
    });

    it('regenerates a unit whose recorded configuration differs from the current one', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // The unit's own record was produced with a different compiler
        // (e.g. preserved through another workspace's run in the shared
        // directory): it must be regenerated even when its module
        // interface file looks fresh.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(path.join(dir, "math.eifc"), "built with the old configuration");
        fs.writeFileSync(path.join(dir, ".cpptools-module-generation.json"), JSON.stringify({
            units: {
                [source]: { file: "math.eifc", compilerPath: "old/workspace/compiler", extraArgs: [], cppStandard: undefined, dependencies: [] }
            }
        }));

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result.generated.length, 1);
        strictEqual(result.failed.length, 0);
        // The record now reflects the current configuration.
        const metadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const metadata: { units: Record<string, { compilerPath: string }> } = JSON.parse(metadataContent);
        strictEqual(metadata.units[source]?.compilerPath, compiler);
    });

    it('regenerates cached outputs when the compiler executable is replaced at the same path', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: [], cppStandard: undefined };

        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated.length, 1);
        strictEqual((await generateModuleFiles(options, [source], dir, () => {})).skipped.length, 1);

        // Replace the compiler at the same path (even preserving its mtime):
        // the persisted compiler revision mismatches and invalidates the
        // cached .eifc.
        const statBefore: fs.Stats = fs.statSync(compiler);
        const originalScript: string = fs.readFileSync(compiler, "utf8");
        fs.writeFileSync(compiler, `${originalScript}\n${process.platform === "win32" ? "rem upgraded" : "# upgraded"}\n`);
        if (process.platform !== "win32") {
            fs.chmodSync(compiler, "755");
        }
        fs.utimesSync(compiler, statBefore.atime, statBefore.mtime);

        const afterUpgrade: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(afterUpgrade.generated, [source]);
        strictEqual(afterUpgrade.failed.length, 0);
        // Once rebuilt with the upgraded compiler, the next run skips again.
        const afterRebuild: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(afterRebuild.generated, []);
        deepStrictEqual(afterRebuild.skipped, [source]);
    });

    it('tracks relative partition imports against the compiler-adopted module name', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "cond.cppm");
        // Conditional module declaration: first candidate is "a", second is
        // "b", and the compiler selects "b". Both a-p.eifc and b-p.eifc
        // exist; editing b-p.eifc must invalidate "b".
        fs.writeFileSync(source, "#ifdef USE_B\nexport module b;\n#else\nexport module a;\n#endif\nexport import :p;\n");
        const partA: string = path.join(dir, "a-p.eifc");
        const partB: string = path.join(dir, "b-p.eifc");
        fs.writeFileSync(partA, "partition-a-v1");
        fs.writeFileSync(partB, "partition-b-v1");
        const compiler: string = writeFakeCompiler(dir, "b");
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs: ["-DUSE_B"], cppStandard: undefined };

        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(first.generated, [source]);
        // Unchanged: skipped.
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(second.generated, []);
        deepStrictEqual(second.skipped, [source]);
        // Dependency watcher scan covers b-p.eifc.
        const tracked: string[] = (await collectTrackedDependencies([source], dir)).dependencies;
        strictEqual(tracked.includes(partB), true);
        // Editing b-p.eifc (even preserving its timestamp) rebuilds b.
        const savedStat: fs.Stats = fs.statSync(partB);
        fs.writeFileSync(partB, "partition-b-v2");
        fs.utimesSync(partB, savedStat.atime, savedStat.mtime);
        const afterPartBEdit: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(afterPartBEdit.generated, [source]);
    });

    it('extracts module search directories and resolves imports in EDG search order', async () => {
        deepStrictEqual(
            extractModuleDirs(["--modules_directory", "/sdk/one", "-I/inc", "--modules_directory=/sdk/two"]),
            ["/sdk/one", "/sdk/two"]);

        const root: string = makeTempDir();
        const srcDir: string = path.join(root, "src");
        const sdkDir1: string = path.join(root, "sdk1");
        const sdkDir2: string = path.join(root, "sdk2");
        const targetDir: string = path.join(root, "out");
        fs.mkdirSync(srcDir);
        fs.mkdirSync(sdkDir1);
        fs.mkdirSync(sdkDir2);
        fs.mkdirSync(targetDir);

        const source: string = path.join(srcDir, "app.cppm");
        fs.writeFileSync(source, "export module app;\nimport vendor;\n");
        const srcVendor: string = path.join(srcDir, "vendor.eifc");
        const targetVendor: string = path.join(targetDir, "vendor.eifc");
        const sdk1Vendor: string = path.join(sdkDir1, "vendor.eifc");
        const sdk2Vendor: string = path.join(sdkDir2, "vendor.eifc");
        fs.writeFileSync(sdk2Vendor, "vendor-v1");

        const compiler: string = writeFakeCompiler(targetDir, "app");
        const extraArgs: string[] = ["--modules_directory", sdkDir1, `--modules_directory=${sdkDir2}`];
        const options: ModuleCompilerOptions = { compilerPath: compiler, extraArgs, cppStandard: undefined };

        const first: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(first.generated, [source]);

        // Unchanged vendor.eifc in sdkDir2: skipped.
        const second: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(second.generated, []);
        deepStrictEqual(second.skipped, [source]);

        // Watcher dependency scan tracks the resolved sdkDir2/vendor.eifc AND
        // the higher-priority candidate locations (the source directory, the
        // output directory as the compiler's working directory, and sdkDir1).
        const tracked: string[] = (await collectTrackedDependencies(
            [source], targetDir, { moduleDirs: extractModuleDirs(extraArgs) })).dependencies;
        strictEqual(tracked.includes(sdk2Vendor), true);
        strictEqual(tracked.includes(sdk1Vendor), true);
        strictEqual(tracked.includes(srcVendor), true);
        strictEqual(tracked.includes(targetVendor), true);

        // Replacing sdkDir2/vendor.eifc with different content (even
        // preserving its timestamp) invalidates app while it is the copy the
        // compilation consumes.
        const savedSdk2Stat: fs.Stats = fs.statSync(sdk2Vendor);
        fs.writeFileSync(sdk2Vendor, "vendor-v2");
        fs.utimesSync(sdk2Vendor, savedSdk2Stat.atime, savedSdk2Stat.mtime);
        const afterSdkEdit: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterSdkEdit.generated, [source]);

        // A vendor.eifc in the output directory shadows every configured
        // module directory: EDG prepends the compiler's working directory
        // (the output directory) to the module search path before the
        // --modules_directory entries (see init_module_search_path).
        fs.writeFileSync(targetVendor, "vendor-cwd");
        const afterCwdCopy: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterCwdCopy.generated, [source]);

        // Replacing the shadowed sdkDir2 copy no longer invalidates app: the
        // compilation consumes the output-directory copy.
        const savedSdk2Stat2: fs.Stats = fs.statSync(sdk2Vendor);
        fs.writeFileSync(sdk2Vendor, "vendor-shadowed");
        fs.utimesSync(sdk2Vendor, savedSdk2Stat2.atime, savedSdk2Stat2.mtime);
        const afterShadowedEdit: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterShadowedEdit.generated, []);
        deepStrictEqual(afterShadowedEdit.skipped, [source]);

        // Replacing the output-directory copy -- the one the compilation
        // consumes -- invalidates app, a timestamp-preserving replacement
        // included.
        const savedTargetStat: fs.Stats = fs.statSync(targetVendor);
        fs.writeFileSync(targetVendor, "vendor-cwd-v2");
        fs.utimesSync(targetVendor, savedTargetStat.atime, savedTargetStat.mtime);
        const afterCwdEdit: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterCwdEdit.generated, [source]);

        // A vendor.eifc next to the source file still takes the highest
        // priority: the directory of the file containing the import.
        fs.writeFileSync(srcVendor, "vendor-local");
        const afterLocalShadow: ModuleFileGenerationResult = await generateModuleFiles(options, [source], targetDir, () => {});
        deepStrictEqual(afterLocalShadow.generated, [source]);
    });

    it('treats a unit with future-dated inputs as current once its unchanged inputs were compiled successfully', async () => {
        // A clock-skewed source or dependency must not keep a unit stale
        // until the clock catches up: the output is known to have been
        // built from exactly the current inputs.
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        const header: string = path.join(dir, "api.h");
        fs.writeFileSync(header, "#define API 1\n");
        fs.writeFileSync(source, "export module math;\n#include \"api.h\"\n");
        const options: ModuleCompilerOptions = { compilerPath: writeFakeCompiler(dir, "math"), extraArgs: [], cppStandard: undefined };
        deepStrictEqual((await generateModuleFiles(options, [source], dir, () => {})).generated, [source]);

        // The source and its header get a modification time a day ahead.
        const future: Date = new Date(Date.now() + 24 * 3600 * 1000);
        fs.utimesSync(source, future, future);
        fs.utimesSync(header, future, future);
        // Without the record of the successful compilation only the
        // timestamps are known: they say stale.
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
        // The generation knows what its output was built from: the inputs
        // are unchanged, so the unit is current -- not regenerated on every
        // run.
        const current: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(current.generated, []);
        deepStrictEqual(current.skipped, [source]);

        // A real change to a future-dated dependency is still detected.
        fs.writeFileSync(header, "#define API 2\n");
        fs.utimesSync(header, future, future);
        const rebuilt: ModuleFileGenerationResult = await generateModuleFiles(options, [source], dir, () => {});
        deepStrictEqual(rebuilt.generated, [source]);
    });

    it('excludes own outputs from the watched dependencies when the search path uses a symbolic link spelling', async () => {
        const root: string = makeTempDir();
        const real: string = path.join(root, "real");
        const link: string = path.join(root, "link");
        fs.mkdirSync(real);
        fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
        // The output directory is configured through the LINK spelling (like
        // ${workspaceFolder} of a workspace opened through the link), while
        // the units are discovered -- and imports beside their sources
        // resolved -- through the REAL path. dep.eifc (the generator's own
        // output, resolved through the real spelling beside dep.cppm) must
        // not become a watched dependency: a per-file watcher on it would
        // feed every regeneration's own write back into the next run.
        const appSource: string = path.join(real, "app.cppm");
        const depSource: string = path.join(real, "dep.cppm");
        fs.writeFileSync(appSource, "export module app;\nimport dep;\n");
        fs.writeFileSync(depSource, "export module dep;\n");
        fs.writeFileSync(path.join(real, "dep.eifc"), "generated");

        const tracked: string[] = (await collectTrackedDependencies([appSource, depSource], link)).dependencies;
        strictEqual(tracked.some((dependency: string): boolean => dependency.toLowerCase().endsWith("dep.eifc")), false,
            "the generator's own output must not become a watched dependency, whatever spelling it is resolved in");

        // A user-supplied .eifc beside the sources -- not one of the units'
        // outputs -- is still watched in the real spelling it is resolved
        // in.
        const foreign: string = path.join(real, "foreign.eifc");
        fs.writeFileSync(foreign, "user-supplied");
        fs.writeFileSync(appSource, "export module app;\nimport dep;\nimport foreign;\n");
        const trackedWithForeign: string[] = (await collectTrackedDependencies([appSource, depSource], link)).dependencies;
        strictEqual(trackedWithForeign.includes(foreign), true);
        strictEqual(trackedWithForeign.some((dependency: string): boolean => dependency.toLowerCase().endsWith("dep.eifc")), false);
    });

    it('skips an unchanged failed unit on a post-stop startup run but still rebuilds if an external header changed', async () => {
        const dir: string = makeTempDir();
        const includeDir: string = makeTempDir();
        const header: string = path.join(includeDir, "ext.h");
        const source: string = path.join(dir, "math.cppm");
        const moduleFile: string = path.join(dir, "math.eifc");
        fs.writeFileSync(header, "#define BROKEN 1\n");
        fs.writeFileSync(source, "module;\n#include <ext.h>\nexport module math;\n");

        const goodCompiler: string = writeFakeCompiler(dir, "math");
        const baseOptions: ModuleCompilerOptions = { compilerPath: goodCompiler, extraArgs: ["-I", includeDir], cppStandard: undefined };
        deepStrictEqual((await generateModuleFiles(baseOptions, [source], dir, () => {})).generated, [source]);

        // Now compilation fails without modifying math.eifc (leaving the
        // previous output on disk).
        const failingCompiler: string = path.join(dir, process.platform === "win32" ? "failOnce.cmd" : "failOnce.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(failingCompiler, "@echo off\r\nexit /b 1\r\n");
        } else {
            fs.writeFileSync(failingCompiler, "#!/bin/sh\nexit 1\n");
            fs.chmodSync(failingCompiler, "755");
        }
        const failedOptions: ModuleCompilerOptions = { compilerPath: failingCompiler, extraArgs: ["-I", includeDir], cppStandard: undefined };
        const failedRun: ModuleFileGenerationResult = await generateModuleFiles(failedOptions, [source], dir, () => {});
        strictEqual(failedRun.failed.length, 1);
        strictEqual(fs.existsSync(moduleFile), true);

        // Post-stop startup run (assumeUnknownDependenciesUnchanged: true,
        // deferExistingOutputs: true) with nothing changed: skips the failed
        // unit instead of re-deferring math.eifc into an infinite restart
        // loop, while keeping it in failedSources.
        const postStopUnchanged: ModuleFileGenerationResult = await generateModuleFiles(
            { ...failedOptions, assumeUnknownDependenciesUnchanged: true, deferExistingOutputs: true },
            [source], dir, () => {});
        deepStrictEqual(postStopUnchanged.generated, []);
        deepStrictEqual(postStopUnchanged.outputsInUse, []);
        deepStrictEqual(postStopUnchanged.skipped, [source]);

        // Editing the external header invalidates the failed snapshot even
        // when assumeUnknownDependenciesUnchanged is true.
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(header, "#define BROKEN 0\n");
        const postStopChanged: ModuleFileGenerationResult = await generateModuleFiles(
            { ...failedOptions, assumeUnknownDependenciesUnchanged: true, deferExistingOutputs: true },
            [source], dir, () => {});
        deepStrictEqual(postStopChanged.outputsInUse, [moduleFile]);
    });

    it('compares the recorded standard through the front-end arguments it selects', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        const generate: (cppStandard: string | undefined) => Promise<ModuleFileGenerationResult> =
            (cppStandard: string | undefined): Promise<ModuleFileGenerationResult> =>
                generateModuleFiles({ compilerPath: compiler, extraArgs: [], cppStandard }, [source], dir, () => {});
        strictEqual((await generate("c++20")).generated.length, 1);
        // The standard setting changes, but it selects the same front-end
        // arguments (the front end's floor is C++20): nothing to rebuild.
        // Clearing the default standard afterwards must not rebuild every
        // unit for an unchanged compilation.
        strictEqual((await generate(undefined)).generated.length, 0);
        strictEqual((await generate("gnu++20")).generated.length, 0);
        // A standard that selects other front-end arguments rebuilds.
        strictEqual((await generate("c++23")).generated.length, 1);
        strictEqual((await generate(undefined)).generated.length, 1);
    });

    describe('dependency watcher planning', () => {
        // A world in which only the paths of the given set are directories.
        const plannerFor: (directories: string[]) => (watchedPath: string) => boolean =
            (directories: string[]): ((watchedPath: string) => boolean) =>
                (watchedPath: string): boolean => directories.includes(watchedPath);

        it('keeps the watchers whose path is still wanted, with the same kind', () => {
            const plan: { dispose: string[]; create: Map<string, boolean> } = planDependencyWatchers(
                new Set<string>(["/ws/include", "/ws/api.h"]),
                new Map<string, boolean>([["/ws/include", true], ["/ws/api.h", false]]),
                plannerFor(["/ws/include"]));
            strictEqual(plan.dispose.length, 0);
            strictEqual(plan.create.size, 0);
        });

        it('disposes the watchers of paths that are no longer wanted and creates the new ones', () => {
            const plan: { dispose: string[]; create: Map<string, boolean> } = planDependencyWatchers(
                new Set<string>(["/ws/api.h", "/ws/include"]),
                new Map<string, boolean>([["/ws/old.h", false]]),
                plannerFor(["/ws/include"]));
            strictEqual(plan.dispose.join("|"), "/ws/old.h");
            strictEqual(Array.from(plan.create, ([watchedPath, isDirectory]: [string, boolean]): string => `${watchedPath}=${isDirectory}`).join("|"), "/ws/api.h=false|/ws/include=true");
        });

        it('replaces the per-file watcher of a path that has become a directory', () => {
            // A configured include directory that did not exist when its
            // watcher was created was watched as a file. Now that a build
            // has created it, a recursive watcher must replace that watcher.
            const plan: { dispose: string[]; create: Map<string, boolean> } = planDependencyWatchers(
                new Set<string>(["/ws/include"]),
                new Map<string, boolean>([["/ws/include", false]]),
                plannerFor(["/ws/include"]));
            strictEqual(plan.dispose.join("|"), "/ws/include");
            strictEqual(Array.from(plan.create, ([watchedPath, isDirectory]: [string, boolean]): string => `${watchedPath}=${isDirectory}`).join("|"), "/ws/include=true");
        });

        it('replaces the recursive watcher of a path that is no longer a directory', () => {
            const plan: { dispose: string[]; create: Map<string, boolean> } = planDependencyWatchers(
                new Set<string>(["/ws/include"]),
                new Map<string, boolean>([["/ws/include", true]]),
                plannerFor([]));
            strictEqual(plan.dispose.join("|"), "/ws/include");
            strictEqual(Array.from(plan.create, ([watchedPath, isDirectory]: [string, boolean]): string => `${watchedPath}=${isDirectory}`).join("|"), "/ws/include=false");
        });
    });

    describe('planning the language server stop for outputs in use', () => {
        const retryMs: number = 1000;
        const lockedSince: (entries: [string, number][]) => Map<string, number> = (entries: [string, number][]): Map<string, number> => new Map<string, number>(entries);

        it('stops for an output that no stop attempt found locked', () => {
            deepStrictEqual(planOutputLockRetry(["a.eifc"], lockedSince([]), 0, retryMs), { stopFor: ["a.eifc"], waitFor: [], retryInMs: undefined });
        });

        it('holds the stop back for an output a stop attempt found locked, until its retry period has passed', () => {
            // The output was found locked with the language server stopped
            // 400 ms ago: another process holds it, a further stop would be
            // futile for another 600 ms.
            deepStrictEqual(
                planOutputLockRetry(["a.eifc"], lockedSince([["a.eifc", 5000]]), 5400, retryMs),
                { stopFor: [], waitFor: ["a.eifc"], retryInMs: 600 });
            // Once the retry period has passed, a stop is attempted again.
            deepStrictEqual(
                planOutputLockRetry(["a.eifc"], lockedSince([["a.eifc", 5000]]), 6000, retryMs),
                { stopFor: ["a.eifc"], waitFor: [], retryInMs: undefined });
        });

        it('stops for the outputs a stop can release, and waits for the others until the earliest retry', () => {
            deepStrictEqual(
                planOutputLockRetry(
                    ["held-1.eifc", "free.eifc", "held-2.eifc"],
                    lockedSince([["held-1.eifc", 5000], ["held-2.eifc", 5500], ["not-in-use-any-more.eifc", 1000]]),
                    5700, retryMs),
                { stopFor: ["free.eifc"], waitFor: ["held-1.eifc", "held-2.eifc"], retryInMs: 300 });
        });

        it('reports nothing to wait for without outputs in use', () => {
            deepStrictEqual(planOutputLockRetry([], lockedSince([["a.eifc", 5000]]), 0, retryMs), { stopFor: [], waitFor: [], retryInMs: undefined });
        });

        it('lengthens the retry period with each futile stop attempt, up to the maximum', () => {
            // A transient holder costs seconds; a persistent one costs
            // restarts that grow further apart instead of an endless cycle.
            strictEqual(externallyLockedOutputRetryMs(0), externalLockFirstRetryMs);
            strictEqual(externallyLockedOutputRetryMs(1), externalLockFirstRetryMs);
            strictEqual(externallyLockedOutputRetryMs(2), 2 * externalLockFirstRetryMs);
            strictEqual(externallyLockedOutputRetryMs(3), 4 * externalLockFirstRetryMs);
            strictEqual(externallyLockedOutputRetryMs(1000), externalLockMaxRetryMs);
            ok(externalLockFirstRetryMs < externalLockMaxRetryMs);
        });
    });

    it('regenerates a unit whose input contents changed despite stale-looking timestamps', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        const compiler: string = writeFakeCompiler(dir, "math");
        // A first generation records the unit's input fingerprint.
        const result1: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result1.generated.length, 1);
        // The source is edited, but its modification time is BACKDATED
        // (clock skew, or a copy that preserved an older timestamp): the
        // freshly written output is newer than the source, so the
        // timestamp checks alone consider the unit up to date.
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        const past: Date = new Date(Date.now() - 60000);
        fs.utimesSync(source, past, past);
        // The recorded input fingerprint detects the content change: the
        // stale output is regenerated instead of being reused.
        const result2: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(result2.generated.length, 1);
        strictEqual(result2.failed.length, 0);
    });

    it('retains the ownership record of a failed rebuild and later orphans its output', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "math.cppm");
        fs.writeFileSync(source, "export module math;\n");
        // A successful generation's output and record.
        const compiler: string = writeFakeCompiler(dir, "math");
        await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);

        // A failing rebuild: the previously generated output stays (it was
        // not written by this run), and its ownership record must be
        // RETAINED so a later orphan cleanup removes it when the source is
        // deleted (the failedSources list drives the retry in the
        // meantime).
        const failingCompiler: string = path.join(dir, process.platform === "win32" ? "failingCompiler.cmd" : "failingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(failingCompiler, `@echo off\r\nexit /b 1\r\n`);
        } else {
            fs.writeFileSync(failingCompiler, `#!/bin/sh\nexit 1\n`);
            fs.chmodSync(failingCompiler, "755");
        }
        await new Promise(r => setTimeout(r, 10));
        fs.writeFileSync(source, "export module math;\nexport int add(int a, int b);\n");
        const failedResult: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: failingCompiler, extraArgs: [], cppStandard: undefined },
            [source], dir, () => {});
        strictEqual(failedResult.failed.length, 1);
        // The output is still there and still owned.
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), true);
        const failedMetadataContent: string = fs.readFileSync(path.join(dir, ".cpptools-module-generation.json"), "utf8");
        const failedMetadata: { units: Record<string, { file: string }>; failedSources: string[] } = JSON.parse(failedMetadataContent);
        strictEqual(failedMetadata.units[source]?.file, "math.eifc");
        strictEqual(failedMetadata.failedSources.includes(source), true);

        // The source is deleted: the retained record makes the next run's
        // orphan cleanup remove the obsolete module interface file (it
        // would otherwise stay importable indefinitely).
        fs.unlinkSync(source);
        const orphanResult: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: compiler, extraArgs: [], cppStandard: undefined },
            [], dir, () => {});
        strictEqual(fs.existsSync(path.join(dir, "math.eifc")), false);
        strictEqual(orphanResult.removed.length, 1);
    });

    it('rebuilds a unit whose dependency identities changed after its compilation', async () => {
        const dir: string = makeTempDir();
        const appSource: string = path.join(dir, "app.cppm");
        const otherSource: string = path.join(dir, "other.cppm");
        const preferredDir: string = path.join(dir, "preferred");
        const fallbackDir: string = path.join(dir, "fallback");
        fs.mkdirSync(preferredDir);
        fs.mkdirSync(fallbackDir);
        fs.writeFileSync(appSource, "export module app;\n#include <values.h>\n");
        fs.writeFileSync(otherSource, "export module other;\n");
        fs.writeFileSync(path.join(preferredDir, "values.h"), "#define VALUE 1\n");
        fs.writeFileSync(path.join(fallbackDir, "values.h"), "#define VALUE 0\n");
        // A compiler that deletes the preferred header while compiling the
        // SECOND unit (after the first unit's compilation and input checks
        // completed): the first unit's dependency identities changed after
        // its successful compilation, so the subsequent re-check must
        // rebuild it against the identities it actually consumed.
        const stateFile: string = path.join(dir, ".compiler-state");
        const scriptPath: string = path.join(dir, process.platform === "win32" ? "headerDeletingCompiler.cmd" : "headerDeletingCompiler.sh");
        if (process.platform === "win32") {
            fs.writeFileSync(scriptPath, `@echo off\r\nset COUNTFILE=${stateFile}\r\nset COUNT=0\r\nif exist "%COUNTFILE%" set /p COUNT=<"%COUNTFILE%"\r\nset /a COUNT+=1\r\necho %COUNT% > "%COUNTFILE%"\r\nfor %%a in (%*) do (\r\n    if "%%~xa" == ".cppm" echo fake > "%%~na.eifc"\r\n)\r\nif %COUNT% EQU 2 del "${preferredDir}\\values.h"\r\nexit /b 0\r\n`);
        } else {
            fs.writeFileSync(scriptPath, `#!/bin/sh\nCOUNTFILE="${stateFile}"\nCOUNT=0\n[ -f "$COUNTFILE" ] && COUNT=$(cat "$COUNTFILE")\nCOUNT=$((COUNT + 1))\necho "$COUNT" > "$COUNTFILE"\nfor arg in "$@"; do\n    case "$arg" in\n        *.cppm) name=$(basename "$arg" .cppm); echo fake > "$name.eifc" ;;\n    esac\ndone\nif [ "$COUNT" -eq 2 ]; then rm "${preferredDir}/values.h"; fi\nexit 0\n`);
            fs.chmodSync(scriptPath, "755");
        }

        const result: ModuleFileGenerationResult = await generateModuleFiles(
            { compilerPath: scriptPath, extraArgs: ["-I", preferredDir, "-I", fallbackDir], cppStandard: undefined },
            [appSource, otherSource], dir, () => {});
        strictEqual(result.failed.length, 0);
        strictEqual(result.generated.includes(appSource), true);
        // app was compiled twice: once before the preferred header was
        // deleted, once after (its identities changed to the fallback).
        const invocations: number = parseInt(fs.readFileSync(stateFile, "utf8").trim(), 10);
        strictEqual(invocations, 3);
    });
});

describe('symbolic links on a path', () => {
    /** An lstat for a file system in which exactly the given paths are symbolic links, and under "/nowhere" nothing exists. */
    function lstatWithLinks(links: string[]): (resolvedPath: string) => fs.Stats {
        const nowhere: string = path.resolve("/nowhere");
        return (resolvedPath: string): fs.Stats => {
            if (resolvedPath === nowhere || resolvedPath.startsWith(`${nowhere}${path.sep}`)) {
                throw new Error("ENOENT");
            }
            return { isSymbolicLink: (): boolean => links.includes(resolvedPath) } as unknown as fs.Stats;
        };
    }

    it('finds the links a path goes through, nearest first', () => {
        // A header behind a link to a directory.
        const linked: string = path.resolve("/ws/linked");
        deepStrictEqual(symbolicLinksOnPath("/ws/linked/api.h", lstatWithLinks([linked])), [linked]);
        // A link of the file itself.
        const fileLink: string = path.resolve("/ws/api.inc");
        deepStrictEqual(symbolicLinksOnPath("/ws/api.inc", lstatWithLinks([fileLink])), [fileLink]);
        // Both, and a second link below the first.
        const nested: string = path.resolve("/ws/linked/nested");
        deepStrictEqual(symbolicLinksOnPath("/ws/linked/nested/api.h", lstatWithLinks([linked, nested])), [nested, linked]);
    });

    it('finds nothing where no component is a link, and nothing in a path that does not exist', () => {
        deepStrictEqual(symbolicLinksOnPath("/ws/api.h", lstatWithLinks([])), []);
        deepStrictEqual(symbolicLinksOnPath("/nowhere/api.h", lstatWithLinks([path.resolve("/ws/api.h")])), []);
    });
});

describe('process states from /proc/<pid>/stat', () => {
    it('reads the state and the process group whatever the command name holds', () => {
        deepStrictEqual(parseProcStat("1234 (node) S 1 1234 1234 0 -1 4194560 100 0 0 0"), { state: "S", processGroup: 1234 });
        deepStrictEqual(parseProcStat("42 (a (weird) name) Z 1 7 7 0 -1 0 0 0 0"), { state: "Z", processGroup: 7 });
        deepStrictEqual(parseProcStat("5 ((x)) ) R 1 0 5 0 -1 0 0 0 0"), { state: "R", processGroup: 0 });
    });

    it('takes what is not such a line for no process', () => {
        strictEqual(parseProcStat(""), undefined);
        strictEqual(parseProcStat("1234 node S 1 1234 1234"), undefined);
        strictEqual(parseProcStat("1234 (node) S 1 not-a-number 1234"), undefined);
    });
});

describe('the "%:" spelling of preprocessing directives', () => {
    // "%:" is the digraph spelling of "#": "%:include <vector>" is an
    // include. A directive not recognized as one would neither be tracked
    // nor marked unknown -- its header could change without the module being
    // regenerated.
    const track = async (dir: string, sourceText: string, headers: Record<string, string> = {}): Promise<TrackedDependencies> => {
        const source: string = path.join(dir, "unit.cppm");
        fs.writeFileSync(source, sourceText);
        for (const header of Object.keys(headers)) {
            fs.writeFileSync(path.join(dir, header), headers[header]);
        }
        return collectTrackedDependencies([source], dir, { includeDirs: [], preincludeFiles: [], moduleDirs: [] });
    };

    it('tracks the headers of "%:include" directives, whitespace included', async () => {
        const dir: string = makeTempDir();
        const tracked: TrackedDependencies = await track(dir, 'export module math;\n%:include "api.h"\n%: include "other.h"\n%:\tinclude "third.h"\n', { "api.h": "", "other.h": "", "third.h": "" });
        for (const header of ["api.h", "other.h", "third.h"]) {
            ok(tracked.dependencies.includes(path.join(dir, header)), `${header} should be tracked: ${JSON.stringify(tracked.dependencies)}`);
        }
        strictEqual(tracked.hasUnknownDependencies, false);
    });

    it('does not track an include inside an inactive "%:if 0" region', async () => {
        const tracked: TrackedDependencies = await track(makeTempDir(),
            'export module math;\n%:if 0\n%:include "off.h"\n%:endif\n%:ifndef FEATURE\n%:include "on.h"\n%:endif\n',
            { "off.h": "", "on.h": "" });
        ok(tracked.dependencies.some((dependency: string): boolean => dependency.endsWith("on.h")), `the include in the unknown conditional is an input: ${JSON.stringify(tracked.dependencies)}`);
        ok(!tracked.dependencies.some((dependency: string): boolean => dependency.endsWith("off.h")), `the include in the inactive region is not an input: ${JSON.stringify(tracked.dependencies)}`);
    });

    it('marks "%:include_next" and a macro "%:include" as unknown dependencies', async () => {
        strictEqual((await track(makeTempDir(), 'export module math;\n%:include_next <api.h>\n')).hasUnknownDependencies, true);
        strictEqual((await track(makeTempDir(), 'export module math;\n%:include API_HEADER\n')).hasUnknownDependencies, true);
    });

    it('is no directive with a space between "%" and ":"', async () => {
        const dir: string = makeTempDir();
        const tracked: TrackedDependencies = await track(dir, 'export module math;\n% :include "api.h"\n', { "api.h": "" });
        strictEqual(tracked.dependencies.includes(path.join(dir, "api.h")), false);
    });

    it('ignores a module declaration in a "%:define" body and in an inactive "%:if" region', () => {
        strictEqual(parseModuleFileName('%:define DECOY export module decoy;\n%:if 0\nexport module hidden;\n%:endif\nexport module real;'), "real");
    });
});

