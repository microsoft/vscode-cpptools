/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as fs from 'fs';
import * as nls from 'vscode-nls';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

export interface Environment {
    name: string;
    value: string;
}

export class ParsedEnvironmentFile {
    public Env: Environment[];
    public Warning?: string;

    private constructor(env: Environment[], warning?: string) {
        this.Env = env;
        this.Warning = warning;
    }

    public static CreateFromFile(envFile: string, initialEnv?: Environment[], caseInsensitiveNames?: boolean): ParsedEnvironmentFile {
        const content: string = fs.readFileSync(envFile, "utf8");
        return this.CreateFromContent(content, envFile, initialEnv, caseInsensitiveNames);
    }

    /**
     * @param caseInsensitiveNames whether the debuggee treats environment names as
     * case-insensitive. It is not the same question as the platform this extension runs on: a
     * Windows host debugs Linux targets over a pipeTransport, and there HTTP_PROXY and
     * http_proxy are two different variables. Defaults to the host platform, which is right
     * for a local launch.
     */
    public static CreateFromContent(content: string, envFile: string, initialEnv?: Environment[], caseInsensitiveNames?: boolean): ParsedEnvironmentFile {
        const foldNames: boolean = caseInsensitiveNames ?? (process.platform === "win32");

        // Remove UTF-8 BOM if present
        if (content.charAt(0) === '\uFEFF') {
            content = content.substring(1);
        }

        const parseErrors: string[] = [];
        const env: Map<string, any> = new Map();

        if (initialEnv) {
            // Convert array to map to prevent duplicate keys being created.
            // If a duplicate key is found, replace it.
            initialEnv.forEach((e) => {
                env.set(e.name, e.value);
            });
        }

        content.split("\n").forEach(line => {
            // Split the line between key and value
            const r: RegExpMatchArray | null = line.match(/^\s*([\w\.\-]+)\s*=\s*(.*)?\s*$/);

            if (r) {
                const key: string = r[1];
                let value: string = r[2] ?? "";
                if ((value.length > 0) && (value.charAt(0) === '"') && (value.charAt(value.length - 1) === '"')) {
                    value = value.replace(/\\n/gm, "\n");
                }

                // A single-quoted value is literal, so the references inside it must not be
                // expanded. The quotes come off on the next line, so this has to be read here.
                // Whitespace outside the closing quote is not part of the value, and leaving it
                // in hid the quote from the check below.
                const trimmed: string = value.replace(/\s+$/, "");
                const singleQuoted: boolean = (trimmed.length > 1) && (trimmed.charAt(0) === "'") && (trimmed.charAt(trimmed.length - 1) === "'");
                if (singleQuoted) {
                    value = trimmed;
                }

                value = value.replace(/(^['"]|['"]$)/g, "");

                // Resolve ${VAR} references against the variables defined so far in the file,
                // then the process environment. A name we don't know is left as-is rather than
                // dropped, so ${workspaceFolder} and the other launch variables still resolve
                // from the debug configuration.
                //
                // This parser's output goes on to expandAllStrings (configurationProvider.expand),
                // which substitutes every ${...} it knows and warns about the rest, so a value has
                // to be written in a form that expansion leaves alone when it is meant to stay
                // literal. ${dollar} is that form: expansion skips it and collapses it to a plain
                // $ once it is done, so the debuggee is the only place that sees the raw text.
                //
                // A single-quoted value is protected as a whole, and that covers every ${ in it,
                // not just the dotenv-style names -- expansion also rewrites ${env:...} and runs
                // ${command:...}, both matched on anything up to the closing brace. A ${dollar}{...
                // typed inside the quotes is protected as well: expansion collapses one marker at
                // the end, so it comes out as typed instead of collapsing to ${USER}.
                if (singleQuoted) {
                    value = value.replace(/\$\{/g, "${dollar}{");
                } else {
                    value = ParsedEnvironmentFile.resolveReferences(value, (name: string) => ParsedEnvironmentFile.lookup(name, env, foldNames));
                }

                // When the names are case-insensitive, a file that defines PATH has to replace a
                // Path that came from the initial environment instead of sitting next to it: a
                // later ${Path} would otherwise read the old value.
                if (foldNames) {
                    const folded: string = key.toLowerCase();
                    for (const existing of [...env.keys()]) {
                        if (existing !== key && existing.toLowerCase() === folded) {
                            env.delete(existing);
                        }
                    }
                }
                env.set(key, value);
            } else {
                // Blank lines and lines starting with # are no parse errors
                const comments: RegExp = new RegExp(/^\s*(#|$)/);
                if (!comments.test(line)) {
                    parseErrors.push(line);
                }
            }
        });

        // show error message if single lines cannot get parsed
        let warning: string | undefined;
        if (parseErrors.length !== 0) {
            warning = localize("ignoring.lines.in.envfile", "Ignoring non-parsable lines in {0} {1}: ", "envFile", envFile);
            parseErrors.forEach(function (value, idx, array): void {
                warning += "\"" + value + "\"" + ((idx !== array.length - 1) ? ", " : ".");
            });
        }

        // Convert env map back to array.
        const arrayEnv: Environment[] = [];
        for (const key of env.keys()) {
            arrayEnv.push({name: key, value: env.get(key)});
        }

        return new ParsedEnvironmentFile(arrayEnv, warning);
    }

    /**
     * Resolve the references the file can actually answer, and leave the others untouched so
     * the launch expansion still sees them.
     *
     * A backslash is an ordinary character here, the way it is in dotenv: it separates path
     * segments and it never escapes a reference. tools\${env:USERNAME}\bin therefore keeps both
     * separators and expands, and a value that has to stay literal is written ${dollar}{VAR} or
     * as a whole single-quoted value. Guessing from the surrounding characters whether a
     * backslash was meant as a separator turned out to be unanswerable: .\${env:USERNAME}.log and
     * prefix\${USER}@example.org differ only by what follows the closing brace.
     */
    private static resolveReferences(value: string, known: (name: string) => string | undefined): string {
        const reference: RegExp = /\$\{([^}]*)\}/g;
        return value.replace(reference, (full: string, name: string) => {
            // ${dollar} belongs to the launch expansion, not to this file: it is how a literal
            // reference is written, so a file that defines a variable called dollar must not be
            // able to turn it into its own value.
            if (name === "dollar") {
                return full;
            }

            const resolved: string | undefined = /^[\w\.\-]+$/.test(name) ? known(name) : undefined;
            return resolved !== undefined ? resolved : full;
        });
    }

    /**
     * Environment variable names are case-insensitive on Windows, and the launch configuration
     * may have spelled the name differently than the reference does, so Path and PATH have to
     * find each other there. `foldNames` says whether the debuggee is one of those places.
     */
    private static lookup(name: string, env: Map<string, any>, foldNames: boolean): string | undefined {
        if (env.has(name)) {
            return env.get(name);
        }

        if (foldNames) {
            const folded: string = name.toLowerCase();
            for (const key of env.keys()) {
                if (key.toLowerCase() === folded) {
                    return env.get(key);
                }
            }
            for (const key of Object.keys(process.env)) {
                if (key.toLowerCase() === folded) {
                    return process.env[key];
                }
            }
            return undefined;
        }

        return process.env[name];
    }
}
