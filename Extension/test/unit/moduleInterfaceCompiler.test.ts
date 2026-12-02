/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { strictEqual } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { getEdgStandardArgs, isModuleInterfaceFileName, moduleFileNeedsRegeneration, parseModuleName } from '../../src/LanguageServer/moduleInterfaceCompiler';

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
    });

    it('parses a module declaration with a partition', () => {
        strictEqual(parseModuleName("export module math:parts;\n"), "math-parts");
    });

    it('parses a dotted module name', () => {
        strictEqual(parseModuleName("export module std.io;\n"), "std.io");
    });

    it('finds the declaration after other declarations', () => {
        strictEqual(parseModuleName("#define X 1\n\nexport module geometry;\n"), "geometry");
    });

    it('returns undefined without a module declaration', () => {
        strictEqual(parseModuleName("int main() { return 0; }"), undefined);
        strictEqual(parseModuleName("module math; // implementation unit, not an interface"), undefined);
    });
});

describe('module compiler standard arguments', () => {
    it('maps the workspace C++ standard', () => {
        strictEqual(getEdgStandardArgs("c++20").join(" "), "--c++20");
        strictEqual(getEdgStandardArgs("c++23").join(" "), "--c++23");
        strictEqual(getEdgStandardArgs("c++26").join(" "), "--c++26");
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

    it('regenerates when the module name cannot be determined', async () => {
        const dir: string = makeTempDir();
        const source: string = path.join(dir, "empty.cppm");
        fs.writeFileSync(source, "\n");
        strictEqual(await moduleFileNeedsRegeneration(source, dir), true);
    });
});
