/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { ok, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf8'));

function getPattern(name: string): any {
    const matcher = packageJson.contributes.problemMatchers.find((m: any) => m.name === name);
    ok(matcher, `problem matcher '${name}' not found`);
    return matcher.pattern;
}

describe('gcc problem matcher', () => {
    const pattern = getPattern('gcc');
    const match = (line: string) => new RegExp(pattern.regexp).exec(line);

    it('matches compiler diagnostics', () => {
        let m = match("main.cpp:5:3: error: 'x' was not declared in this scope");
        ok(m);
        strictEqual(m[pattern.file], 'main.cpp');
        strictEqual(m[pattern.line], '5');
        strictEqual(m[pattern.column], '3');
        strictEqual(m[pattern.severity], 'error');
        strictEqual(m[pattern.message], "'x' was not declared in this scope");

        m = match('C:\\work\\proj\\f.cpp:1:10: fatal error: foo.h: No such file or directory');
        ok(m);
        strictEqual(m[pattern.file], 'C:\\work\\proj\\f.cpp');
        strictEqual(m[pattern.line], '1');
        strictEqual(m[pattern.severity], 'error');
        strictEqual(m[pattern.message], 'foo.h: No such file or directory');
    });

    it('matches linker errors with file and line info (#10383)', () => {
        let m = match("/home/user/test/main.cpp:5: undefined reference to `external_func()'");
        ok(m, 'linker error line was not matched');
        strictEqual(m[pattern.file], '/home/user/test/main.cpp');
        strictEqual(m[pattern.line], '5');
        strictEqual(m[pattern.message], "undefined reference to `external_func()'");

        m = match("C:/work/proj/main.cpp:5:(.text+0xe): undefined reference to `external_func()'");
        ok(m);
        strictEqual(m[pattern.file], 'C:/work/proj/main.cpp');
        strictEqual(m[pattern.line], '5');
        strictEqual(m[pattern.message], "undefined reference to `external_func()'");

        m = match("C:/work/proj/c.c:3:(.text+0xe): undefined reference to `missing'");
        ok(m);
        strictEqual(m[pattern.file], 'C:/work/proj/c.c');
        strictEqual(m[pattern.line], '3');

        m = match("C:/work/proj/b.cpp:2: multiple definition of `f()'; C:\\Temp\\ccER8QDV.o:C:/work/proj/a.cpp:2: first defined here");
        ok(m);
        strictEqual(m[pattern.file], 'C:/work/proj/b.cpp');
        strictEqual(m[pattern.line], '2');
    });

    it('does not match other linker output or report a bogus file', () => {
        const lines = [
            'collect2.exe: error: ld returned 1 exit status',
            "int main()':",
            "In function 'int main()':",
            "e.cpp: In function 'int main()':",
            "C:/toolchain/bin/ld.exe: C:\\Temp\\ccsYLjWx.o: in function `main':",
            "C:/toolchain/bin/ld.exe: C:\\Temp\\ccpdvuRm.o:main.cpp:(.text+0xe): undefined reference to `external_func()'",
            "C:/toolchain/bin/ld.exe: C:\\Temp\\ccvkHa67.o:C:/work/proj/b.cpp:1: multiple definition of `shared'; C:\\Temp\\ccER8QDV.o:C:/work/proj/a.cpp:1: first defined here"
        ];
        for (const line of lines) {
            strictEqual(match(line), null, line);
        }
    });
});
