/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
import * as assert from 'assert';
import { Environment, ParsedEnvironmentFile } from '../../../../src/Debugger/ParsedEnvironmentFile';
import { expandString } from '../../../../src/expand';

// Because the environment variable is set as an array, the index does not matter.
function assertEnvironmentEqual(env: Environment[], name: string, value: string): void {
    let found: boolean = false;
    for (const e of env) {
        if (e.name === name) {
            assert(e.value === value, `Checking if ${e.value} == ${value}`);
            found = true;
            break;
        }
    }
    assert(found, `${name} was not found in env.`);
}

suite("ParsedEnvironmentFile", () => {
    test("Add single variable", () => {
        const content: string = `MyName=VALUE`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName", "VALUE");
    });

    test("Handle quoted values", () => {
        const content: string = `MyName="VALUE"`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName", "VALUE");
    });

    test("Handle BOM", () => {
        const content: string = "\uFEFFMyName=VALUE";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName", "VALUE");
    });

    test("Add multiple variables", () => {
        const content: string = `
MyName1=Value1
MyName2=Value2

`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName1", "Value1");
        assertEnvironmentEqual(result.Env, "MyName2", "Value2");
    });

    test("Update variable", () => {
        const content: string = `
MyName1=Value1
MyName2=Value2

`;
        const initialEnv: Environment[] = [];
        initialEnv.push({ name: "MyName1", value: "Value7" });
        initialEnv.push({ name: "ThisShouldNotChange", value: "StillHere" });

        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", initialEnv);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName1", "Value1");
        assertEnvironmentEqual(result.Env, "ThisShouldNotChange", "StillHere");
        assertEnvironmentEqual(result.Env, "MyName2", "Value2");
    });

    test("Handle comments", () => {
        const content: string = `# This is an environment file
MyName1=Value1
# This is a comment in the middle of the file
MyName2=Value2
`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MyName1", "Value1");
        assertEnvironmentEqual(result.Env, "MyName2", "Value2");
    });

    test("Handle invalid lines", () => {
        const content: string = `
This_Line_Is_Wrong
MyName1=Value1
MyName2=Value2

`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(result.Warning && result.Warning.startsWith("Ignoring non-parsable lines in envFile TestEnvFileName"), 'Checking if warning exists');
        assertEnvironmentEqual(result.Env, "MyName1", "Value1");
        assertEnvironmentEqual(result.Env, "MyName2", "Value2");
    });

    test("Resolve a reference to a variable defined earlier in the file", () => {
        const content: string = `USER=admin
EMAIL=\${USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "USER", "admin");
        assertEnvironmentEqual(result.Env, "EMAIL", "admin@example.org");
    });

    test("Resolve a reference from the initial environment", () => {
        const initialEnv: Environment[] = [{ name: "USER", value: "admin" }];
        const content: string = `EMAIL=\${USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", initialEnv);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "admin@example.org");
    });

    test("Leave an unknown reference untouched", () => {
        const content: string = `EMAIL=\${UNKNOWN_USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "${UNKNOWN_USER}@example.org");
    });

    test("Resolve a reference from the process environment", () => {
        const name: string = "CPPTOOLS_ENVFILE_INTERPOLATION_TEST";
        const previous: string | undefined = process.env[name];
        process.env[name] = "from-process";
        try {
            const content: string = `EMAIL=\${${name}}@example.org`;
            const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

            assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
            assertEnvironmentEqual(result.Env, "EMAIL", "from-process@example.org");
        } finally {
            if (previous === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = previous;
            }
        }
    });

    test("Protect a reference inside a single-quoted value from the launch expansion", () => {
        const content: string = `USER=admin\nEMAIL='\${USER}@example.org'`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        // ${dollar} is the one form expandAllStrings leaves alone, and it collapses to a plain $
        // when that expansion finishes (expand.ts), so the debuggee still receives the literal.
        assertEnvironmentEqual(result.Env, "EMAIL", "${dollar}{USER}@example.org");
    });

    test("Protect a marker typed by hand inside a single-quoted value", () => {
        // The quotes make the whole value text, so a ${dollar}{...} written inside them has to
        // reach the debuggee as written. It gets one marker of its own, and the collapse at the
        // end of the launch expansion removes exactly one.
        const content: string = `USER=admin\nVALUE='\${dollar}{USER}'`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "VALUE", "${dollar}{dollar}{USER}");
    });

    test("Treat a backslash in front of a reference as an ordinary character", () => {
        // A backslash separates path segments, it does not escape a reference. A value that has
        // to stay literal is written ${dollar}{...} or single-quoted instead.
        const content: string = `USER=admin\nEMAIL=\\\${USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "\\admin@example.org");
    });

    test("Protect a launch reference inside a single-quoted value", () => {
        // ${env:...} and ${command:...} are matched on anything up to the closing brace, so a
        // dotenv-style name filter would let them through and the launch expansion would
        // substitute (or run) them even though the value is single-quoted.
        const content: string = `HOME_DIR='\${env:HOME}'\nCMD='\${command:workbench.action.files.newUntitledFile}'`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "HOME_DIR", "${dollar}{env:HOME}");
        assertEnvironmentEqual(result.Env, "CMD", "${dollar}{command:workbench.action.files.newUntitledFile}");
    });

    test("Leave the backslash in front of a launch reference where it is", () => {
        const content: string = `HOME_DIR=\\\${env:HOME}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "HOME_DIR", "\\${env:HOME}");
    });

    test("Leave an unescaped launch reference bare for the expansion", () => {
        const content: string = `HOME_DIR=\${env:HOME}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "HOME_DIR", "${env:HOME}");
    });

    test("Leave a resolved reference bare, so the expansion can still see it", () => {
        const content: string = `USER=admin\nEMAIL=\${USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "admin@example.org");
    });

    test("Keep the separator before a reference in a Windows path", () => {
        // The backslash in front of ${ here separates path segments, it does not escape the
        // reference. Dropping it turned C:\Users\Alice\project into C:\Users${env:USERNAME}.
        const content: string = `USER_DIR=C:\\Users\\\${env:USERNAME}\\project`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "USER_DIR", "C:\\Users\\${env:USERNAME}\\project");
    });

    test("Keep the separator before a reference in a relative Windows path", () => {
        // Without a drive letter the value is still a path: .\ is a separator, and so is the one
        // before bin, so the backslash in front of the reference must survive.
        const reference: string = "${env:USERNAME}";
        const content: string = "BIN=.\\" + reference + "\\bin";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "BIN", ".\\" + reference + "\\bin");
    });

    test("Keep the separator before a reference further down a relative path", () => {
        // No drive letter and no .\ opener either: the separator before bin is what shows this
        // is a path, so the one before the reference separates segments as well.
        const reference: string = "${env:USERNAME}";
        const content: string = "BIN=tools\\" + reference + "\\bin";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "BIN", "tools\\" + reference + "\\bin");
    });

    test("Expand a reference that follows a backslash in the middle of a value", () => {
        // The regex\w has nothing to do with the reference, and the backslash in front of ${USER}
        // is a plain character, so the reference resolves and both backslashes stay.
        const reference: string = "${USER}";
        const content: string = "USER=admin\nMESSAGE=prefix\\" + reference + " regex\\w";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "MESSAGE", "prefix\\admin regex\\w");
    });

    test("Keep the separator where a path is built out of references", () => {
        // No drive letter and no separator after the reference: the one in front of it follows a
        // closed reference, so it separates, and both references stay for the launch expansion.
        const folder: string = "${workspaceFolder}";
        const user: string = "${env:USERNAME}";
        const content: string = "DIR=" + folder + "\\" + user;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "DIR", folder + "\\" + user);
    });

    test("Keep the separator in a relative path that ends at the reference", () => {
        // Nothing follows the reference, so only the component in front can tell: this is a path.
        const reference: string = "${env:USERNAME}";
        const content: string = "BIN=tools\\" + reference;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "BIN", "tools\\" + reference);
    });

    test("Replace a differently cased name the file defines on Windows", () => {
        // The initial environment can carry Path while the file writes PATH. On Windows those are
        // the same variable, so ${Path} afterwards has to see the file's value, not the old one.
        const content: string = "PATH=C:\\file\nCOPY=${Path}";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(
            content, "TestEnvFileName", [{ name: "Path", value: "C:\\initial" }]);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        const expected: string = process.platform === "win32" ? "C:\\file" : "C:\\initial";
        assertEnvironmentEqual(result.Env, "COPY", expected);
    });

    test("Keep two names that differ only by case for a target that is not Windows", () => {
        // A Windows host reaches a Linux target through a pipeTransport, and HTTP_PROXY and
        // http_proxy are two different variables there. Folding them would drop the first one.
        const content: string = "HTTP_PROXY=http://upper\nhttp_proxy=http://lower\nCOPY=${http_proxy}";
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(
            content, "TestEnvFileName", [], false);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "HTTP_PROXY", "http://upper");
        assertEnvironmentEqual(result.Env, "http_proxy", "http://lower");
        assertEnvironmentEqual(result.Env, "COPY", "http://lower");
    });

    test("Read the host environment as the host spells it when the target is not Windows", () => {
        // Copilot, 23/12: for a target that is not Windows the names in the file are matched
        // case-sensitively, but the fallback is the HOST environment, and a Windows host has
        // no case-sensitive view of it - one name, one entry. A lowercase reference the file
        // does not define therefore picks up the host's uppercase value on a Windows host,
        // and stays bare off Windows. That is the host's behaviour, not a casing rule this
        // code chooses, and it cannot be tightened from here: Windows keeps a single entry
        // per name, so there is nothing case-sensitive to match against.
        const upper: string = "CPPTOOLS_ENVFILE_HOST_CASE_TEST";
        const lower: string = upper.toLowerCase();
        const beforeUpper: string | undefined = process.env[upper];
        const beforeLower: string | undefined = process.env[lower];
        if (process.platform !== "win32") {
            delete process.env[lower];
        }
        process.env[upper] = "from-host";
        try {
            const content: string = `COPY=\${${lower}}`;
            const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(
                content, "TestEnvFileName", [], false);

            const expected: string = process.platform === "win32" ? "from-host" : "${" + lower + "}";
            assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
            assertEnvironmentEqual(result.Env, "COPY", expected);
        } finally {
            if (beforeUpper === undefined) {
                delete process.env[upper];
            } else {
                process.env[upper] = beforeUpper;
            }
            if (process.platform !== "win32") {
                if (beforeLower === undefined) {
                    delete process.env[lower];
                } else {
                    process.env[lower] = beforeLower;
                }
            }
        }
    });

    test("Match an initial environment name regardless of case on Windows", () => {
        // Path and PATH are the same variable on Windows, and the launch configuration may use
        // either spelling. The name is not in the process environment, so off Windows the
        // reference is left bare for the launch expansion instead of resolving to a host value.
        const content: string = `COPY=\${TEST_CASE_FOLDER}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(
            content, "TestEnvFileName", [{ name: "test_case_folder", value: "from-config" }]);

        const expected: string = process.platform === "win32" ? "from-config" : "${TEST_CASE_FOLDER}";
        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "COPY", expected);
    });

    test("Expand a reference inside ordinary text, backslash or not", () => {
        // The backslash no longer escapes in prose: the reference resolves and the character
        // stays where it was written.
        const content: string = `USER=admin\nEMAIL=prefix\\\${USER}@example.org`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "prefix\\admin@example.org");
    });

    test("Leave a lone escaped dollar alone", () => {
        // There is no reference here, so there is nothing to rewrite.
        const content: string = `VALUE=\\$USER}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "VALUE", "\\$USER}");
    });

    test("Protect a quoted value with trailing whitespace", () => {
        const content: string = `USER=admin\nEMAIL='\${USER}@example.org'   `;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "EMAIL", "${dollar}{USER}@example.org");
    });

    test("Expand a reference that a relative path ends with", () => {
        // Nothing follows the reference here, and the dot before the separator used to be read
        // as prose, which dropped the separator and stopped the expansion.
        const content: string = `USERNAME=Alice\nLOG=.\\\${USERNAME}.log\nDIR=\${workspaceFolder}\\\${USERNAME}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "LOG", ".\\Alice.log");
        assertEnvironmentEqual(result.Env, "DIR", "${workspaceFolder}\\Alice");
    });

    test("Expand a reference in a path whose component ends in punctuation or non-ASCII", () => {
        const content: string = `USERNAME=Alice\nBIN=tools-\\\${USERNAME}\\bin\nTOOLS=工具\\\${USERNAME}\\bin`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "BIN", "tools-\\Alice\\bin");
        assertEnvironmentEqual(result.Env, "TOOLS", "工具\\Alice\\bin");
    });

    test("Reserve ${dollar} for the launch expansion, whatever the file defines", () => {
        // dollar is how a literal reference is written here, so a variable that happens to have
        // that name must not swallow it -- the debuggee would receive USD{env:HOME} instead.
        const content: string = `dollar=USD\nLITERAL=\${dollar}{env:HOME}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "LITERAL", "${dollar}{env:HOME}");
    });

    test("Leave an inline ${dollar} literal as it is", () => {
        const content: string = `USER=admin\nLITERAL=\${dollar}{USER}`;
        const result: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);

        assert(!result.Warning, `Failed to assert that Warning was empty: ${result.Warning}`);
        assertEnvironmentEqual(result.Env, "LITERAL", "${dollar}{USER}");
    });

    test("Carry paths and both literal forms through the launch expansion", async () => {
        // The parser's output is not the end of the trip: configurationProvider runs
        // expandAllStrings over it before the debuggee sees anything. This walks the same pair of
        // steps, so a value that only looks right in the parser fails here.
        const name: string = "CPPTOOLS_ENVFILE_EXPAND_TEST";
        const previous: string | undefined = process.env[name];
        process.env[name] = "Alice";
        try {
            const content: string = [
                `BIN=tools\\\${env:${name}}\\bin`,
                `LOG=".\\\${env:${name}}.log"`,
                `SUFFIX=tools-\\\${env:${name}}\\bin`,
                `UNICODE=工具\\\${env:${name}}\\bin`,
                `LIT='\${env:${name}}'`,
                `INLINE=\${dollar}{env:${name}}`,
                `LIT_HAND='\${dollar}{env:${name}}'`
            ].join("\n");
            const parsed: ParsedEnvironmentFile = ParsedEnvironmentFile.CreateFromContent(content, "TestEnvFileName", []);
            assert(!parsed.Warning, `Failed to assert that Warning was empty: ${parsed.Warning}`);

            const expanded: { [key: string]: string } = {};
            for (const e of parsed.Env) {
                expanded[e.name] = await expandString(e.value, { vars: { workspaceFolder: "C:\\ws", workspaceFolderBasename: "ws" } });
            }

            assert.strictEqual(expanded["BIN"], "tools\\Alice\\bin");
            assert.strictEqual(expanded["LOG"], ".\\Alice.log");
            assert.strictEqual(expanded["SUFFIX"], "tools-\\Alice\\bin");
            assert.strictEqual(expanded["UNICODE"], "工具\\Alice\\bin");

            // Both literal forms come out of the expansion as the raw reference.
            const literal: string = "${env:" + name + "}";
            assert.strictEqual(expanded["LIT"], literal);
            assert.strictEqual(expanded["INLINE"], literal);

            // A marker typed by hand inside the quotes is text, not a marker: it has to survive
            // the collapse, so the debuggee gets what was written between the quotes.
            assert.strictEqual(expanded["LIT_HAND"], "${dollar}{env:" + name + "}");
        } finally {
            if (previous === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = previous;
            }
        }
    });
});
