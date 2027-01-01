/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { createHash } from 'crypto';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { processTreeTimeouts, ProcessRoot, TrackedProcess, TreeQuery, WindowsProcessTree } from './processTree';
import { FileStamp, statFileStamp } from './watcherExclusions';

/**
 * The environment variable the EDG front end reads a module directory from
 * (the last one it looks imports up in, see collectLocalDependencies). The
 * extension names the language server's module search path with it (see
 * moduleSearchPath.ts); the compiler inherits whatever the extension host's
 * environment holds.
 */
export const moduleSearchPathEnvVar: string = "EDG_MODULES_PATH";

/**
 * Generation of module interface files (.eifc) for IntelliSense import
 * resolution, using the open-source EDG front end
 * (https://github.com/edgcpp/compiler).
 *
 * The IntelliSense engine can read .eifc module interface files in every
 * IntelliSense mode, but no mainstream compiler or build system produces them.
 * When the user configures "C_Cpp.intelliSenseModuleCompilerPath" with an EDG
 * front end command (an "eccp" from a build of the open-source EDG project),
 * the extension compiles the workspace's module interface units into a
 * directory on the module search path (see moduleSearchPath.ts), so that
 * `import` directives resolve without any manual per-module setup.
 *
 * See https://github.com/microsoft/vscode-cpptools/issues/6302.
 */

/**
 * File extensions that (by convention) hold module interface units. Only
 * the extensions the "eccp" driver accepts for module interface units are
 * listed (its suffix handling accepts .ixx/.cppm — in both letter cases —
 * and rejects other source file arguments): advertising .ccm here would
 * make those units fail generation instead of resolving. ".ccm" can be
 * added when the driver accepts it.
 */
export const moduleInterfaceExtensions: readonly string[] = ['.cppm', '.ixx', '.CPPM', '.IXX'];

/** Header file extensions watched for changes that affect module interfaces. */
export const headerFileExtensions: readonly string[] =
    ['.h', '.hpp', '.hh', '.hxx', '.h++', '.hp', '.inl', '.ipp', '.tcc', '.txx', '.tpp'];

/** The glob used to find module interface units in a workspace folder. */
export const moduleInterfaceGlob: string = '**/*{.cppm,.ixx,.CPPM,.IXX}';

/**
 * The glob used to find the header files watched for changes: a header
 * included by a module interface unit affects its module interface file, so
 * regeneration is scheduled when any of them changes. The dots are kept in
 * the brace alternatives (like moduleInterfaceGlob): without them the
 * pattern would also match arbitrary filenames merely ending in "h", "hp",
 * etc.
 */
export const headerFileGlob: string = `**/*{${headerFileExtensions.join(",")}}`;

/** Compiler invocation timeouts in milliseconds (overridable in tests). */
export const compilerInvocationTimeouts: { timeoutMs: number; killGraceMs: number; lockMonitorIntervalMs: number } = {
    /** Per-file compilation timeout. */
    timeoutMs: 30000,
    /** Grace period after a timed-out compilation is killed before settling. */
    killGraceMs: 2000,
    /**
     * How often a running compilation re-checks the generation lock
     * ownership: when the lock was taken over mid-invocation, the compiler
     * is killed promptly instead of running (and writing) to completion.
     */
    lockMonitorIntervalMs: 5000
};

/** Maximum recursion depth when collecting the dependencies of a unit. */
const maxDependencyDepth: number = 32;

export function isModuleInterfaceFileName(filePath: string): boolean {
    return moduleInterfaceExtensions.some(ext => filePath.toLowerCase().endsWith(ext));
}

/**
 * Strip C++ comments from the given source text so that lexical scanning
 * (e.g. for module declarations or #include directives) does not match
 * inside them. The scanning is literal-aware: comment delimiters inside
 * string, character, and raw string literals do not start or end comments
 * (e.g. a "/*" inside a string), and comments cannot contain the closing
 * quote of a literal. Comments and raw string bodies are blanked out,
 * preserving line breaks so line-anchored patterns still see the original
 * structure; ordinary string and character literals are kept (the include
 * directives need their quotes).
 */
function stripComments(source: string): string {
    let result: string = "";
    let i: number = 0;
    const n: number = source.length;
    while (i < n) {
        const c: string = source[i];
        // Raw string literals: R"delim( ... )delim". The prefix (encoding
        // prefixes, e.g. u8R") is copied as plain code before R. The raw
        // literal is MASKED (its body could otherwise be interpreted as
        // directives -- e.g. a "#if 0" line inside a multiline raw string
        // would remove subsequent real includes from the dependency scan,
        // or a "#include" line inside it would introduce a false one);
        // line breaks are preserved so the line structure is unchanged.
        if ((c === "R" || c === "r") && i + 1 < n && source[i + 1] === '"') {
            const delimiterStart: number = i + 2;
            const openParen: number = source.indexOf("(", delimiterStart);
            if (openParen !== -1) {
                const delimiter: string = source.substring(delimiterStart, openParen);
                if (/^[^ ()\\\t\v\f\n\r]{0,16}$/.test(delimiter)) {
                    const closing: string = `)${delimiter}"`;
                    const closeIndex: number = source.indexOf(closing, openParen + 1);
                    const end: number = closeIndex === -1 ? n : closeIndex + closing.length;
                    result += source.substring(i, end).replace(/[^\n]/g, " ");
                    i = end;
                    continue;
                }
            }
        }
        if (c === "'" && i > 0 && /[0-9A-Za-z_]/.test(source[i - 1])) {
            // A digit separator (C++14, e.g. 1'000), not a character
            // literal: it cannot start a literal.
            result += c;
            ++i;
            continue;
        }
        if (c === '"' || c === "'") {
            // Ordinary string or character literal: consume it verbatim,
            // including escape sequences, until the matching unescaped
            // quote, the end of the line, or the end of the file.
            const quote: string = c;
            let j: number = i + 1;
            while (j < n && source[j] !== quote && source[j] !== "\n") {
                j += source[j] === "\\" ? 2 : 1;
            }
            const end: number = Math.min(j + 1, n);
            result += source.substring(i, end);
            i = end;
            continue;
        }
        if (c === "/" && i + 1 < n) {
            if (source[i + 1] === "/") {
                // Line comment: blank it out, preserving the line break.
                let j: number = i;
                while (j < n && source[j] !== "\n") {
                    ++j;
                }
                result += " ".repeat(j - i);
                i = j;
                continue;
            }
            if (source[i + 1] === "*") {
                // Block comment: blank it out, preserving line breaks.
                let j: number = source.indexOf("*/", i + 2);
                j = j === -1 ? n : j + 2;
                result += source.substring(i, j).replace(/[^\n]/g, " ");
                i = j;
                continue;
            }
        }
        result += c;
        ++i;
    }
    return result;
}

/**
 * Apply C++ line splicing (translation phase 2): a backslash immediately
 * followed by a line break is removed, joining the physical lines into one
 * logical line -- before any lexical scanning, as the front end does it. A
 * directive or an import continued this way ("#include \<newline>"api.h"",
 * "import \<newline>dep;") is therefore scanned as the single line the
 * compiler sees. Raw string literals are left alone: inside them a
 * backslash-newline is part of the literal (the phases before tokenization
 * do not apply to raw literals). A backslash at the very end of the source
 * is not a splice.
 */
function spliceLines(source: string): string {
    // The fast path: no backslash-newline sequence at all.
    if (!source.includes("\\\n") && !source.includes("\\\r\n")) {
        return source;
    }
    let result: string = "";
    let i: number = 0;
    const n: number = source.length;
    while (i < n) {
        const c: string = source[i];
        // A raw string literal is copied verbatim (see stripComments for
        // the delimiter syntax).
        if ((c === "R" || c === "r") && i + 1 < n && source[i + 1] === '"') {
            const openParen: number = source.indexOf("(", i + 2);
            if (openParen !== -1) {
                const delimiter: string = source.substring(i + 2, openParen);
                if (/^[^ ()\\\t\v\f\n\r]{0,16}$/.test(delimiter)) {
                    const closing: string = `)${delimiter}"`;
                    const closeIndex: number = source.indexOf(closing, openParen + 1);
                    const end: number = closeIndex === -1 ? n : closeIndex + closing.length;
                    result += source.substring(i, end);
                    i = end;
                    continue;
                }
            }
        }
        if (c === "\\" && i + 1 < n) {
            if (source[i + 1] === "\n") {
                i += 2;
                continue;
            }
            if (source[i + 1] === "\r" && i + 2 < n && source[i + 2] === "\n") {
                i += 3;
                continue;
            }
        }
        result += c;
        ++i;
    }
    return result;
}

/**
 * Preprocessing directives at the start of a line. A directive begins with
 * "#" or with its digraph spelling "%:" (they are the same token to the
 * preprocessor: "%:include <vector>" is an include), with the whitespace
 * allowed before it and between it and the directive's name. A scanned
 * directive that is not recognized as one would be neither tracked nor
 * marked unknown: its header could change without the module being
 * regenerated, and an include inside an inactive "%:if 0" region would be
 * taken for an input.
 */
const directiveLinePattern: RegExp = /^\s*(?:#|%:)\s*(\w+)(.*)$/;
const preprocessorLineStartPattern: RegExp = /^\s*(?:#|%:)/;
const includePattern: RegExp = /^\s*(?:#|%:)\s*include\s*([<"])([^">]+)[">]/gm;
const includeNextPattern: RegExp = /^\s*(?:#|%:)\s*include_next\b[ \t]*(.*)$/gm;
const nonliteralIncludePattern: RegExp = /^\s*(?:#|%:)\s*include\s+([^\s<"]\S*)/gm;

/**
 * Strip string and character literals from the given source text so that
 * lexical scanning does not match inside them (e.g. an "export module
 * decoy;" example inside a documentation string).
 */
function stripStringLiterals(source: string): string {
    return source.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, "\"\"");
}

/**
 * Strip the contents of inactive preprocessor regions: lines inside a
 * known-inactive conditional branch are removed. Conditionals that cannot
 * be evaluated (unknown macros) are conservatively treated as active;
 * directives themselves are removed from the output (they cannot contain
 * declarations). The approximation handles nested conditionals and
 * #if/#elif/#else chains: whether a branch is active accounts for whether
 * an earlier branch of the same chain was already selected.
 */
function stripInactivePreprocessorRegions(source: string): string {
    const lines: string[] = source.split("\n");
    // Per open conditional, two tri-states: 1 = known active/taken, -1 =
    // known inactive/not taken, 0 = unknown (conservatively active). The
    // branch state describes the current branch; the taken state records
    // whether an earlier branch of the chain is known to have been
    // selected (the #else branch is active exactly when none was).
    const branchStates: number[] = [];
    const takenStates: number[] = [];
    const evaluateCondition: (condition: string) => number = (condition): number =>
        condition === "0" ? -1 : condition === "1" ? 1 : 0;
    const orTriState: (a: number, b: number) => number = (a, b): number => {
        if (a === 1 || b === 1) {
            return 1;
        }
        return a === -1 && b === -1 ? -1 : 0;
    };
    return lines.map((line: string) => {
        const directiveMatch: RegExpMatchArray | null = line.match(directiveLinePattern);
        if (directiveMatch) {
            const directive: string = directiveMatch[1];
            const condition: string = (directiveMatch[2] || "").trim();
            if (directive === "if" || directive === "ifdef" || directive === "ifndef") {
                const state: number = directive === "if" ? evaluateCondition(condition) : 0;
                branchStates.push(state);
                takenStates.push(state);
                return "";
            }
            if (directive === "else" || directive === "elif" || directive === "elifdef" || directive === "elifndef") {
                if (branchStates.length > 0) {
                    const taken: number = takenStates[takenStates.length - 1];
                    if (directive === "elif" || directive === "elifdef" || directive === "elifndef") {
                        // This branch is active only when no earlier branch
                        // of the chain was selected and its own condition
                        // holds. For #elifdef/#elifndef, whether the macro is
                        // defined is unknown (0), like #ifdef/#ifndef.
                        const evaluated: number = directive === "elif" ? evaluateCondition(condition) : 0;
                        branchStates[branchStates.length - 1] =
                            taken === 1 ? -1
                            : evaluated === -1 ? -1
                            : (evaluated === 1 && taken === -1) ? 1
                            : 0;
                        takenStates[takenStates.length - 1] = orTriState(taken, evaluated);
                    } else {
                        // The #else branch is active exactly when no earlier
                        // branch of the chain was selected.
                        branchStates[branchStates.length - 1] =
                            taken === 1 ? -1 : taken === -1 ? 1 : 0;
                    }
                }
                return "";
            }
            if (directive === "endif") {
                branchStates.pop();
                takenStates.pop();
                return "";
            }
            // Other directives (#include, #define, ...) are kept when
            // their region is active.
        }
        // A line is inactive when any open conditional is known inactive.
        return branchStates.some((state: number) => state === -1) ? "" : line;
    }).join("\n");
}

/**
 * The pattern of a universal-character-name: "\u00e9" or "\U0001F600",
 * the spelling a source may use for a character it cannot or does not want
 * to spell literally. In an identifier it denotes the character itself, so
 * "geom\u00e9trie" names the module "géométrie".
 */
const universalCharacterNamePattern: string = "\\\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})";

/**
 * The pattern of a C++ identifier: a starting character -- a letter, "_",
 * also one outside ASCII ("g\u00e9om\u00e9trie" is a module name) --, then
 * continuing ones (letters, digits, "_"). Any of them may be spelled as a
 * universal-character-name instead. ID_Start and ID_Continue approximate
 * the standard's XID properties; they differ in a handful of characters no
 * module is named with, and the compiler has the final say about a name
 * (a misprediction fails the output verification, it is not silently
 * accepted).
 */
const cppIdentifierPattern: string = `(?:[_\\p{ID_Start}]|${universalCharacterNamePattern})(?:[_\\p{ID_Continue}]|${universalCharacterNamePattern})*`;

/**
 * The pattern of a module name: an identifier, optionally followed by more
 * identifiers separated by "." or ":" (module partitions). Whitespace
 * around the separators is allowed ("export module math : parts;" and
 * "import std . io;" are valid) and is removed when the name is
 * normalized.
 */
const moduleNamePattern: string = `${cppIdentifierPattern}(?:\\s*[.:]\\s*${cppIdentifierPattern})*`;

/**
 * The optional attribute sequence a module declaration or an import may
 * end with, before its semicolon ("export module math [[vendor::tag]];",
 * "export import math [[using: vendor]];"): attributes in double brackets,
 * whose arguments may hold nested brackets. The pattern is not part of the
 * name; without it such a declaration was not recognized at all -- the unit
 * had no output name, and the import was no dependency.
 */
const attributeSequencePattern: string = "(?:\\s*\\[\\[(?:[^\\[\\]]|\\[\\[[^\\[\\]]*\\]\\])*\\]\\])*";

/** Whether a character may begin a C++ identifier (a letter or "_", also one outside ASCII). */
const identifierStartPattern: RegExp = /^[_\p{ID_Start}]$/u;

/** Whether a character may continue a C++ identifier (letters, digits, "_"). */
const identifierContinuePattern: RegExp = /^[_\p{ID_Continue}]$/u;

/**
 * The module name a declaration or an import spells, as the pattern
 * matched it: whitespace between the name's tokens (around the "." and ":"
 * separators) is removed, and the universal-character-name spellings are
 * decoded into the characters they denote -- both spellings of one
 * identifier are one module name, for its declaration, for its imports,
 * and for the module interface file it is looked up under.
 *
 * undefined when the spelling is not a valid name (see
 * isValidModuleNameSpelling): no file is ever named after it.
 */
function normalizedModuleName(matched: string): string | undefined {
    return isValidModuleNameSpelling(matched) ? decodeUniversalCharacterNames(matched.replace(/\s*([.:])\s*/g, "$1")) : undefined;
}

/**
 * Whether a module name, as the pattern matched it, is one the front end
 * would accept: every identifier in it is spelled of characters an
 * identifier may hold there. The pattern takes any universal-character-name
 * for such a character, and one may denote anything: "\u002e" is a period,
 * with which "..\u002fvictim" spells a path rather than a name, and
 * "\U00110000" denotes no character at all. The compiler rejects such a
 * declaration -- but only after the generator named files after it (the
 * output it stages, the module interface file it predicts outside the
 * output directory). An invalid spelling is no module declaration as far
 * as the generator is concerned: nothing is predicted, staged, moved, or
 * watched for it, and it does not stop the other units.
 */
function isValidModuleNameSpelling(matched: string): boolean {
    // The name's identifiers, between the "." and ":" separators.
    return matched.split(/\s*[.:]\s*/).every((identifier: string): boolean => isValidIdentifierSpelling(identifier));
}

/** Whether an identifier, as the pattern matched it, is spelled of characters valid at their positions. */
function isValidIdentifierSpelling(identifier: string): boolean {
    if (identifier === "") {
        return false;
    }
    let first: boolean = true;
    // Each character on its own, and each universal-character-name as the one character it denotes.
    for (const token of identifier.matchAll(/\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})|[\s\S]/gu)) {
        const character: string | undefined = token[0].startsWith("\\") ? decodedUniversalCharacterName(token[0]) : token[0];
        if (character === undefined || !(character === "_" || (first ? identifierStartPattern : identifierContinuePattern).test(character))) {
            return false;
        }
        first = false;
    }
    return true;
}

/**
 * The character a universal-character-name denotes, or undefined when it
 * denotes none: a value beyond the Unicode range, or a surrogate.
 */
function decodedUniversalCharacterName(spelling: string): string | undefined {
    const codePoint: number = parseInt(spelling.substring(spelling.charAt(1) === "u" ? 2 : 3), 16);
    return codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF) ? undefined : String.fromCodePoint(codePoint);
}

/**
 * Decode the universal-character-name spellings in the given text: each
 * denotes the character itself. One that denotes none is left as spelled
 * (the text is only ever a name that was validated).
 */
function decodeUniversalCharacterNames(text: string): string {
    return text.replace(/\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/g,
        (matched: string): string => decodedUniversalCharacterName(matched) ?? matched);
}

/**
 * The file-name spelling of a module name (see moduleFileSpelling), when
 * that is a PLAIN file name -- not empty, ".", or "..", and holding no path
 * separator --; else undefined. A module name of valid identifiers always
 * yields one; this is the guard before anything is named after it.
 */
function moduleFileNameOf(fullName: string): string | undefined {
    const spelling: string = moduleFileSpelling(fullName);
    return spelling !== "" && spelling !== "." && spelling !== ".." && !/[/\\\0]/.test(spelling) ? spelling : undefined;
}

/**
 * Blank out preprocessor logical lines: a directive line and its
 * line-continued continuations (e.g. a multi-line macro definition). Their
 * bodies can contain arbitrary tokens -- an unused
 * "#define EXAMPLE export module decoy;" would otherwise shadow the real
 * module declaration. Line breaks are preserved.
 */
function stripPreprocessorLogicalLines(source: string): string {
    const lines: string[] = source.split("\n");
    let inDirective: boolean = false;
    return lines.map((line: string): string => {
        const isDirective: boolean = inDirective || preprocessorLineStartPattern.test(line);
        // A directive continues onto the next line when it ends with a
        // backslash.
        inDirective = isDirective && /\\\s*$/.test(line);
        return isDirective ? "" : line;
    }).join("\n");
}

/**
 * The name of the module declared by the given module interface source, e.g.
 * "math" for "export module math;". Comments, string literals, inactive
 * preprocessor regions, and preprocessor directive bodies (including
 * continued macro definitions) are excluded so that decoy declarations
 * inside them do not shadow the real declaration (a decoy would make the
 * output verification expect the decoy's module file and reject a
 * successful compilation of the actual module). Whitespace around the
 * name's "." and ":" separators is allowed ("export module math :
 * parts;") and removed. Returns undefined when no module declaration is
 * found.
 */
export function parseModuleName(source: string): string | undefined {
    const code: string = stripPreprocessorLogicalLines(
        stripInactivePreprocessorRegions(stripStringLiterals(stripComments(spliceLines(source)))));
    for (const match of code.matchAll(new RegExp(`export\\s+module\\s+(${moduleNamePattern})${attributeSequencePattern}\\s*;`, "gu"))) {
        const name: string | undefined = normalizedModuleName(match[1]);
        if (name !== undefined) {
            return name;
        }
        // Not a valid name: no module declaration (see
        // isValidModuleNameSpelling). A later one counts.
    }
    return undefined;
}

/**
 * All module interface FILE names declared by the given module interface
 * source in potentially-active preprocessor regions, in order of
 * appearance, without duplicates -- in the file-name spelling
 * (partitions map to the "m-p" form, like parseModuleFileName). A source
 * with a single declaration yields one name; a source whose declaration is
 * conditional (`#ifdef A / export module x; / #else / export module y; /
 * #endif`) yields both -- the scanner cannot know which branch the
 * compiler's preprocessing configuration selects, so the actual output
 * name is resolved from what the compiler PRODUCES (see the output
 * adoption in generateModuleFiles) rather than by picking a candidate.
 */
export function parseModuleFileCandidates(source: string): string[] {
    const code: string = stripPreprocessorLogicalLines(
        stripInactivePreprocessorRegions(stripStringLiterals(stripComments(spliceLines(source)))));
    const candidates: string[] = [];
    for (const match of code.matchAll(new RegExp(`export\\s+module\\s+(${moduleNamePattern})${attributeSequencePattern}\\s*;`, "gu"))) {
        // An invalid spelling names no file (see isValidModuleNameSpelling).
        const name: string | undefined = normalizedModuleName(match[1]);
        const fileName: string | undefined = name === undefined ? undefined : moduleFileNameOf(name);
        if (fileName !== undefined && !candidates.includes(fileName)) {
            candidates.push(fileName);
        }
    }
    return candidates;
}

/**
 * The file-name spelling of a module name: module partitions ("m:p") map
 * to the "m-p" spelling the engine uses for their module interface files.
 */
function moduleFileSpelling(fullName: string): string {
    const colonIndex: number = fullName.indexOf(':');
    if (colonIndex > 0) {
        return `${fullName.substring(0, colonIndex)}-${fullName.substring(colonIndex + 1)}`;
    }
    return fullName;
}

/**
 * The name under which the engine looks up the module interface file of the
 * given module interface source. Module partitions ("export module m:p;")
 * map to the "m-p" spelling the engine uses for their module interface
 * files. Returns undefined when no module declaration is found.
 */
export function parseModuleFileName(source: string): string | undefined {
    const fullName: string | undefined = parseModuleName(source);
    return fullName === undefined ? undefined : moduleFileNameOf(fullName);
}

/**
 * The "--c++NN" arguments to pass to the front end, derived from the C++
 * standard of the workspace. Both the "c++" and "gnu++" spellings of the
 * setting are accepted (modules require C++20 or later).
 */
export function getEdgStandardArgs(cppStandard: string | undefined): string[] {
    switch (cppStandard) {
        case "c++23":
        case "gnu++23":
            return ["--c++23"];
        case "c++26":
        case "gnu++26":
            return ["--c++26"];
        default:
            // "c++20", "gnu++20", and anything older (modules require
            // C++20 or later, so the floor is C++20).
            return ["--c++20"];
    }
}

/**
 * Extract the include directories from front-end-compatible compiler
 * arguments: "--include_directory <dir>", "--sys_include <dir>", and the
 * short "-I<dir>" spelling (both the attached "-Idir" and the separate
 * "-I dir" forms).
 */
export function extractIncludeDirs(extraArgs: string[]): string[] {
    const dirs: string[] = [];
    for (let i = 0; i < extraArgs.length; ++i) {
        const arg: string = extraArgs[i];
        if ((arg === "--include_directory" || arg === "--sys_include" || arg === "-I") && i + 1 < extraArgs.length) {
            dirs.push(extraArgs[i + 1]);
        } else if (arg.startsWith("--include_directory=") || arg.startsWith("--sys_include=")) {
            dirs.push(arg.substring(arg.indexOf("=") + 1));
        } else if (arg.startsWith("-I") && arg.length > 2) {
            dirs.push(arg.substring(2));
        }
    }
    return dirs;
}

/**
 * Extract the forced include files from front-end-compatible compiler
 * arguments: "--preinclude <file>" and "--preinclude_macros <file>" (and
 * their "--preinclude=<file>" forms). These files are inputs of every
 * compilation.
 */
export function extractPreincludeFiles(extraArgs: string[]): string[] {
    const files: string[] = [];
    for (let i = 0; i < extraArgs.length; ++i) {
        const arg: string = extraArgs[i];
        if ((arg === "--preinclude" || arg === "--preinclude_macros") && i + 1 < extraArgs.length) {
            files.push(extraArgs[i + 1]);
        } else if (arg.startsWith("--preinclude=") || arg.startsWith("--preinclude_macros=")) {
            files.push(arg.substring(arg.indexOf("=") + 1));
        }
    }
    return files;
}

/**
 * Extract the module search directories from front-end-compatible compiler
 * arguments: "--modules_directory <dir>" and "--modules_directory=<dir>".
 */
export function extractModuleDirs(extraArgs: string[]): string[] {
    const dirs: string[] = [];
    for (let i = 0; i < extraArgs.length; ++i) {
        const arg: string = extraArgs[i];
        if (arg === "--modules_directory" && i + 1 < extraArgs.length) {
            dirs.push(extraArgs[i + 1]);
        } else if (arg.startsWith("--modules_directory=")) {
            dirs.push(arg.substring(arg.indexOf("=") + 1));
        }
    }
    return dirs;
}

/** Options controlling the dependency scan of module interface units. */
export interface ModuleDependencyScanOptions {
    /** Include directories, from "--include_directory", "--sys_include", and "-I" compiler arguments. */
    includeDirs?: string[];
    /** Forced include files, from "--preinclude" and "--preinclude_macros" compiler arguments. */
    preincludeFiles?: string[];
    /** Module search directories, from "--modules_directory" compiler arguments. */
    moduleDirs?: string[];
    /**
     * The content hashes of files by size and modification time, shared by
     * the units of a run (see implicitHeadersFingerprint): a system header
     * is an input of many of them.
     */
    hashCache?: Map<string, string>;
}

/** The result of collecting the tracked dependencies of a set of units. */
export interface TrackedDependencies {
    /**
     * The local dependency files whose changes make the units' module
     * interface files stale (see collectLocalDependencies): the resolved,
     * recursively included headers and forced include files, the watched
     * candidate paths (the higher-priority candidates of resolved includes
     * and the candidates of unresolved includes, so that a header
     * (re)appearing there triggers a regeneration -- e.g. a deleted and
     * restored preferred header), and the imported module interface files
     * that this set of units does not itself produce (user-supplied or
     * generated by another workspace sharing the directory). Imported
     * module interface files produced by the given units are not reported
     * (they are outputs, not inputs). Callers use this to watch
     * dependencies that their workspace watcher does not cover (e.g.
     * headers resolved through include directories outside the workspace,
     * or files with extensions the workspace watcher does not watch).
     */
    dependencies: string[];
    /**
     * Whether any unit's scan encountered dependencies whose actual
     * identity is unknowable (a macro include, an #include_next, or a
     * depth-limited scan): the underlying headers cannot be watched
     * individually, so callers conservatively watch the configured include
     * directories -- editing a header there must schedule a regeneration,
     * not only recompile at the next scheduled run.
     */
    hasUnknownDependencies: boolean;
}

export async function collectTrackedDependencies(interfaceFilePaths: string[], targetDir: string, scanOptions?: ModuleDependencyScanOptions): Promise<TrackedDependencies> {
    // The module interface files this set of units produces. Imported .eifc
    // dependencies that are NOT among them are inputs to watch: they can be
    // user-supplied or generated by another workspace sharing the
    // directory, and replacing them must trigger a regeneration (the
    // workspace watcher excludes .eifc). This generator's own outputs are
    // excluded (they are produced, not consumed, by the generation):
    // watching them would make every regeneration schedule another run (an
    // endless loop for a unit with a macro include, which recompiles on
    // every run).
    const metadata: ModuleGenerationMetadata | undefined = await readGenerationMetadata(targetDir);
    // Only the CONFIRMED outputs of the given units are the generator's own
    // (see getConfirmedOutputFileNames): an unused candidate of a
    // conditionally ambiguous declaration names a USER-SUPPLIED module
    // interface file when it exists in the output directory -- an input like
    // any other, which its importers must watch. The comparison uses
    // canonical keys (see canonicalArtifactKey): a workspace opened through
    // a symbolic link is known under two spellings -- the configured search
    // path keeps the link's spelling (that of the workspace folder and of
    // ${workspaceFolder}), while the units are discovered -- and their
    // imports beside the sources resolved -- through the real path.
    const ownOutputKeys: Set<string> = new Set<string>();
    for (const fileName of await getConfirmedOutputFileNames(interfaceFilePaths, targetDir, metadata)) {
        ownOutputKeys.add(canonicalArtifactKey(path.join(targetDir, fileName)));
    }
    const dependencies: Set<string> = new Set<string>();
    let hasUnknownDependencies: boolean = false;
    for (const interfaceFilePath of interfaceFilePaths) {
        const scan: LocalDependencyScan = await collectLocalDependencies(
            interfaceFilePath, targetDir, scanOptions?.includeDirs ?? [], scanOptions?.preincludeFiles ?? [], scanOptions?.moduleDirs ?? []);
        hasUnknownDependencies = hasUnknownDependencies || scan.hasUnknownDependencies;
        for (const dependency of scan.dependencies) {
            if (dependency.toLowerCase().endsWith(".eifc") && ownOutputKeys.has(canonicalArtifactKey(dependency))) {
                // This generator's own output: not an input to watch.
                continue;
            }
            // A user-supplied or other-workspace module interface file (or
            // one resolved from a configured module directory or beside the
            // sources): watch it so its replacement triggers a
            // regeneration.
            dependencies.add(dependency);
        }
        for (const candidate of scan.watchedCandidates) {
            if (candidate.toLowerCase().endsWith(".eifc") && ownOutputKeys.has(canonicalArtifactKey(candidate))) {
                continue;
            }
            dependencies.add(candidate);
        }
    }
    // The headers the compiler found through paths of its own (recorded at
    // the units' last successful generations, see
    // ModuleUnitGenerationRecord.implicitHeaders and
    // missingImplicitHeaders) are inputs like the resolved ones, and are
    // watched like them -- MISSING ones included. Such a header is outside
    // the workspace and every configured include directory: nothing else
    // reports its path. A missing one is what its unit was last compiled
    // without, or what makes the unit stale: when it returns, the compiler
    // may read it again, so the unit must be regenerated then. Dropping it
    // from the watched set on the deletion-triggered generation would leave
    // its return unreported, and the module stale or failed until an
    // unrelated edit.
    for (const interfaceFilePath of interfaceFilePaths) {
        const record: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
        // A unit whose last compilation FAILED keeps the record of its last
        // successful one; the implicit headers that attempt found are in the
        // failed record (see FailedUnitRecord.implicitHeaders), and are
        // inputs to watch all the same.
        const failedRecord: FailedUnitRecord | undefined = metadata?.failedUnitRecords?.[interfaceFilePath];
        for (const implicitHeader of [...record?.implicitHeaders ?? [], ...record?.missingImplicitHeaders ?? [], ...failedRecord?.implicitHeaders ?? [], ...failedRecord?.missingImplicitHeaders ?? []]) {
            dependencies.add(implicitHeader);
        }
    }
    return { dependencies: Array.from(dependencies), hasUnknownDependencies };
}

/**
 * The CONFIRMED output file names of the given units in the target
 * directory: the output recorded for a unit by its last successful
 * generation, and the single candidate a unit's declaration can produce
 * when it is unambiguous. The other candidates of a conditionally ambiguous
 * declaration are NOT confirmed: the compiler emits only one of them, so a
 * file named after an unused candidate in the output directory is a
 * user-supplied (or another workspace's) module interface file -- an input
 * like any other, which must not be mistaken for the generator's own write
 * when dependencies are watched or events are filtered. The generator's
 * transient writes of unconfirmed candidates are suppressed separately (see
 * ModuleFileGenerationResult.touchedOutputs).
 */
async function getConfirmedOutputFileNames(interfaceFilePaths: string[], targetDir: string,
    metadata?: ModuleGenerationMetadata): Promise<Set<string>> {
    const recorded: ModuleGenerationMetadata | undefined = metadata ?? await readGenerationMetadata(targetDir);
    const confirmed: Set<string> = new Set<string>();
    for (const interfaceFilePath of interfaceFilePaths) {
        const source: string = await fs.promises.readFile(interfaceFilePath, "utf8").catch(() => "");
        const candidates: string[] = parseModuleFileCandidates(source);
        if (candidates.length === 1) {
            confirmed.add(`${candidates[0]}.eifc`);
        }
        const recordedFile: string | undefined = recorded?.units?.[interfaceFilePath]?.file;
        if (recordedFile !== undefined) {
            confirmed.add(recordedFile);
        }
    }
    return confirmed;
}

/**
 * The module interface files this generator produces for the given units:
 * their confirmed outputs (see getConfirmedOutputFileNames). Callers use
 * the set to recognize (and ignore) the generator's own output events.
 */
export async function getOwnModuleOutputFiles(interfaceFilePaths: string[], targetDir: string): Promise<Set<string>> {
    const ownOutputs: Set<string> = new Set<string>();
    for (const fileName of await getConfirmedOutputFileNames(interfaceFilePaths, targetDir)) {
        ownOutputs.add(path.resolve(targetDir, fileName));
    }
    return ownOutputs;
}

/**
 * The by-products the module interface compiler leaves in its working
 * directory (the output directory) for a unit. They are named after the
 * SOURCE file -- unlike the module interface file, which is named after the
 * module: the intermediate file the front-end-only invocation keeps
 * (".int.c"), the template instantiation information (".ti"), and the object
 * file a driver that ignores the front-end-only request would still produce
 * (".o", ".obj"). None of them is an input of the generation or has a use
 * for IntelliSense: the generator removes the ones its invocations write
 * (see runGeneration), and the directory watchers do not treat them as
 * inputs.
 */
export const compilerByProductSuffixes: readonly string[] = [".int.c", ".ti", ".o", ".obj"];

/**
 * The by-products the module interface compiler may leave in the output
 * directory for the given module interface unit: one per by-product suffix,
 * named after the source file.
 */
export function getCompilerByProductFiles(interfaceFilePath: string, targetDir: string): string[] {
    const sourceBaseName: string = path.basename(interfaceFilePath, path.extname(interfaceFilePath));
    return compilerByProductSuffixes.map((suffix: string): string => path.resolve(targetDir, sourceBaseName + suffix));
}

/**
 * The key of a path in the generator's artifact set. Paths are compared with
 * the platform's native path semantics: VS Code reports file paths with a
 * lower-case drive letter on Windows (Uri.fsPath), while a configured search
 * path keeps the spelling of the setting -- an exact string comparison would
 * not recognize the generator's own outputs then, and a watched output
 * directory would feed them back into the generation.
 */
function artifactPathKey(filePath: string): string {
    const resolvedPath: string = path.resolve(filePath);
    return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

/**
 * The key under which the client remembers the module interface files a
 * generation touched in the output directory (see
 * ModuleFileGenerationResult.touchedOutputs): the real path, normalized
 * with the platform's native path semantics -- the same key an event's path
 * is reduced to when it is compared with them.
 */
export function moduleOutputEventKey(filePath: string): string {
    return artifactPathKey(realPathOf(filePath));
}

/**
 * The comparison key of a module interface file name (a ".eifc" base name)
 * with the file system's semantics (see isCaseInsensitiveDirectory): on a
 * case-insensitive file system, "Math.eifc" and "math.eifc" are the same
 * file although the module names differ, so the names are lower-cased; on a
 * case-sensitive one they are distinct files and unchanged. Every
 * comparison of module interface file names (duplicate detection, output
 * ownership, and orphan cleanup) uses these keys, so a case-insensitive
 * collision cannot slip through as two distinct outputs.
 */
function moduleFileNameKey(fileName: string, caseInsensitive: boolean): string {
    return caseInsensitive ? fileName.toLowerCase() : fileName;
}

/**
 * Whether the file system that holds the given directory treats file names
 * case-insensitively (Windows file systems and macOS's default HFS+/APFS
 * volumes do; Linux file systems and case-sensitive APFS volumes do not).
 *
 * Determined through an ENTRY of the directory, with the directory's own
 * path kept as it is: the entry is stat'ed again through a case-variant
 * spelling of its name, and on a case-insensitive file system both
 * spellings resolve to the same file (the same device and inode), while on
 * a case-sensitive one the variant either does not exist or denotes a
 * different file. Only the names INSIDE the directory are compared this
 * way, which is what matters for the module interface files: the case
 * sensitivity of the volume holding them. (The directory's whole path was
 * case-varied before, which tests every ancestor instead: a
 * case-insensitive volume mounted at "/mnt/modules" was reported as
 * case-sensitive because "/MNT" does not exist on the case-sensitive root
 * around it, and "Math.eifc" and "math.eifc" overwrote each other.)
 *
 * A directory that does not exist yet lies on the volume of its nearest
 * existing ancestor, which is asked instead. A directory (or ancestry)
 * with no entry whose name holds a letter to vary has nothing to compare:
 * the platform's default is assumed, as when nothing can be read.
 */
export async function isCaseInsensitiveDirectory(directory: string): Promise<boolean> {
    const platformDefault: boolean = process.platform === "win32" || process.platform === "darwin";
    let existing: string = path.resolve(directory);
    for (;;) {
        if (await fs.promises.stat(existing).then((stat: fs.Stats): boolean => stat.isDirectory()).catch((): boolean => false)) {
            break;
        }
        const parent: string = path.dirname(existing);
        if (parent === existing) {
            return platformDefault;
        }
        existing = parent;
    }
    const entries: string[] = await fs.promises.readdir(existing).catch((): string[] => []);
    for (const entry of entries) {
        const variant: string = entry === entry.toUpperCase() ? entry.toLowerCase() : entry.toUpperCase();
        if (variant === entry) {
            // No letter to vary.
            continue;
        }
        const entryStat: fs.Stats | undefined = await fs.promises.stat(path.join(existing, entry)).catch(() => undefined);
        const variantStat: fs.Stats | undefined = entryStat === undefined ? undefined : await fs.promises.stat(path.join(existing, variant)).catch(() => undefined);
        if (entryStat === undefined) {
            // Gone by now: another entry.
            continue;
        }
        return variantStat !== undefined && entryStat.dev === variantStat.dev && entryStat.ino === variantStat.ino;
    }
    return platformDefault;
}

/**
 * The canonical key of a path for comparing the generator's own outputs with
 * scanned dependencies: the real path -- symbolic links resolved, also
 * through the nearest existing directory of a file that does not exist (yet)
 * -- normalized with the platform's native path semantics (case-insensitive
 * on Windows). A workspace opened through a symbolic link is known under two
 * spellings: the configured search path keeps the link's spelling (that of
 * the workspace folder and of ${workspaceFolder}), while the module
 * interface units are discovered -- and their imports beside the sources
 * resolved -- through the real path. Comparing one spelling with the other
 * recognizes nothing.
 */
function canonicalArtifactKey(filePath: string): string {
    return artifactPathKey(realPathOf(filePath));
}

/**
 * The files in the output directory that belong to the generator for the
 * given units, as keys for isGeneratorArtifact: its module interface files
 * (see getOwnModuleOutputFiles) and the compiler by-products of each unit
 * (see getCompilerByProductFiles). The metadata and lock files are
 * recognized by name there.
 */
export async function getGeneratorArtifactFiles(interfaceFilePaths: string[], targetDir: string): Promise<Set<string>> {
    const artifactFiles: Set<string> = new Set<string>();
    for (const ownOutputFile of await getOwnModuleOutputFiles(interfaceFilePaths, targetDir)) {
        artifactFiles.add(artifactPathKey(ownOutputFile));
    }
    for (const interfaceFilePath of interfaceFilePaths) {
        for (const byProduct of getCompilerByProductFiles(interfaceFilePath, targetDir)) {
            artifactFiles.add(artifactPathKey(byProduct));
        }
    }
    return artifactFiles;
}

/**
 * How a set of dependency watchers must be brought in line with the wanted
 * set of watched paths. `existing` maps each currently watched path to
 * whether it is watched as a directory (recursively), and `isDirectoryPath`
 * tells whether a path is a directory now. An existing watcher is kept only
 * when its path is still wanted AND is watched with the right kind: an
 * entry that did not exist when its watcher was created is watched as a
 * FILE (a configured include directory that a build creates later, say) --
 * once the path has become a directory, a recursive watcher must replace
 * it, or the files that appear inside are never seen and the generated
 * modules go stale. Symmetrically, a recursive watcher whose path is no
 * longer a directory is replaced by a per-file one.
 *
 * Returns the paths whose watchers must be disposed, and the paths to
 * create a watcher for, with the kind to watch them with.
 */
export function planDependencyWatchers(wanted: ReadonlySet<string>, existing: ReadonlyMap<string, boolean>,
    isDirectoryPath: (watchedPath: string) => boolean): { dispose: string[]; create: Map<string, boolean> } {
    const dispose: string[] = [];
    const create: Map<string, boolean> = new Map<string, boolean>();
    const kinds: Map<string, boolean> = new Map<string, boolean>();
    for (const watchedPath of wanted) {
        kinds.set(watchedPath, isDirectoryPath(watchedPath));
    }
    for (const [watchedPath, existingIsDirectory] of existing) {
        if (!wanted.has(watchedPath) || kinds.get(watchedPath) !== existingIsDirectory) {
            dispose.push(watchedPath);
        }
    }
    for (const [watchedPath, isDirectory] of kinds) {
        if (!existing.has(watchedPath) || dispose.includes(watchedPath)) {
            create.set(watchedPath, isDirectory);
        }
    }
    return { dispose, create };
}

/**
 * The symbolic links a path goes through: the path itself when it is a
 * link, and each of its ancestors that is one -- nearest first. A
 * dependency or a unit reached through a link is watched at its REAL path
 * (see updateModuleFileDependencyWatchers), which reports the edits of the
 * file it leads to, not the link's replacement: pointed at another file, it
 * denotes different contents without any file it was watched at changing.
 * The links are therefore watched as entries of their own. A component that
 * does not exist (any more) is not a link.
 */
export function symbolicLinksOnPath(filePath: string,
    lstatSync: (resolvedPath: string) => fs.Stats = (resolvedPath: string): fs.Stats => fs.lstatSync(resolvedPath)): string[] {
    const links: string[] = [];
    let current: string = path.resolve(filePath);
    for (;;) {
        try {
            if (lstatSync(current).isSymbolicLink()) {
                links.push(current);
            }
        } catch {
            // Not there (any more), or not accessible: not a link to watch.
        }
        const parent: string = path.dirname(current);
        if (parent === current) {
            return links;
        }
        current = parent;
    }
}

/**
 * Whether the given path is one of the generator's own artifacts in the
 * target directory: a file from the given artifact set (a module interface
 * file the generator produces, or a compiler by-product of one of its
 * units), the generation metadata file, or anything inside a generation
 * lock directory (including its renamed takeover and release variants).
 * Callers exclude these from the events that schedule a regeneration, so
 * the generation's own writes cannot trigger another run; every other file
 * under the target directory (e.g. a compilation input such as a
 * macro-included header living there) still triggers one.
 */
export function isGeneratorArtifact(filePath: string, targetDir: string, generatorArtifactFiles: Set<string>): boolean {
    const resolvedPath: string = path.resolve(filePath);
    if (generatorArtifactFiles.has(artifactPathKey(filePath))) {
        return true;
    }
    const relativePath: string = path.relative(path.resolve(targetDir), resolvedPath);
    if (relativePath === "") {
        // The target directory itself (e.g. its creation by the first
        // generation).
        return true;
    }
    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        return false;
    }
    const segments: string[] = relativePath.split(path.sep);
    const firstSegment: string = segments[0];
    return firstSegment === metadataFileName
        || firstSegment.startsWith(generationLockDirName)
        || firstSegment.startsWith(moduleBackupPrefix)
        || firstSegment.startsWith(stagingDirPrefix);
}

/**
 * The real path of the given file path -- symbolic links resolved -- also
 * when the file does not exist any more (an event about a deleted file, or
 * about a file inside a deleted directory, like a generation lock that is
 * already gone when the event arrives): then the real path of its nearest
 * existing directory, joined with the rest of the path. Falls back to the
 * resolved path when no ancestor can be resolved.
 *
 * A workspace opened through a symbolic link is known under two spellings:
 * VS Code reports the files under the link with the link's spelling (that of
 * the workspace folder and of the configured search path), while the module
 * interface units are discovered -- and their directories watched -- through
 * the real path. Comparing one spelling with the other recognizes nothing.
 *
 * @param realpathSync Resolves an existing path to its real path; throws when
 * the path does not exist. The default is the file system's own resolution.
 */
export function realPathOf(filePath: string, realpathSync: (resolvedPath: string) => string = (resolvedPath: string): string => fs.realpathSync.native(resolvedPath)): string {
    let existing: string = path.resolve(filePath);
    const below: string[] = [];
    for (;;) {
        try {
            const realPath: string = realpathSync(existing);
            return below.length === 0 ? realPath : path.join(realPath, ...below.reverse());
        } catch {
            const parent: string = path.dirname(existing);
            if (parent === existing) {
                // Not even a root resolves: the path as given.
                return path.resolve(filePath);
            }
            below.push(path.basename(existing));
            existing = parent;
        }
    }
}

/**
 * A recorded input revision of a unit about to be compiled: the file's
 * mtime at the time of the snapshot (-1 when it does not exist).
 */
interface InputRevision {
    path: string;
    mtimeMs: number;
}

/**
 * A snapshot of a unit's input state before a compiler invocation: the
 * revisions to re-check after the invocation (so a change made while the
 * compiler runs is detected), the resolved dependency identities the
 * compiler is about to consume (retained as the identities of the
 * successful compilation: later resolution changes -- e.g. a preferred
 * header deleted in favor of a fallback while other units compile -- are
 * detected against them in subsequent checks and recorded in the
 * metadata), the input fingerprint (a content hash over the source and
 * the resolved inputs, recorded so staleness does not have to trust
 * modification times alone), and the set of unresolved includes (recorded
 * so a stable set -- system headers -- does not make the unit stale on
 * every run).
 */
interface InputSnapshot {
    /** The input revisions (source, dependencies, watched candidates). */
    revisions: InputRevision[];
    /** The resolved dependencies at snapshot time. */
    dependencies: string[];
    /** The input fingerprint at snapshot time. */
    fingerprint: string;
    /** The includes that were unresolved at snapshot time. */
    unresolvedIncludes: string[];
}

/** The SHA-1 hash of the given file content. */
function hashContent(content: string): string {
    return createHash("sha1").update(content).digest("hex");
}

/**
 * The comparison key of a set of unresolved include names (sorted and
 * joined): the staleness check compares the current set with the one
 * recorded at the last successful compilation.
 */
function unresolvedIncludeSetKey(unresolvedIncludes: string[]): string {
    return [...unresolvedIncludes].sort().join("\0");
}

/**
 * The identity (size, mtime, and content digest) of the module interface
 * file at the given path, or undefined when it does not exist.
 */
async function statOutputIdentity(moduleFile: string): Promise<OutputIdentity | undefined> {
    const stat: fs.Stats | undefined = await fs.promises.stat(moduleFile).catch(() => undefined);
    if (stat === undefined) {
        return undefined;
    }
    const content: Buffer | undefined = await fs.promises.readFile(moduleFile).catch(() => undefined);
    return {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        digest: content === undefined ? "" : createHash("sha1").update(content).digest("hex")
    };
}

/**
 * Whether the given file's current identity matches the recorded one: the
 * stat fields first (cheap), then the content digest (a replacement with
 * the same size and a preserved mtime still mismatches).
 */
async function outputIdentityMatches(moduleFile: string, identity: OutputIdentity): Promise<boolean> {
    const stat: fs.Stats | undefined = await fs.promises.stat(moduleFile).catch(() => undefined);
    if (stat === undefined || stat.size !== identity.size || stat.mtimeMs !== identity.mtimeMs) {
        return false;
    }
    const content: Buffer | undefined = await fs.promises.readFile(moduleFile).catch(() => undefined);
    if (content === undefined) {
        return false;
    }
    return createHash("sha1").update(content).digest("hex") === identity.digest;
}

/**
 * Whether the given file was CREATED or CHANGED relative to the given
 * pre-invocation identity: a missing file that now exists, or a difference
 * in size, mtime, OR content digest (a timestamp-preserving rewrite of
 * same-sized content still counts as changed).
 */
async function outputFileChanged(moduleFile: string, identityBefore: OutputIdentity | undefined): Promise<boolean> {
    const identityNow: OutputIdentity | undefined = await statOutputIdentity(moduleFile);
    if (identityNow === undefined) {
        return false;
    }
    return identityBefore === undefined
        || identityNow.size !== identityBefore.size
        || identityNow.mtimeMs !== identityBefore.mtimeMs
        || identityNow.digest !== identityBefore.digest;
}

/**
 * The input fingerprint of a unit: a SHA-1 over the (path, content hash)
 * pairs of the source and its resolved, scanned inputs. Unlike modification
 * times, the fingerprint cannot be spoofed by clock skew or copied
 * timestamps, so a stale output whose mtime looks fresh is still detected
 * (the output was built from different input contents).
 */
function inputFingerprint(sourcePath: string, scan: LocalDependencyScan): string {
    const entries: string[] = [];
    const sourceHash: string | undefined = scan.contentHashes.get(sourcePath);
    if (sourceHash !== undefined) {
        entries.push(`${sourcePath}:${sourceHash}`);
    }
    for (const dependency of scan.dependencies) {
        const hash: string | undefined = scan.contentHashes.get(dependency);
        if (hash !== undefined) {
            entries.push(`${dependency}:${hash}`);
        }
    }
    entries.sort();
    return createHash("sha1").update(entries.join("\n")).digest("hex");
}

/**
 * The line markers of a preprocessed unit ("#line 12 "/sdk/inc/api.h"" or
 * "# 12 "/sdk/inc/api.h" 1 3"): the first group is the file the compiler
 * reads there, as the front end SPELLS it. A quote or a backslash in a file
 * name is escaped with a backslash ("C:\\sdk\\api.h"; on Linux a name may
 * hold both: "we\"ird\\.h") -- see write_file_name_to_text_buffer in the
 * front end's host_envir.c --, so the pattern accepts escaped characters,
 * and decodeFileNameEscapes turns the spelling back into the name. A
 * preprocess-only pass names every file it reads this way, headers it
 * found through paths of its own included.
 */
const preprocessedLineMarkerPattern: RegExp = /^[ \t]*#[ \t]*(?:line[ \t]+)?[0-9]+[ \t]+"((?:[^"\\\r\n]|\\.)+)"/gm;

/**
 * The file name a line marker spells, its escapes decoded. The front end
 * writes a quote or a backslash of a name preceded by a backslash, a
 * newline as "\n", and a character that does not print as three octal
 * digits, each naming one byte of the (UTF-8) name (see
 * write_file_name_to_text_buffer in the front end's host_envir.c). A
 * backslash that begins none of these is no escape of the front end's, and
 * stands for itself.
 */
function decodeFileNameEscapes(spelled: string): string {
    const bytes: number[] = [];
    let text: string = "";
    const takeText = (): void => {
        for (const byte of Buffer.from(text, "utf8")) {
            bytes.push(byte);
        }
        text = "";
    };
    for (let index: number = 0; index < spelled.length; ++index) {
        const character: string = spelled.charAt(index);
        if (character !== "\\") {
            text += character;
            continue;
        }
        const next: string = spelled.charAt(index + 1);
        const octal: RegExpMatchArray | null = spelled.substring(index + 1).match(/^[0-7]{3}/);
        if (next === '"' || next === "\\" || next === "n") {
            text += next === "n" ? "\n" : next;
            ++index;
        } else if (octal !== null) {
            takeText();
            bytes.push(parseInt(octal[0], 8));
            index += 3;
        } else {
            text += character;
        }
    }
    takeText();
    return Buffer.from(bytes).toString("utf8");
}

/**
 * Longer than any line one of the searched patterns begins (a line marker,
 * a module declaration): no path is that long, and no declaration either. A
 * partial line exceeding it is not waited for (see
 * invokeResolvedCompiler).
 */
const maxLineMarkerLength: number = 65536;

/** Whether the given path is a file that exists now. */
function isRegularFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/** The given list when it has entries, undefined otherwise: an empty one is left out of the metadata. */
function nonEmpty(list: readonly string[] | undefined): string[] | undefined {
    return list !== undefined && list.length > 0 ? [...list] : undefined;
}

/** The strings of a metadata field that is to be a list; undefined when it is no list. */
function stringList(value: unknown): string[] | undefined {
    return Array.isArray(value) ? (value as unknown[]).filter((item: unknown): boolean => typeof item === "string") as string[] : undefined;
}

/**
 * The files among the line markers of a unit's preprocessed output that
 * its scan did not resolve to, and that exist: the headers the compiler
 * found through paths of its own -- its built-in include directories, an
 * SDK's --, which the include names the scan could not resolve lead to.
 * They are inputs of the unit like its resolved dependencies, and are
 * fingerprinted and watched like them (see
 * ModuleUnitGenerationRecord.implicitHeaders): a compiler resolves them,
 * the scan cannot, and without them an edit to such a header left the
 * output stale on every later generation. A marker path relative to the
 * compiler's working directory is resolved against targetDir.
 */
function implicitHeadersOf(collected: readonly string[], interfaceFilePath: string, targetDir: string, scan: LocalDependencyScan): string[] {
    const resolved: Set<string> = new Set<string>(scan.dependencies.map((dependency: string): string => path.resolve(dependency)));
    const unit: string = path.resolve(interfaceFilePath);
    const headers: string[] = [];
    for (const marker of collected) {
        // The name as the front end spelled it, decoded.
        const file: string = path.resolve(targetDir, decodeFileNameEscapes(marker));
        if (file === unit || resolved.has(file) || headers.includes(file) || !isRegularFile(file)) {
            continue;
        }
        headers.push(file);
    }
    return headers;
}

/**
 * The fingerprint of a set of (header path, content hash) pairs: a SHA-1
 * over the sorted pairs ("" for none). How a unit's implicit headers enter
 * its recorded fingerprint (see implicitHeadersFingerprint and
 * implicitHeadersFingerprintConsumed).
 */
function implicitFingerprintOf(hashes: Iterable<readonly [string, string]>): string {
    const entries: string[] = [];
    for (const [header, hash] of hashes) {
        entries.push(`${header}:${hash}`);
    }
    entries.sort();
    return entries.length === 0 ? "" : createHash("sha1").update(entries.join("\n")).digest("hex");
}

/** The content hash of a file, read as it is now -- whatever its size and modification time say. undefined when it cannot be read. */
async function contentHashOfFile(filePath: string): Promise<string | undefined> {
    const content: Buffer | undefined = await fs.promises.readFile(filePath).catch((): undefined => undefined);
    return content === undefined ? undefined : createHash("sha1").update(content).digest("hex");
}

/** A file's content hash by its size and modification time, from the cache when that was seen before (see implicitHeadersFingerprint). undefined when it does not exist. */
async function contentHashCached(filePath: string, hashCache: Map<string, string>): Promise<string | undefined> {
    let stat: fs.Stats;
    try {
        stat = await fs.promises.stat(filePath);
    } catch {
        return undefined;
    }
    const stamp: string = `${stat.size}:${stat.mtimeMs}:`;
    const cached: string | undefined = hashCache.get(filePath);
    if (cached !== undefined && cached.startsWith(stamp)) {
        return cached.substring(stamp.length);
    }
    const hash: string | undefined = await contentHashOfFile(filePath);
    if (hash === undefined) {
        return undefined;
    }
    if (hashCache.size > 5000) {
        hashCache.clear();
    }
    hashCache.set(filePath, `${stamp}${hash}`);
    return hash;
}

/**
 * The fingerprint of a unit's implicit headers: their content hashes, read
 * now -- from the cache (path -> "size:mtimeMs:hash") when a file's size
 * and modification time were seen before: the same system header is an
 * input of many units. undefined when one of them does not exist (any
 * more): the output was built from a file that is gone.
 */
async function implicitHeadersFingerprint(implicitHeaders: readonly string[], hashCache: Map<string, string>): Promise<string | undefined> {
    const entries: [string, string][] = [];
    for (const header of implicitHeaders) {
        const hash: string | undefined = await contentHashCached(header, hashCache);
        if (hash === undefined) {
            return undefined;
        }
        entries.push([header, hash]);
    }
    return implicitFingerprintOf(entries);
}

/**
 * The fingerprint of a unit's implicit headers as a compilation CONSUMED
 * them: for each header the compilation read before the compiler ran
 * (`consumed`, see implicitHashesConsumed in the generation), and only for
 * one it did not read the content as it is now. Hashing after the
 * compilation instead recorded whatever a replacement left behind: a
 * header swapped after the compiler read it, preserving its size and
 * modification time, passed the revision check and its contents were
 * recorded as what the output was built from -- the old output appeared
 * current ever after.
 */
async function implicitHeadersFingerprintConsumed(implicitHeaders: readonly string[], consumed: ReadonlyMap<string, string | undefined>,
    hashCache: Map<string, string>): Promise<string | undefined> {
    const entries: [string, string][] = [];
    for (const header of implicitHeaders) {
        const hash: string | undefined = consumed.has(header) ? consumed.get(header) : await contentHashCached(header, hashCache);
        if (hash === undefined) {
            return undefined;
        }
        entries.push([header, hash]);
    }
    return implicitFingerprintOf(entries);
}

/**
 * Whether any of the given implicit headers has other contents now than
 * the given hashes -- read anew, whatever its size and modification time
 * say: a replacement preserving both passes the revision check, which
 * compares modification times.
 */
async function implicitHeadersReplaced(consumed: ReadonlyMap<string, string | undefined>): Promise<boolean> {
    for (const [header, hash] of consumed) {
        if (await contentHashOfFile(header) !== hash) {
            return true;
        }
    }
    return false;
}

/** A unit's input fingerprint, extended by the fingerprint of its implicit headers (see implicitHeadersFingerprint). */
function fingerprintWithImplicitHeaders(fingerprint: string, implicitHeadersFingerprint: string): string {
    return implicitHeadersFingerprint === "" ? fingerprint : createHash("sha1").update(fingerprint).update("\0").update(implicitHeadersFingerprint).digest("hex");
}

/**
 * The implicit headers a unit's record names after a successful
 * compilation of it (see ModuleUnitGenerationRecord.implicitHeaders and
 * missingImplicitHeaders). `answer`: what the preprocess-only pass reported
 * (null: no answer); `previousImplicit` and `previousMissing`: the lists
 * recorded so far.
 *
 * A header is an input while the compiler reads it. One it read before,
 * and that is MISSING now, it could not read: its unit was compiled
 * without it, and it is recorded among the missing headers -- still
 * tracked (watched, polled), so that its return is noticed and makes the
 * unit stale, while its absence alone does not. Nothing else reports such
 * a path (it is outside the workspace and every configured include
 * directory): a record that dropped it would leave its return unreported.
 * A header that exists but was not read (the compiler's answer leaves it
 * out) is no input, and is not recorded any more. Without an answer the
 * headers recorded so far stand: they were inputs when the compiler could
 * last say, so they stay fingerprinted and watched.
 */
function recordedImplicitHeaders(answer: string[] | null, previousImplicit: readonly string[] | null | undefined, previousMissing: readonly string[] | undefined,
    exists: (header: string) => boolean = isRegularFile): { implicitHeaders: string[] | null; missingImplicitHeaders: string[] } {
    const implicitHeaders: string[] | null = answer !== null ? [...answer] : previousImplicit ? [] : null;
    const recorded: Set<string> = new Set<string>(implicitHeaders ?? []);
    const missingImplicitHeaders: string[] = [];
    for (const header of [...previousImplicit ?? [], ...previousMissing ?? []]) {
        if (recorded.has(header)) {
            continue;
        }
        if (!exists(header)) {
            missingImplicitHeaders.push(header);
        } else if (answer === null && implicitHeaders !== null) {
            // It exists, and the compiler did not say whether it read it:
            // an input, to be safe.
            implicitHeaders.push(header);
        }
        recorded.add(header);
    }
    return { implicitHeaders, missingImplicitHeaders };
}

/**
 * Snapshot the revisions of a unit's inputs (its source, its resolved
 * dependencies, and the watched candidates) before a compiler invocation,
 * so that a change made while the compiler runs can be detected: the
 * compiler may have read the old revision and written its result
 * afterwards, and the output's fresh timestamp would otherwise mask the
 * change.
 */
async function snapshotInputRevisions(interfaceFilePath: string, targetDir: string, scanOptions: ModuleDependencyScanOptions,
    owningModuleFileName?: string, unitScan?: LocalDependencyScan): Promise<InputSnapshot> {
    const mtimeOf: (filePath: string) => Promise<number> = async (filePath): Promise<number> => {
        const stat: fs.Stats | undefined = await fs.promises.stat(filePath).catch(() => undefined);
        return stat === undefined ? -1 : stat.mtimeMs;
    };
    const revisions: InputRevision[] = [{ path: interfaceFilePath, mtimeMs: await mtimeOf(interfaceFilePath) }];
    // The caller's scan of the unit, when it already made one for the same
    // module name (the generation does, before deciding on the compilation).
    const scan: LocalDependencyScan = unitScan ?? await collectLocalDependencies(
        interfaceFilePath, targetDir, scanOptions.includeDirs ?? [], scanOptions.preincludeFiles ?? [],
        scanOptions.moduleDirs ?? [], owningModuleFileName);
    for (const dependency of scan.dependencies) {
        revisions.push({ path: dependency, mtimeMs: await mtimeOf(dependency) });
    }
    for (const candidate of scan.watchedCandidates) {
        // The watched candidates do not exist at snapshot time (a resolved
        // include's higher-priority candidates and unresolved includes'
        // candidates): mtime -1.
        revisions.push({ path: candidate, mtimeMs: -1 });
    }
    return {
        revisions,
        dependencies: scan.dependencies,
        fingerprint: inputFingerprint(interfaceFilePath, scan),
        unresolvedIncludes: scan.unresolvedIncludes
    };
}

/** Whether any input revision changed since the snapshot (including existence changes). */
async function inputRevisionsChanged(revisions: InputRevision[]): Promise<boolean> {
    for (const revision of revisions) {
        const stat: fs.Stats | undefined = await fs.promises.stat(revision.path).catch(() => undefined);
        const mtimeMs: number = stat === undefined ? -1 : stat.mtimeMs;
        if (mtimeMs !== revision.mtimeMs) {
            return true;
        }
    }
    return false;
}

/**
 * The name of the lock directory that coordinates module interface file
 * generation across extension host processes: two VS Code windows can open
 * the same workspace (or configure the same module search directory) and
 * their in-process generation chains cannot see each other.
 */
const generationLockDirName: string = ".cpptools-module-generation.lock";

/** The file inside the lock directory identifying the holder ("pid time"). */
const generationLockOwnerFileName: string = "owner";

/** Generation lock timeouts (overridable in tests). */
export const generationLockTimeouts: { acquireMs: number; staleMs: number; pollMs: number; deadPidStaleMs: number } = {
    /** How long to wait for a lock held by another live process. */
    acquireMs: 60000,
    /** How long after the last heartbeat a held lock is abandoned (a crashed holder). */
    staleMs: 600000,
    /** The polling interval while waiting for a held lock. */
    pollMs: 250,
    /**
     * How stale a heartbeat must be before a dead process id alone is
     * trusted: `process.kill(pid, 0)` only sees the caller's PID namespace,
     * so a live holder in another container or on another host sharing the
     * directory (e.g. a network drive) can look dead. Its heartbeat is
     * fresh while it is generating, so requiring the heartbeat to age past
     * this bound (comfortably more than a compilation timeout plus the
     * per-invocation bookkeeping) keeps such a holder's lock safe.
     */
    deadPidStaleMs: 60000
};

/** The owner of a generation lock, as recorded in the owner file. */
interface GenerationLockOwner {
    /** The process id of the holder (-1 when unknown). */
    pid: number;
    /** The holder's acquisition time (from the owner file content). */
    acquiredAt: number;
    /** The time of the holder's last heartbeat (the owner file's mtime). */
    heartbeatTime: number;
}

/**
 * An ACQUIRED generation lock instance: the holder's identity is bound to
 * the specific acquisition (pid + acquisition time), so heartbeat updates
 * and the release only ever act on THIS instance -- a stale holder that
 * resumes after a takeover cannot overwrite a replacement owner's identity
 * or delete a replacement lock.
 */
interface GenerationLock {
    /** The lock directory path. */
    lockPath: string;
    /** The holder's process id. */
    pid: number;
    /** The acquisition time recorded in the owner file. */
    acquiredAt: number;
}

/**
 * Whether the process with the given id is alive: probing with signal 0
 * only checks liveness (ESRCH means the process is gone; EPERM means it
 * exists but cannot be signaled).
 */
function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

/**
 * Whether the given lock owner is abandoned: its last heartbeat is older
 * than the staleness threshold, or its holder's process id is dead AND the
 * heartbeat has aged past the dead-pid bound (the pid probe only sees the
 * caller's PID namespace: a live holder in another namespace sharing the
 * directory must not be taken over while its heartbeat is fresh).
 */
function isLockOwnerAbandoned(owner: GenerationLockOwner): boolean {
    const heartbeatAge: number = Date.now() - owner.heartbeatTime;
    return heartbeatAge > generationLockTimeouts.staleMs
        || (owner.pid !== -1 && !isProcessAlive(owner.pid) && heartbeatAge > generationLockTimeouts.deadPidStaleMs);
}

/** Whether the given owner is the given lock instance (pid and acquisition). */
function isLockInstanceOwner(owner: GenerationLockOwner | undefined, lock: GenerationLock): boolean {
    return owner !== undefined && owner.pid === lock.pid && owner.acquiredAt === lock.acquiredAt;
}

/**
 * Read the owner of a held lock: the pid and acquisition time come from the
 * owner file's content ("pid acquiredAt"), the heartbeat time is the owner
 * FILE's modification time (the heartbeat updates it without touching the
 * content). Falls back to the lock directory's mtime when the file is
 * missing or corrupt (e.g. the holder crashed before writing it; the pid is
 * then unknown). Returns undefined when the lock directory is gone.
 */
async function readGenerationLockOwner(lockPath: string): Promise<GenerationLockOwner | undefined> {
    try {
        const ownerFile: string = path.join(lockPath, generationLockOwnerFileName);
        const content: string = await fs.promises.readFile(ownerFile, "utf8");
        const parts: string[] = content.trim().split(" ");
        const pid: number = parseInt(parts[0], 10);
        const acquiredAt: number = parseInt(parts[1], 10);
        if (Number.isFinite(pid) && Number.isFinite(acquiredAt)) {
            const stat: fs.Stats = await fs.promises.stat(ownerFile);
            return { pid, acquiredAt, heartbeatTime: stat.mtimeMs };
        }
    } catch {
        // No owner file (or it is corrupt): fall back to the directory's
        // mtime.
    }
    const stat: fs.Stats | undefined = await fs.promises.stat(lockPath).catch(() => undefined);
    return stat === undefined ? undefined : { pid: -1, acquiredAt: -1, heartbeatTime: stat.mtimeMs };
}

/**
 * Refresh the heartbeat of the given ACQUIRED lock instance -- but only
 * while THIS instance still owns the lock: the ownership is verified
 * against the owner file's content (pid AND acquisition time), and the
 * refresh updates only the file's modification time, never its content. A
 * stale holder that resumes after a takeover therefore cannot overwrite a
 * replacement owner's identity: the worst a raced refresh can do is make
 * the replacement's lock look fresher (which only delays an abandonment
 * takeover -- the safe direction). Returns whether this instance still
 * owns the lock -- the caller aborts the generation when it was lost.
 */
async function writeGenerationLockHeartbeat(lock: GenerationLock): Promise<boolean> {
    const ownerFile: string = path.join(lock.lockPath, generationLockOwnerFileName);
    const content: string = await fs.promises.readFile(ownerFile, "utf8").catch(() => "");
    if (content.trim() !== `${lock.pid} ${lock.acquiredAt}`) {
        return false;
    }
    const now: Date = new Date();
    try {
        await fs.promises.utimes(ownerFile, now, now);
    } catch {
        // The lock directory (or the owner file) is gone: the lock was
        // taken over.
        return false;
    }
    return true;
}

/**
 * Acquire the generation lock of the target directory. The lock is a
 * directory created atomically (mkdir fails with EEXIST when it already
 * exists) with an owner file identifying the holder ("pid acquiredAt",
 * unique per acquisition); the holder refreshes the owner file's
 * modification time as the heartbeat. A lock whose holder is dead (probed
 * by process id, gated on an aged heartbeat) or whose heartbeat is older
 * than the staleness threshold is considered abandoned (a crashed
 * extension host cannot release it).
 *
 * An abandoned lock is taken over with an ownership-checked, atomic rename:
 * the lock directory is renamed away, the RENAMED directory's owner is
 * verified to still be the abandoned owner we observed (a concurrent
 * contender may have taken it over already and created a fresh lock, whose
 * rename is rolled back), and only then is the renamed directory removed.
 * Creation errors other than EEXIST (e.g. a read-only output directory)
 * skip the run instead of retrying forever. Returns the acquired lock
 * INSTANCE (the identity that heartbeat updates and the release are bound
 * to), or undefined when the lock cannot be acquired (the caller skips
 * the run and retries later: the other process's outputs serve it too).
 */
async function acquireGenerationLock(targetDir: string, log: (message: string) => void): Promise<GenerationLock | undefined> {
    const lockPath: string = path.join(targetDir, generationLockDirName);
    const deadline: number = Date.now() + generationLockTimeouts.acquireMs;
    for (;;) {
        try {
            await fs.promises.mkdir(lockPath);
        } catch (error) {
            const err: NodeJS.ErrnoException = error as NodeJS.ErrnoException;
            if (err.code !== "EEXIST") {
                // The lock cannot be created (e.g. the output directory is
                // read-only): skip the generation instead of retrying
                // forever.
                log(`module interface file generation skipped: the generation lock cannot be created (${err.code ?? err.message})`);
                return undefined;
            }
            let owner: GenerationLockOwner | undefined = await readGenerationLockOwner(lockPath);
            if (owner !== undefined && isLockOwnerAbandoned(owner)) {
                log("taking over an abandoned module interface file generation lock");
                // Re-verify right before the rename: the lock at the
                // canonical path must still be the abandoned one at the
                // moment it is moved (a concurrent contender may have taken
                // it over since the initial read -- shrinking the window to
                // the sub-millisecond read-to-rename gap).
                owner = await readGenerationLockOwner(lockPath);
            }
            if (owner !== undefined && isLockOwnerAbandoned(owner)) {
                // Rename the lock away atomically, then verify that the
                // renamed directory is still the abandoned lock we
                // observed: a concurrent contender may have taken it over
                // and created a fresh lock here. A mismatched rename (of
                // the fresh lock) is rolled back; if the rollback fails
                // because another contender already acquired the canonical
                // path, the renamed directory is left in place (never
                // deleted -- it is someone's lock) and the displaced
                // holder's lock-loss monitor aborts it within one
                // monitoring interval, so at most one generator continues.
                const renamedLockPath: string = `${lockPath}.stale.${process.pid}.${Date.now()}`;
                try {
                    await fs.promises.rename(lockPath, renamedLockPath);
                    const renamedOwner: GenerationLockOwner | undefined = await readGenerationLockOwner(renamedLockPath);
                    if (renamedOwner !== undefined && renamedOwner.pid === owner.pid && renamedOwner.acquiredAt === owner.acquiredAt) {
                        // The observed abandoned lock: it can be removed.
                        await fs.promises.rm(renamedLockPath, { recursive: true, force: true }).catch(() => undefined);
                    } else {
                        // The lock was replaced (a fresh lock): roll the
                        // rename back and leave the new lock alone.
                        await fs.promises.rename(renamedLockPath, lockPath).catch(() => undefined);
                    }
                } catch {
                    // Another contender took over, or the rename failed:
                    // fall through to the retry below.
                }
            }
            if (Date.now() >= deadline) {
                log(`module interface file generation skipped: waiting for the generation lock timed out (another VS Code window is generating into ${targetDir})`);
                return undefined;
            }
            await new Promise(resolve => setTimeout(resolve, generationLockTimeouts.pollMs));
            continue;
        }
        const acquiredAt: number = Date.now();
        await fs.promises.writeFile(path.join(lockPath, generationLockOwnerFileName), `${process.pid} ${acquiredAt}`, "utf8")
            .catch(() => undefined);
        return { lockPath, pid: process.pid, acquiredAt };
    }
}

/**
 * Release the given ACQUIRED lock instance -- but only when THIS instance
 * still owns the lock directory: the ownership is re-verified IMMEDIATELY
 * before the lock is renamed away (shrinking the window in which a
 * replacement could appear between the check and the rename to the
 * sub-millisecond read-to-rename gap), the RENAMED directory's owner is
 * verified to be this instance (a stale holder that lost a takeover
 * between its ownership check and the removal must not delete a
 * replacement lock), and only then is it removed. A mismatched rename (of
 * a replacement lock) is rolled back; if the rollback fails because
 * another contender already acquired the canonical path, the renamed
 * directory is left in place (never deleted -- it is someone's lock) and
 * the displaced holder's lock-loss monitor aborts it within one monitoring
 * interval, so at most one generator continues. Best effort.
 */
async function releaseGenerationLock(lock: GenerationLock): Promise<void> {
    let owner: GenerationLockOwner | undefined = await readGenerationLockOwner(lock.lockPath);
    if (!isLockInstanceOwner(owner, lock)) {
        return;
    }
    // Re-verify right before the rename: the lock at the canonical path
    // must still be ours at the moment it is moved.
    owner = await readGenerationLockOwner(lock.lockPath);
    if (!isLockInstanceOwner(owner, lock)) {
        return;
    }
    const renamedLockPath: string = `${lock.lockPath}.released.${lock.pid}.${Date.now()}`;
    try {
        await fs.promises.rename(lock.lockPath, renamedLockPath);
        const renamedOwner: GenerationLockOwner | undefined = await readGenerationLockOwner(renamedLockPath);
        if (isLockInstanceOwner(renamedOwner, lock)) {
            await fs.promises.rm(renamedLockPath, { recursive: true, force: true }).catch(() => undefined);
        } else {
            // The lock at the canonical path was replaced after our
            // ownership check: roll the rename back and leave the
            // replacement alone.
            await fs.promises.rename(renamedLockPath, lock.lockPath).catch(() => undefined);
        }
    } catch {
        // The lock directory is gone (already taken over): nothing to do.
    }
}

/** The local dependency scan of a module interface unit. */
interface LocalDependencyScan {
    /** The resolved, existing dependency files (headers and imported module interface files). */
    dependencies: string[];
    /**
     * The names of includes that could not be resolved (a system header not
     * on the configured include path, a missing header, or a macro
     * include). Their freshness cannot be established, so the staleness
     * check treats them conservatively.
     */
    unresolvedIncludes: string[];
    /**
     * The include names of the form "<name>" or '"name"' that resolved to
     * no file -- and the names of unresolved forced includes --, distinct
     * from the other unresolved includes: the compiler may still find them
     * through paths of its own (see implicitHeadersOf).
     */
    unresolvedNamedIncludes: string[];
    /**
     * The candidate paths to watch for includes: the unresolved includes'
     * candidates (where they would resolve if they existed), plus the
     * higher-priority candidates of resolved includes (a file appearing
     * there changes which file the include resolves to, e.g. a restored
     * preferred header). These paths never exist at scan time.
     */
    watchedCandidates: string[];
    /**
     * Whether the scan encountered dependencies whose ACTUAL identity is
     * unknowable: a macro include ("#include API_HEADER" -- its expansion
     * names headers that are invisible to the scanner) or a dependency
     * graph cut off by the depth limit. Unlike a stable set of unresolved
     * include NAMES (system headers), these must make the unit stale on
     * the first check of EVERY run: editing the macro's header schedules a
     * regeneration, and the conservative staleness is what makes it
     * actually recompile.
     */
    hasUnknownDependencies: boolean;
    /**
     * The SHA-1 content hash of each file read during the scan (the source
     * and the resolved, scanned headers and forced includes), and of the
     * imported module interface files: the basis of the input fingerprint,
     * which validates outputs against their actual inputs instead of
     * trusting modification times alone.
     */
    contentHashes: Map<string, string>;
}

/**
 * The local (workspace-visible) dependencies of a module interface unit that
 * affect its module interface file: the headers it includes (the quoted
 * form resolved relative to the including file first, then the configured
 * include directories; the angle-bracket form resolved only through the
 * include directories, per the include search order of the compiler), the
 * forced include files ("--preinclude"), and the module interface files of
 * the modules it imports. Relative include directories and forced include
 * files are resolved against targetDir, the working directory the compiler
 * is invoked with. Only files that exist are reported; includes inside
 * inactive preprocessor regions are not tracked, macro includes
 * ("#include API_HEADER") are conservatively reported as unresolved (their
 * actual dependencies are unknown), and dependencies that cannot be
 * resolved are conservatively handled by the staleness check.
 */
async function collectLocalDependencies(sourcePath: string, targetDir: string, includeDirs: string[], preincludeFiles: string[],
    moduleDirs: string[] = [], owningModuleFileName?: string): Promise<LocalDependencyScan> {
    const dependencies: string[] = [];
    const unresolvedIncludes: string[] = [];
    const unresolvedNamedIncludes: string[] = [];
    const watchedCandidates: string[] = [];
    const contentHashes: Map<string, string> = new Map<string, string>();
    let hasUnknownDependencies: boolean = false;
    const visited: Set<string> = new Set<string>();
    const thisSource: string = await fs.promises.readFile(sourcePath, "utf8").catch(() => "");
    // Primary module name(s) used to resolve relative partition imports
    // ("import :p;"). When the caller supplies the unit's predicted or
    // compiler-adopted module file name (e.g. "b" or "b-part"), resolve
    // against that primary module name; otherwise (e.g. for dependency
    // watching before compilation), conservatively track every candidate's
    // primary module name so a conditional branch's partition is watched too.
    const primaryOfModuleFileName: (fileName: string) => string = (fileName: string): string => {
        const dashIndex: number = fileName.indexOf("-");
        return dashIndex < 0 ? fileName : fileName.substring(0, dashIndex);
    };
    const owningModulePrimaries: string[] = [];
    if (owningModuleFileName !== undefined) {
        owningModulePrimaries.push(primaryOfModuleFileName(owningModuleFileName));
    } else {
        for (const candidate of parseModuleFileCandidates(thisSource)) {
            const primary: string = primaryOfModuleFileName(candidate);
            if (!owningModulePrimaries.includes(primary)) {
                owningModulePrimaries.push(primary);
            }
        }
    }

    const moduleFileCandidates: (moduleFileBase: string, importingDir: string) => string[] =
        (moduleFileBase: string, importingDir: string): string[] => {
            // Match EDG's module search order for an import directive (see
            // init_module_search_path in the front end's host_envir.c):
            // 1. Directory containing the file with the import
            // 2. The compiler's WORKING DIRECTORY -- EDG prepends it to the
            //    module search path before the --modules_directory entries,
            //    and the compiler is invoked with targetDir as its working
            //    directory, so a copy there shadows every configured module
            //    directory's copy
            // 3. Directories given by --modules_directory (in CLI order,
            //    relative paths resolved against targetDir, the compiler's
            //    working directory)
            // 4. The EDG_MODULES_PATH environment variable, as the COMPILER'S
            //    environment holds it: the compiler inherits the extension
            //    host's environment, not the language server's -- the
            //    override that names the target directory reaches the
            //    engine only. A user's environment may name another
            //    directory, and an import the front end finds there is an
            //    input like any other: resolved, fingerprinted, and watched.
            //    (One directory; a relative one resolves against the
            //    working directory, like a configured one.)
            const fileName: string = `${moduleFileBase}.eifc`;
            const inheritedModuleDir: string | undefined = process.env[moduleSearchPathEnvVar];
            const ordered: string[] = [
                path.resolve(importingDir, fileName),
                path.resolve(targetDir, fileName),
                ...moduleDirs.map((dir: string): string => path.resolve(targetDir, dir, fileName)),
                ...inheritedModuleDir !== undefined && inheritedModuleDir !== "" ? [path.resolve(targetDir, inheritedModuleDir, fileName)] : []
            ];
            const unique: string[] = [];
            for (const candidate of ordered) {
                if (!unique.includes(candidate)) {
                    unique.push(candidate);
                }
            }
            return unique;
        };

    const includeCandidates: (includeName: string, quoted: boolean, includingDir: string) => string[] =
        (includeName, quoted, includingDir): string[] => {
            // An ABSOLUTE include name is accepted directly (the EDG front
            // end resolves absolute names without the include search
            // order), so it is its own only candidate.
            if (path.isAbsolute(includeName)) {
                return [includeName];
            }
            // Match the compiler's include lookup: quoted includes search
            // the including file's directory first, then the include
            // directories; angle includes search ONLY the include
            // directories (the compiler does not look next to the source
            // for them). Relative include directories are resolved against
            // targetDir, the working directory the compiler is invoked
            // with (NOT the extension host's working directory).
            const candidates: string[] = [];
            if (quoted) {
                candidates.push(path.resolve(includingDir, includeName));
            }
            for (const dir of includeDirs) {
                candidates.push(path.resolve(targetDir, dir, includeName));
            }
            return candidates;
        };

    const scanFile: (filePath: string, depth: number) => Promise<void> = async (filePath: string, depth: number): Promise<void> => {
        if (depth > maxDependencyDepth) {
            // The dependency graph is cut off here: the deeper dependencies
            // are unknown (their identity AND content are invisible), so
            // the unit is conservatively stale on the first check of every
            // run.
            hasUnknownDependencies = true;
            unresolvedIncludes.push(filePath);
            return;
        }
        if (visited.has(filePath)) {
            return;
        }
        visited.add(filePath);
        let source: string;
        try {
            source = await fs.promises.readFile(filePath, "utf8");
        } catch {
            return;
        }
        contentHashes.set(filePath, hashContent(source));
        // Line splicing comes first (translation phase 2), then comments
        // and inactive preprocessor regions are excluded; string literals
        // are kept (the include directives need them).
        const commentFree: string = stripInactivePreprocessorRegions(stripComments(spliceLines(source)));
        // Both include forms are resolved like the compiler resolves them
        // (see includeCandidates).
        for (const match of commentFree.matchAll(includePattern)) {
            const quoted: boolean = match[1] === '"';
            const includeName: string = match[2];
            const candidates: string[] = includeCandidates(includeName, quoted, path.dirname(filePath));
            const resolvedIndex: number = candidates.findIndex(candidate => fs.existsSync(candidate));
            if (resolvedIndex !== -1) {
                const resolved: string = candidates[resolvedIndex];
                dependencies.push(resolved);
                // The higher-priority candidates (before the resolved one)
                // are tracked for watching: a file appearing there changes
                // which file this include resolves to.
                watchedCandidates.push(...candidates.slice(0, resolvedIndex));
                await scanFile(resolved, depth + 1);
            } else {
                // The include could not be resolved: track it so the
                // staleness check can conservatively handle it, and record
                // the candidate paths so a header appearing there triggers
                // a regeneration.
                unresolvedIncludes.push(includeName);
                unresolvedNamedIncludes.push(includeName);
                watchedCandidates.push(...candidates);
            }
        }
        // #include_next directives: their resolution semantics (resume the
        // include search AFTER the directory of the header being
        // processed) cannot be reproduced here without knowing which
        // header the directive was found in. Mark the unit as having
        // unknown dependencies (conservatively stale on every run) and
        // record the include name as unresolved. Every operand form is
        // recognized: with or without whitespace between the directive and
        // its operand ("#include_next<api.h>" is valid), and a macro operand
        // ("#include_next API_HEADER") like the angle and quoted forms --
        // none of them is matched by the include regexes above or below.
        for (const match of commentFree.matchAll(includeNextPattern)) {
            const operand: string = match[1].trim();
            const namedInclude: RegExpMatchArray | null = operand.match(/^[<"]([^">]+)[">]$/);
            unresolvedIncludes.push(namedInclude !== null ? namedInclude[1] : operand);
            hasUnknownDependencies = true;
        }
        // Nonliteral includes ("#include API_HEADER"): the macro's expansion
        // is unknown, so the actual dependencies cannot be established --
        // neither their identity nor their content. The unit is
        // conservatively stale on the first check of EVERY run (editing the
        // macro's header must actually recompile, which a stable recorded
        // set would hide); there are no meaningful candidate paths to
        // watch.
        for (const match of commentFree.matchAll(nonliteralIncludePattern)) {
            unresolvedIncludes.push(match[1]);
            hasUnknownDependencies = true;
        }
        // Imports of other module units ("import x;", "import :p;", and
        // their "export import" forms). Imports are scanned at token
        // boundaries, independent of the line layout ("export module app;
        // import dep;" and "import a; import b;" are valid), over the
        // literal-stripped and directive-stripped text (an import inside a
        // string literal or a macro body must not match). The terminating
        // semicolon is matched with a lookahead instead of being consumed,
        // so it remains available as the boundary of the next import on
        // the same line. Whitespace between the name's tokens (around "."
        // and ":") is allowed and normalized.
        const literalFree: string = stripPreprocessorLogicalLines(stripStringLiterals(commentFree));
        for (const match of literalFree.matchAll(new RegExp(`(?:^|[;{}])\\s*(?:export\\s+)?import\\s+(:?\\s*${moduleNamePattern})${attributeSequencePattern}\\s*(?=;)`, "gmu"))) {
            // A partition import names no module before its ":".
            const partitionImport: boolean = match[1].startsWith(':');
            const rawName: string | undefined = normalizedModuleName(partitionImport ? match[1].substring(1).replace(/^\s+/, "") : match[1]);
            if (rawName === undefined) {
                // Not a valid name (see isValidModuleNameSpelling): no
                // import, and nothing outside the searched directories is
                // named by it.
                continue;
            }
            const resolvedModuleNames: string[] = [];
            if (partitionImport) {
                // A partition import: relative to the owning module's primary
                // name(s) (see owningModulePrimaries).
                const partition: string = rawName;
                for (const primary of owningModulePrimaries) {
                    resolvedModuleNames.push(`${primary}-${partition}`);
                }
            } else {
                const colonIndex: number = rawName.indexOf(':');
                resolvedModuleNames.push(colonIndex > 0
                    ? `${rawName.substring(0, colonIndex)}-${rawName.substring(colonIndex + 1)}`
                    : rawName);
            }
            for (const moduleFileBase of resolvedModuleNames) {
                const candidates: string[] = moduleFileCandidates(moduleFileBase, path.dirname(filePath));
                const resolvedIndex: number = candidates.findIndex(candidate => fs.existsSync(candidate));
                const targetCandidate: string = path.resolve(targetDir, `${moduleFileBase}.eifc`);
                if (resolvedIndex !== -1) {
                    const importedFile: string = candidates[resolvedIndex];
                    dependencies.push(importedFile);
                    // Watch higher-priority candidates (e.g. a shadowing
                    // .eifc appearing in the source directory or an earlier
                    // --modules_directory).
                    watchedCandidates.push(...candidates.slice(0, resolvedIndex));
                    // Hash the imported module interface file's (binary)
                    // contents: the input fingerprint must cover them, so a
                    // replaced user-supplied, SDK, or cross-workspace module
                    // file -- even a timestamp-preserving copy -- invalidates
                    // the importer independently of modification times.
                    const importedContent: Buffer | undefined = await fs.promises.readFile(importedFile).catch(() => undefined);
                    if (importedContent !== undefined) {
                        contentHashes.set(importedFile, createHash("sha1").update(importedContent).digest("hex"));
                    }
                } else {
                    // Not yet present on disk (e.g. another unit not yet
                    // generated, or a missing external module): record the
                    // target-directory path as the missing dependency and
                    // watch all other candidate paths so a file appearing in
                    // the source directory or --modules_directory triggers a
                    // regeneration.
                    dependencies.push(targetCandidate);
                    for (const candidate of candidates) {
                        if (candidate !== targetCandidate) {
                            watchedCandidates.push(candidate);
                        }
                    }
                }
            }
        }
    };

    await scanFile(sourcePath, 0);
    // Forced include files ("--preinclude"/"--preinclude_macros") are inputs
    // of every compilation: EDG searches them on the include search path
    // (and the working directory for plain relative paths), so they are
    // resolved like includes, tracked like included headers, and scanned
    // transitively. A missing forced include file is a candidate (its
    // creation changes the compilation; the compilation itself fails while
    // it is missing).
    for (const preincludeFile of preincludeFiles) {
        const candidates: string[] = path.isAbsolute(preincludeFile)
            ? [preincludeFile]
            : [path.resolve(targetDir, preincludeFile),
                ...includeDirs.map((dir: string) => path.resolve(targetDir, dir, preincludeFile))];
        const resolvedIndex: number = candidates.findIndex(candidate => fs.existsSync(candidate));
        if (resolvedIndex !== -1) {
            dependencies.push(candidates[resolvedIndex]);
            // The higher-priority candidates are tracked for watching (a
            // file appearing there changes which file is used).
            watchedCandidates.push(...candidates.slice(0, resolvedIndex));
            await scanFile(candidates[resolvedIndex], 0);
        } else {
            // The forced include could not be resolved: like an unresolved
            // ordinary include, its name is recorded -- the staleness check
            // can conservatively handle it -- and marked as one the
            // compiler may still find through a path of its own (a built-in
            // include directory, an SDK's: see implicitHeadersOf), so the
            // preprocessed unit is asked about it and the file it reads is
            // fingerprinted and watched.
            unresolvedIncludes.push(preincludeFile);
            unresolvedNamedIncludes.push(preincludeFile);
            watchedCandidates.push(...candidates);
        }
    }
    return { dependencies, unresolvedIncludes, unresolvedNamedIncludes, watchedCandidates, hasUnknownDependencies, contentHashes };
}

/** Options controlling the staleness check of a module interface file. */
export interface ModuleFileStalenessOptions extends ModuleDependencyScanOptions {
    /**
     * Whether unresolved dependencies conservatively make the unit stale
     * (the default; see moduleFileNeedsRegeneration).
     */
    unresolvedDependenciesAreStale?: boolean;
    /**
     * The resolved dependencies recorded at the last generation. A change
     * in the resolved identities -- e.g. a preferred header was deleted and
     * the include now resolves to an older fallback file, or a new module's
     * interface file appeared -- makes the unit stale even when every
     * currently resolved file is older than its module interface file.
     */
    previousDependencies?: string[];
    /**
     * The input fingerprint recorded at the last SUCCESSFUL compilation (a
     * content hash over the source and its resolved inputs). A mismatch
     * means the output was built from different input contents than the
     * current ones, even when every modification time claims otherwise
     * (clock skew, copied or preserved timestamps): the stale output is
     * regenerated instead of being reused. A MATCH means the output was
     * built from exactly the current inputs: the unit is current then,
     * whatever the modification times claim -- a source or dependency with
     * a future timestamp (clock skew) must not keep the unit stale until the
     * clock catches up. The timestamps are compared only when no
     * fingerprint was recorded.
     */
    previousFingerprint?: string;
    /**
     * The module interface file's base name (e.g. "math" for "math.eifc")
     * the check is about. Defaults to the name parsed from the source; the
     * generation passes the PREDICTED name instead (from the recorded
     * output when the source's declaration is conditionally ambiguous --
     * see parseModuleFileCandidates), so the recorded output is what is
     * checked.
     */
    moduleFileName?: string;
    /**
     * The includes that were unresolved at the last successful compilation.
     * Unresolved includes only make the unit stale when the SET changed
     * (e.g. a new `#include <vector>` appeared): a stable unresolved set
     * (system headers) does not force a recompile of an otherwise current
     * unit on every run.
     */
    previousUnresolvedIncludes?: string[];
    /**
     * The implicit headers recorded at the last successful compilation (see
     * ModuleUnitGenerationRecord.implicitHeaders): covered by the recorded
     * fingerprint -- one of them missing or changed makes the unit stale.
     * null: none could be recorded (the compiler gave no answer). Absent:
     * nothing is recorded about them, and the unit has unresolved includes:
     * it is stale, to have them recorded.
     */
    previousImplicitHeaders?: string[] | null;
    /**
     * The implicit headers recorded as MISSING at the last successful
     * compilation (see ModuleUnitGenerationRecord.missingImplicitHeaders):
     * the unit was compiled without them. One of them existing again makes
     * the unit stale -- the compiler may read it now --; their absence
     * does not.
     */
    previousMissingImplicitHeaders?: string[];
    /**
     * The unit's dependency scan, when the caller already made it (the
     * generation scans each unit once, before deciding whether it needs
     * compilation, and reuses the result here).
     */
    scan?: LocalDependencyScan;
    /**
     * The identity (size and mtime) of the produced module interface file
     * at the last generation. A mismatch means the output was rewritten by
     * a different generator (another workspace sharing the directory with
     * the same module name): the unit is regenerated so its own output is
     * restored, instead of silently consuming the other module.
     */
    previousOutputIdentity?: OutputIdentity;
}

/**
 * Determine whether the module interface file for the given interface source
 * needs to be (re)generated into targetDir. Returns true when the module
 * name cannot be determined from the source, so the compiler gets the final
 * say. The scan options provide the include directories and forced include
 * files (from the module compiler arguments) used to resolve dependencies;
 * an include that cannot be resolved through the source directory or the
 * include directories conservatively triggers regeneration.
 *
 * The inputs' CONTENT decides first: the output is stale when it is not the
 * one the last generation produced (its recorded identity differs), when the
 * resolved dependencies or the set of unresolved includes differ from the
 * ones recorded, or when the input fingerprint differs from the one recorded
 * at the last successful compilation. Only when no fingerprint was recorded
 * (nothing is known about the contents the output was built from) do the
 * modification times decide: the unit is stale when the source or any
 * dependency is newer than the module interface file. A unit whose recorded
 * fingerprint matches its current inputs is current even when a timestamp is
 * in the future: the output was built from exactly these inputs.
 *
 * unresolvedDependenciesAreStale (default true) controls how dependencies
 * whose freshness cannot be established are handled: an include that cannot
 * be resolved to any file, or an imported module interface file that does
 * not exist. By default such unresolved dependencies conservatively trigger
 * regeneration (once per run). Callers re-checking a unit that was already
 * successfully compiled in the same run pass false: an unresolved dependency
 * cannot become "newer" (there is no file to compare against), so it must
 * not invalidate the unit again; only actual dependency changes trigger a
 * rebuild. Without this, a unit with an include inside `#if 0` (which is
 * scanned, not preprocessed) would be recompiled in every pass of every run.
 */
export async function moduleFileNeedsRegeneration(interfaceFilePath: string, targetDir: string, options?: ModuleFileStalenessOptions): Promise<boolean> {
    const treatUnresolvedAsStale: boolean = options?.unresolvedDependenciesAreStale ?? true;
    let source: string;
    try {
        source = await fs.promises.readFile(interfaceFilePath, "utf8");
    } catch {
        return true;
    }
    const moduleFileName: string | undefined = options?.moduleFileName ?? parseModuleFileName(source);
    if (!moduleFileName) {
        return true;
    }
    const moduleFile: string = path.join(targetDir, `${moduleFileName}.eifc`);
    try {
        const moduleFileStat: fs.Stats = await fs.promises.stat(moduleFile);
        const previousOutputIdentity: OutputIdentity | undefined = options?.previousOutputIdentity;
        if (previousOutputIdentity !== undefined) {
            const outputIdentityMatchesRecord: boolean = await outputIdentityMatches(moduleFile, previousOutputIdentity);
            if (!outputIdentityMatchesRecord) {
                // The output file was rewritten by a different generator (e.g.
                // another workspace sharing the directory with the same module
                // name) -- or replaced with different contents preserving the
                // size and mtime: the file is not the one this unit produced,
                // so the unit is regenerated to restore its own output.
                return true;
            }
        }
        const scan: LocalDependencyScan = options?.scan ?? await collectLocalDependencies(
            interfaceFilePath, targetDir, options?.includeDirs ?? [], options?.preincludeFiles ?? [],
            options?.moduleDirs ?? [], moduleFileName);
        if (options?.previousUnresolvedIncludes !== undefined && options.previousUnresolvedIncludes.length > 0
            && options.previousImplicitHeaders === undefined) {
            // The unit has includes the scan could not resolve, and nothing
            // is recorded about the files the compiler found for them (a
            // record from before those were tracked): regenerate it once, to
            // have them recorded (see
            // ModuleUnitGenerationRecord.implicitHeaders). Nothing recorded
            // them, so an edit to such a header since the unit was last
            // compiled could have gone unnoticed.
            return true;
        }
        for (const missingHeader of options?.previousMissingImplicitHeaders ?? []) {
            if (await fs.promises.stat(missingHeader).then((stat: fs.Stats): boolean => stat.isFile()).catch(() => false)) {
                // A header the compiler could not read at the last
                // compilation, and may read again now that it is back.
                return true;
            }
        }
        if (treatUnresolvedAsStale) {
            if (scan.hasUnknownDependencies) {
                // The scan encountered dependencies whose actual identity or
                // content is unknowable (a macro include, or a dependency
                // graph cut off by the depth limit): conservatively
                // regenerate on the first check of every run -- editing the
                // underlying header must actually recompile, which a stable
                // recorded set would hide.
                return true;
            }
            if (options?.previousUnresolvedIncludes === undefined) {
                // No set recorded from a previous successful compilation:
                // any unresolved include makes the freshness unknowable.
                if (scan.unresolvedIncludes.length > 0) {
                    return true;
                }
            } else if (unresolvedIncludeSetKey(scan.unresolvedIncludes)
                !== unresolvedIncludeSetKey(options.previousUnresolvedIncludes)) {
                // The set of unresolved includes changed since the last
                // successful compilation (e.g. a new `#include <vector>` in
                // the global module fragment): the compilation inputs
                // differ. A stable set -- typically system headers, whose
                // directories are the compiler's built-in paths -- does not
                // force a recompile of an otherwise current unit.
                return true;
            }
        }
        if (options?.previousDependencies !== undefined) {
            // The resolved dependency identities changed since the last
            // generation (e.g. a preferred header was deleted and the
            // include now resolves to a fallback, or an imported module
            // interface file appeared): the output reflects a different
            // input set than the current one.
            const current: string[] = [...scan.dependencies].sort();
            const previous: string[] = [...options.previousDependencies].sort();
            if (current.join("\0") !== previous.join("\0")) {
                return true;
            }
        }
        if (options?.previousFingerprint !== undefined) {
            // The implicit headers are part of the recorded fingerprint (see
            // fingerprintWithImplicitHeaders): one of them missing makes the
            // unit stale, one of them changed shows in the fingerprint.
            const implicitPart: string | undefined = options.previousImplicitHeaders !== undefined && options.previousImplicitHeaders !== null
                ? await implicitHeadersFingerprint(options.previousImplicitHeaders, options.hashCache ?? new Map<string, string>())
                : "";
            if (implicitPart === undefined
                || fingerprintWithImplicitHeaders(inputFingerprint(interfaceFilePath, scan), implicitPart) !== options.previousFingerprint) {
                // The input CONTENTS changed since the last generation: the
                // output was built from different inputs than the current ones,
                // whatever the modification times claim (clock skew, copied or
                // preserved timestamps). Regenerate instead of reusing the
                // stale output.
                return true;
            }
        }
        // With a recorded fingerprint that matches, the output was built
        // from exactly the current inputs and the unit is current; the
        // modification times are consulted only when no fingerprint was
        // recorded.
        const timestampsDecide: boolean = options?.previousFingerprint === undefined;
        if (timestampsDecide && moduleFileStat.mtimeMs < (await fs.promises.stat(interfaceFilePath)).mtimeMs) {
            return true;
        }
        for (const dependency of scan.dependencies) {
            const dependencyStat: fs.Stats | undefined = await fs.promises.stat(dependency).catch(() => undefined);
            if (dependencyStat === undefined) {
                // A dependency of the source does not exist yet (e.g. an
                // imported module that has not been generated): conservatively
                // regenerate.
                if (treatUnresolvedAsStale) {
                    return true;
                }
                // The unit was already compiled in this run (so the missing
                // dependency is not one the compilation needed, e.g. an
                // import inside `#if 0`): it cannot become newer, so it does
                // not invalidate the unit.
                continue;
            }
            if (timestampsDecide && moduleFileStat.mtimeMs < dependencyStat.mtimeMs) {
                return true;
            }
        }
        return false;
    } catch {
        // The module file does not exist (or cannot be stat'ed).
        return true;
    }
}

/** Options controlling the compilation of module interface units. */
export interface ModuleCompilerOptions {
    /** Path of the front end command (an "eccp"). */
    compilerPath: string;
    /**
     * Additional front-end-compatible arguments to pass to the compiler
     * (e.g. include directories and defines, from
     * "C_Cpp.intelliSenseModuleCompilerArgs").
     */
    extraArgs: string[];
    /** The workspace C++ standard ("c++20", "gnu++23", ...). */
    cppStandard: string | undefined;
    /**
     * Whether this run may take the inputs of the units with UNKNOWABLE
     * dependencies (a macro include, an #include_next, a depth-limited
     * scan) as unchanged since the last successful generation. Such a unit
     * is otherwise stale on the first check of every run, the scan being
     * unable to tell what it includes. The caller sets this for the first
     * run of a client that was recreated after a generation with the
     * language server stopped got through, when nothing has been requested
     * since that generation began: the units are current, and rebuilding
     * them would only find their outputs in use (see
     * DefaultClient.moduleFileInputsUnchangedSinceStoppedGeneration). Not
     * part of a unit's recorded configuration.
     */
    assumeUnknownDependenciesUnchanged?: boolean;
    /**
     * The units whose inputs must NOT be taken as unchanged under
     * assumeUnknownDependenciesUnchanged: those that the stopped-server
     * generation left deferred (their outputs were in use even then, see
     * ModuleFileGenerationResult.deferredUnits), whose regeneration is
     * still pending. They are examined like on any other run, so that they
     * are deferred once more -- with the retry that regenerates them once
     * the other process lets go. Not part of a unit's recorded
     * configuration.
     */
    deferredUnits?: readonly string[];
    /**
     * Whether replacing an existing module interface file must be deferred
     * (reported through ModuleFileGenerationResult.outputsInUse) instead of
     * overwriting it in place. On Linux and macOS the IntelliSense engine
     * keeps imported module interface files memory-mapped like on Windows,
     * but POSIX does not reject writes to mapped files: the EDG front end
     * opens the output in binary write mode ("wb"), truncating the file in
     * place under any live mapping and risking partial reads or SIGBUS. The
     * caller sets this while the language server is running on non-Windows
     * platforms (and leaves it false once the language server has been
     * stopped for the regeneration). On Windows, sharing violations reveal
     * mapped outputs directly regardless of this option. Not part of a
     * unit's recorded configuration.
     */
    deferExistingOutputs?: boolean;
}

export interface ModuleFileGenerationResult {
    /** Interface files whose module interface file was (re)generated. */
    generated: string[];
    /** Interface files whose module interface file was already up to date. */
    skipped: string[];
    /** Interface files whose compilation failed, with the error output. */
    failed: { file: string; error: string }[];
    /** Module interface files that were removed (their source was deleted). */
    removed: string[];
    /**
     * Another extension host process owned the generation lock of the
     * target directory for the whole acquire timeout (or took it over
     * during this run): the run was skipped or aborted and should be
     * retried later.
     */
    lockContended?: boolean;
    /**
     * Module interface files that this run could not (re)write or remove
     * while the language server is running (on Windows, sharing violations
     * report files mapped by the IntelliSense engine or another process; on
     * Linux and macOS, existing outputs about to be rewritten are deferred
     * when deferExistingOutputs is set so the compiler cannot truncate a
     * mapped file in place). The units concerned were not compiled: they are
     * neither generated nor failed.
     *
     * undefined when the run did not examine the outputs, so that this
     * cannot be mistaken for "none is in use": the run was skipped or
     * aborted because another process owned the generation lock (see
     * lockContended), or it failed. What the caller remembers about the
     * outputs in use then stays as it is -- taken for a complete
     * examination, an empty list would make it forget a file another
     * process keeps open, and stop the language server for it again
     * right away instead of after the retry period.
     */
    outputsInUse?: string[];
    /**
     * The units whose regeneration this run deferred (see outputsInUse): the
     * ones whose output is in use. undefined when the run did not examine
     * the outputs, like outputsInUse. A client recreated after a generation
     * with the language server stopped must not take these units' inputs as
     * unchanged since that generation (see
     * ModuleCompilerOptions.deferredUnits): it did not regenerate them.
     */
    deferredUnits?: string[];
    /**
     * The module interface files in the output directory this run created,
     * rewrote, or removed -- its published outputs, in-place writes, partial
     * outputs it removed, superseded and orphaned outputs. The caller uses
     * the list to tell the generator's own (possibly transient) writes from
     * everybody else's when file events about module interface files in the
     * output directory arrive while a generation is in flight or just after
     * one. undefined when the run did not track them (it failed).
     */
    touchedOutputs?: string[];
    /**
     * The implicit headers the run recorded for the units it compiled (see
     * ModuleUnitGenerationRecord.implicitHeaders and
     * missingImplicitHeaders), each with its state as the compilation
     * consumed it (undefined: it was missing). The run learns of these
     * files only while it compiles, so a caller that starts observing one
     * once the generation is over -- polling it under a
     * "files.watcherExclude" pattern, or giving it a per-file watcher --
     * must start from this state, not from whatever the file is when it
     * gets to it: a change in between would otherwise be lost. undefined
     * when the run recorded none.
     */
    recordedImplicitHeaderStamps?: Map<string, FileStamp | undefined>;
}

/** The metadata file name used to track the generation configuration. */
export const metadataFileName: string = ".cpptools-module-generation.json";

/**
 * Whether a compiler writes the module interface file where it is asked to
 * ("--create_module_interface"), as an earlier run learned it. Keyed by the
 * compiler's revision (its real path, size, modification time, and content
 * hash): the same executable behaves the same, and another one is not
 * mistaken for it. A later run knows it from its first unit on, which
 * matters for a unit with an existing output (see the comparison with an
 * existing output in the generation): only a compiler KNOWN to honor the
 * request has its staged rebuild compared with the existing file before
 * anything is deferred -- one that might ignore the request and write in
 * place could truncate a mapped file, so for it the deferral stays ahead of
 * the compilation.
 */
const honorsOutputRequestByCompilerRevision: Map<string, boolean> = new Map<string, boolean>();

/**
 * Prefix of temporary backup files created on POSIX when moving a
 * pre-existing module interface file aside before invoking the compiler (so
 * the compiler's binary write mode creates a new inode instead of truncating
 * an existing inode in place).
 */
const moduleBackupPrefix: string = ".cpptools-module-backup.";

/**
 * Prefix of the per-run STAGING directories in the target directory. A
 * compilation writes its module interface file into the staging directory
 * (the front end is asked to, with "--create_module_interface <file>"), and
 * the completed file is published into the target directory with a single
 * rename: the directory exposed to the IntelliSense engine through
 * EDG_MODULES_PATH never holds a partially written module interface file,
 * which an importer parsed while the compiler runs could otherwise read.
 * The compiler's working directory stays the target directory, so relative
 * include directories, relative module directories, and the lookup of the
 * modules a unit imports are unchanged.
 */
const stagingDirPrefix: string = ".cpptools-module-generation.staging.";

/**
 * The staging directory of a generation run: created on demand inside the
 * target directory (the same file system, so that publishing is a rename)
 * and removed when the run is over. Staging directories left behind by an
 * earlier run that crashed are removed when the next run starts, under the
 * generation lock.
 */
interface GenerationStaging {
    dir?: string;
}

async function removeStaleStagingDirectories(targetDir: string): Promise<void> {
    const entries: string[] = await fs.promises.readdir(targetDir).catch((): string[] => []);
    for (const entry of entries) {
        if (entry.startsWith(stagingDirPrefix)) {
            await fs.promises.rm(path.join(targetDir, entry), { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

async function getStagingDirectory(targetDir: string, staging: GenerationStaging): Promise<string> {
    if (staging.dir === undefined) {
        staging.dir = path.join(targetDir, `${stagingDirPrefix}${process.pid}.${Date.now()}`);
        await fs.promises.mkdir(staging.dir, { recursive: true });
    }
    return staging.dir;
}

/** The identity of a produced module interface file: size, mtime, and content digest. */
interface OutputIdentity {
    size: number;
    mtimeMs: number;
    /** The SHA-1 digest of the file's contents: a replacement with the same size and a preserved mtime still mismatches. */
    digest: string;
}

/** The record of a unit's last successful generation. */
interface ModuleUnitGenerationRecord {
    /** The .eifc file name in the target directory. */
    file: string;
    /** The generation configuration used for the last successful generation of the unit. */
    compilerPath: string;
    /**
     * Revision fingerprint of the compiler executable (resolved real path,
     * size, mtime, and content hash) so rebuilding or upgrading the compiler
     * in place at the same path invalidates cached outputs.
     */
    compilerRevision?: string;
    extraArgs: string[];
    cppStandard: string | undefined;
    /** The resolved dependencies at the last successful generation (the resolved-identity check). */
    dependencies: string[];
    /**
     * The input fingerprint at the last successful generation (a content
     * hash over the source and its resolved inputs, and over its implicit
     * headers, see implicitHeaders): the output is regenerated when the
     * current inputs hash differently, so stale outputs are not reused on
     * the strength of modification times alone.
     */
    fingerprint?: string;
    /**
     * The includes that were unresolved at the last successful compilation
     * (e.g. system headers, whose directories are the compiler's built-in
     * paths): a unit with unresolved includes is not permanently stale --
     * only a CHANGE in the set makes it stale, so a `#include <vector>` in
     * the global module fragment does not force a recompile of an otherwise
     * current unit on every run.
     */
    unresolvedIncludes?: string[];
    /**
     * The files the compiler read for the unit that its scan did not
     * resolve (see implicitHeadersOf): the headers it found through paths
     * of its own -- its built-in include directories, an SDK's -- which the
     * include names among the unresolved includes lead to. They are inputs
     * like the resolved dependencies: covered by the fingerprint, and
     * watched. null: the compiler gave no answer (it has no preprocess-only
     * pass, or the pass failed) and nothing was recorded before. Absent:
     * nothing was asked yet -- a unit with unresolved includes and no
     * answer recorded is regenerated once, for the answer (its output may
     * have been built from such a header that changed since, nothing
     * having recorded it). A recorded header that went missing is moved to
     * missingImplicitHeaders when the unit is compiled again.
     */
    implicitHeaders?: string[] | null;
    /**
     * The implicit headers of earlier compilations that were MISSING at
     * the last successful one: the compiler could not read them, the unit
     * was compiled without them. They are still tracked -- watched and
     * polled like inputs, for their path is outside the workspace and
     * every configured include directory -- and one of them existing again
     * makes the unit stale. Not part of the fingerprint: the output was
     * built without them. Absent when there are none.
     */
    missingImplicitHeaders?: string[];
    /**
     * The identity (size and mtime) of the produced module interface file:
     * outputs are named only by module name, so a file rewritten by a
     * different generator (another workspace sharing the directory, with
     * the same module name) must not be mistaken for this unit's output --
     * an identity mismatch makes the unit stale.
     */
    outputIdentity?: OutputIdentity;
}

/**
 * The configuration and scanned input state of a unit's last failed
 * compilation attempt: allows a post-stop startup run (when
 * assumeUnknownDependenciesUnchanged is set) to skip re-deferring a unit that
 * just failed with the exact same inputs while still validating every input
 * revision against disk.
 */
interface FailedUnitRecord {
    compilerPath: string;
    compilerRevision?: string;
    extraArgs: string[];
    cppStandard: string | undefined;
    dependencies: string[];
    fingerprint: string;
    unresolvedIncludes: string[];
    /**
     * The implicit headers the attempt's preprocess-only pass found (see
     * ModuleUnitGenerationRecord.implicitHeaders and missingImplicitHeaders):
     * the files the compiler read outside the workspace and every configured
     * include directory. A failed unit is retried when one of them is
     * edited -- that may be where the error is --, which needs its path
     * watched, and the failed attempt is the only record that knows it.
     * undefined when the attempt recorded none (nothing was asked, or the
     * record is from before they were kept).
     */
    implicitHeaders?: string[] | null;
    missingImplicitHeaders?: string[];
    /** The fingerprint of those headers (see implicitHeadersFingerprint) at the attempt: one that changed since makes the attempt not "unchanged". */
    implicitFingerprint?: string;
}

/** Metadata tracking the state of the last generation, per interface source. */
interface ModuleGenerationMetadata {
    /**
     * Per interface source: the record of its last successful generation.
     * The configuration is tracked per unit (not per directory), so
     * outputs preserved from another workspace sharing the directory are
     * re-generated when THIS workspace's configuration changes; and
     * outputs of other workspaces keep their own records.
     */
    units: Record<string, ModuleUnitGenerationRecord>;
    /**
     * The interface sources whose compilation failed in the last
     * generation (empty or absent when the last generation fully
     * succeeded). The next run retries them even when their record is
     * current and their module interface file looks fresh: a failed
     * compilation can leave a partial file behind.
     */
    failedSources?: string[];
    /**
     * Per failed interface source: the configuration and input state of its
     * last failed attempt (see FailedUnitRecord).
     */
    failedUnitRecords?: Record<string, FailedUnitRecord>;
}

/**
 * Whether the given file name is a safe generated module interface file
 * name: a plain ".eifc" basename. The metadata is read from a configurable
 * output directory; a workspace-provided entry such as
 * "../../important.json" must never be used to remove files outside the
 * module directory.
 */
function isValidGeneratedModuleFileName(file: unknown): boolean {
    return typeof file === "string" && file.length > 0
        && !file.includes("/") && !file.includes("\\")
        && file !== "." && file !== ".."
        && file.toLowerCase().endsWith(".eifc");
}

/**
 * Validate the metadata read from the (configurable) output directory:
 * unit records with an unsafe file name or a non-string source are dropped,
 * as are records that are not objects. Returns undefined for unparsable
 * metadata.
 */
function sanitizeGenerationMetadata(parsed: unknown): ModuleGenerationMetadata | undefined {
    if (parsed === null || typeof parsed !== "object") {
        return undefined;
    }
    const raw: Record<string, unknown> = parsed as Record<string, unknown>;
    const units: Record<string, ModuleUnitGenerationRecord> = {};
    const rawUnits: unknown = raw.units;
    if (rawUnits !== null && typeof rawUnits === "object") {
        for (const [sourcePath, record] of Object.entries(rawUnits as Record<string, unknown>)) {
            if (record === null || typeof record !== "object") {
                continue;
            }
            const rawRecord: Record<string, unknown> = record as Record<string, unknown>;
            if (!isValidGeneratedModuleFileName(rawRecord.file)
                || typeof rawRecord.compilerPath !== "string"
                || !Array.isArray(rawRecord.extraArgs)) {
                continue;
            }
            units[sourcePath] = {
                file: rawRecord.file as string,
                compilerPath: rawRecord.compilerPath,
                compilerRevision: typeof rawRecord.compilerRevision === "string" ? rawRecord.compilerRevision : undefined,
                extraArgs: rawRecord.extraArgs as string[],
                cppStandard: typeof rawRecord.cppStandard === "string" ? rawRecord.cppStandard : undefined,
                dependencies: Array.isArray(rawRecord.dependencies)
                    ? (rawRecord.dependencies as unknown[]).filter((dependency: unknown): boolean => typeof dependency === "string") as string[]
                    : [],
                fingerprint: typeof rawRecord.fingerprint === "string" ? rawRecord.fingerprint : undefined,
                unresolvedIncludes: Array.isArray(rawRecord.unresolvedIncludes)
                    ? (rawRecord.unresolvedIncludes as unknown[]).filter((includeName: unknown): boolean => typeof includeName === "string") as string[]
                    : undefined,
                implicitHeaders: rawRecord.implicitHeaders === null
                    ? null
                    : Array.isArray(rawRecord.implicitHeaders)
                        ? (rawRecord.implicitHeaders as unknown[]).filter((header: unknown): boolean => typeof header === "string") as string[]
                        : undefined,
                missingImplicitHeaders: Array.isArray(rawRecord.missingImplicitHeaders)
                    ? (rawRecord.missingImplicitHeaders as unknown[]).filter((header: unknown): boolean => typeof header === "string") as string[]
                    : undefined,
                outputIdentity: rawRecord.outputIdentity !== null && typeof rawRecord.outputIdentity === "object"
                    && typeof (rawRecord.outputIdentity as Record<string, unknown>).size === "number"
                    && typeof (rawRecord.outputIdentity as Record<string, unknown>).mtimeMs === "number"
                    ? {
                        size: (rawRecord.outputIdentity as Record<string, unknown>).size as number,
                        mtimeMs: (rawRecord.outputIdentity as Record<string, unknown>).mtimeMs as number,
                        digest: typeof (rawRecord.outputIdentity as Record<string, unknown>).digest === "string"
                            ? (rawRecord.outputIdentity as Record<string, unknown>).digest as string
                            : ""
                    }
                    : undefined
            };
        }
    }
    const failedSources: string[] | undefined = Array.isArray(raw.failedSources)
        ? (raw.failedSources as unknown[]).filter((failed: unknown): boolean => typeof failed === "string") as string[]
        : undefined;
    let failedUnitRecords: Record<string, FailedUnitRecord> | undefined;
    const rawFailedRecords: unknown = raw.failedUnitRecords;
    if (rawFailedRecords !== null && typeof rawFailedRecords === "object") {
        failedUnitRecords = {};
        for (const [sourcePath, record] of Object.entries(rawFailedRecords as Record<string, unknown>)) {
            if (record === null || typeof record !== "object") {
                continue;
            }
            const rawRecord: Record<string, unknown> = record as Record<string, unknown>;
            if (typeof rawRecord.compilerPath !== "string"
                || !Array.isArray(rawRecord.extraArgs)
                || typeof rawRecord.fingerprint !== "string") {
                continue;
            }
            failedUnitRecords[sourcePath] = {
                compilerPath: rawRecord.compilerPath,
                compilerRevision: typeof rawRecord.compilerRevision === "string" ? rawRecord.compilerRevision : undefined,
                extraArgs: (rawRecord.extraArgs as unknown[]).filter((arg: unknown): boolean => typeof arg === "string") as string[],
                cppStandard: typeof rawRecord.cppStandard === "string" ? rawRecord.cppStandard : undefined,
                dependencies: Array.isArray(rawRecord.dependencies)
                    ? (rawRecord.dependencies as unknown[]).filter((dependency: unknown): boolean => typeof dependency === "string") as string[]
                    : [],
                fingerprint: rawRecord.fingerprint,
                unresolvedIncludes: Array.isArray(rawRecord.unresolvedIncludes)
                    ? (rawRecord.unresolvedIncludes as unknown[]).filter((includeName: unknown): boolean => typeof includeName === "string") as string[]
                    : [],
                implicitHeaders: rawRecord.implicitHeaders === null ? null : stringList(rawRecord.implicitHeaders),
                missingImplicitHeaders: stringList(rawRecord.missingImplicitHeaders),
                implicitFingerprint: typeof rawRecord.implicitFingerprint === "string" ? rawRecord.implicitFingerprint : undefined
            };
        }
    }
    return { units, failedSources, failedUnitRecords };
}

/**
 * Read the generation metadata from the target directory. Returns undefined
 * when no metadata file exists (first generation or user-supplied files).
 */
async function readGenerationMetadata(targetDir: string): Promise<ModuleGenerationMetadata | undefined> {
    try {
        const content: string = await fs.promises.readFile(path.join(targetDir, metadataFileName), "utf8");
        return sanitizeGenerationMetadata(JSON.parse(content));
    } catch {
        return undefined;
    }
}

/**
 * Write the generation metadata to the target directory -- as a whole.
 * The JSON goes to a temporary file in the lock directory this run holds
 * (on the same volume) and is then renamed over the metadata file: a
 * rename within a directory replaces the file in one step, so a reader
 * always sees either the previous or the new metadata, complete. A plain
 * write truncates the file first: another window reads the metadata
 * before it acquires the lock (for the implicit headers to watch, say),
 * and could find it half written -- a failed JSON read is taken for no
 * metadata, the recorded watchers are dropped, and a generation that then
 * skips every unit writes nothing back to restore them.
 *
 * When the file cannot be replaced -- another program holds it open
 * without sharing its deletion, which Windows allows -- its content is
 * written over instead: a torn read is possible then, but losing the
 * record altogether would be worse.
 */
async function writeGenerationMetadata(targetDir: string, lockPath: string, metadata: ModuleGenerationMetadata): Promise<void> {
    const metadataFile: string = path.join(targetDir, metadataFileName);
    const content: string = JSON.stringify(metadata, null, 2);
    const temporaryFile: string = path.join(lockPath, `${metadataFileName}.tmp`);
    await fs.promises.writeFile(temporaryFile, content, "utf8");
    try {
        await fs.promises.rename(temporaryFile, metadataFile);
    } catch {
        await fs.promises.unlink(temporaryFile).catch((): undefined => undefined);
        await fs.promises.writeFile(metadataFile, content, "utf8");
    }
}

/**
 * A hash of the generation metadata file's CONTENT (an empty string when it
 * does not exist). The content changes whenever outputs, unit records, or
 * failure lists change -- including when ANOTHER process completed a
 * generation -- so callers use it to detect externally completed
 * generations and refresh open documents even when their own run compiled
 * nothing (an all-skip run writes back an identical metadata content, so a
 * stable hash means nothing changed).
 */
export async function getGenerationMetadataHash(targetDir: string): Promise<string> {
    const content: string | undefined = await fs.promises.readFile(path.join(targetDir, metadataFileName), "utf8")
        .catch(() => undefined);
    return content === undefined ? "" : createHash("sha1").update(content).digest("hex");
}

/**
 * Resolve a compiler command to an executable file on disk so its revision
 * can be fingerprinted, the way the compiler invocation resolves it (see
 * invokeCompiler, which runs it with targetDir as its working directory):
 * absolute paths are used directly; path-qualified RELATIVE commands
 * ("./eccp", "tools/eccp") resolve against targetDir, not against the
 * extension host's working directory; bare command names are located on
 * PATH (honoring PATHEXT on Windows) -- except on Windows, where both
 * cmd.exe and CreateProcess search the working directory before PATH. A
 * candidate must be executable -- on Linux and macOS a regular file this
 * user may execute --, so the search goes on past a file of that name that
 * is not, as it does when the command is spawned. A relative entry of PATH
 * is resolved against targetDir, like a relative command.
 */
async function resolveCompilerExecutablePath(compilerPath: string, targetDir: string): Promise<string | undefined> {
    if (path.isAbsolute(compilerPath)) {
        return compilerPath;
    }
    if (compilerPath.includes("/") || compilerPath.includes("\\")) {
        return path.resolve(targetDir, compilerPath);
    }
    const extensions: string[] = process.platform === "win32" && path.extname(compilerPath) === ""
        ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => ext.length > 0)
        : [""];
    // A candidate on PATH must be what the platform can execute: a regular
    // file everywhere, and on Linux and macOS -- where a regular file is
    // not necessarily executable -- one this user may execute. Otherwise a
    // non-executable file of that name in an earlier directory would be
    // taken for the compiler, and the invocation would fail with EACCES
    // instead of the search going on, as it does when the command is
    // spawned. (A path-qualified command is not searched for by the
    // platform either: it is taken as it is, see above.)
    const isExecutableFileAt: (candidate: string) => Promise<boolean> = async (candidate): Promise<boolean> => {
        try {
            const stat: fs.Stats = await fs.promises.stat(candidate);
            if (!stat.isFile()) {
                return false;
            }
            if (process.platform !== "win32") {
                await fs.promises.access(candidate, fs.constants.X_OK);
            }
            return true;
        } catch {
            return false;
        }
    };
    if (process.platform === "win32") {
        for (const ext of extensions) {
            const candidate: string = path.join(targetDir, `${compilerPath}${ext}`);
            if (await isExecutableFileAt(candidate)) {
                return candidate;
            }
        }
    }
    const envPath: string = process.env.PATH ?? "";
    // A RELATIVE entry of PATH ("./bin") is resolved against targetDir like
    // a relative command is: the compiler's working directory is what it
    // means to the build the command comes from. (Checking it against the
    // extension host's working directory instead could pass over the
    // intended compiler for one further down PATH.) On POSIX an EMPTY entry
    // (PATH holding "::", or ending in ":") is the working directory too:
    // dropped, a bare command would resolve to a later compiler instead of
    // the one in targetDir -- and since the resolved absolute path is what
    // gets launched and fingerprinted, the wrong front end would run.
    const dirs: string[] = envPath.split(path.delimiter)
        .filter((dir: string): boolean => dir.length > 0 || process.platform !== "win32")
        .map((dir: string): string => path.resolve(targetDir, dir));
    for (const dir of dirs) {
        for (const ext of extensions) {
            const candidate: string = path.join(dir, `${compilerPath}${ext}`);
            if (await isExecutableFileAt(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}

/**
 * Compute a revision fingerprint for the configured compiler executable
 * (resolved real path, size, modification time, and content SHA-1) so that
 * rebuilding or upgrading the compiler at the same path invalidates cached
 * module interface files. The command is resolved against the compiler's
 * working directory (see resolveCompilerExecutablePath). Returns undefined
 * when the executable cannot be located or read.
 */
async function computeCompilerRevision(compilerPath: string, targetDir: string): Promise<string | undefined> {
    const executablePath: string | undefined = await resolveCompilerExecutablePath(compilerPath, targetDir);
    if (executablePath === undefined) {
        return undefined;
    }
    let stats: fs.Stats;
    try {
        stats = await fs.promises.stat(executablePath);
        if (!stats.isFile()) {
            return undefined;
        }
    } catch {
        return undefined;
    }
    const realPath: string = await fs.promises.realpath(executablePath).catch(() => path.resolve(executablePath));
    const digest: string | undefined = await new Promise<string | undefined>((resolve: (value: string | undefined) => void) => {
        const hash = createHash("sha1");
        const stream: fs.ReadStream = fs.createReadStream(executablePath);
        stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
        stream.on("error", () => resolve(undefined));
    });
    if (digest === undefined) {
        return undefined;
    }
    return createHash("sha1").update(`${realPath}\0${stats.size}\0${stats.mtimeMs}\0${digest}`).digest("hex");
}

/**
 * Determine whether the given unit record was produced with the current
 * generation configuration. When it does not, the unit is stale (it was
 * produced with a different compiler, compiler revision, arguments, or
 * standard). The standard is compared through the front-end arguments it
 * selects: a changed setting that selects the same arguments (e.g. the
 * default standard cleared when the front end's floor -- C++20 -- was
 * selected already) must not rebuild every unit.
 */
function unitConfigMatches(record: Pick<ModuleUnitGenerationRecord, "compilerPath" | "compilerRevision" | "extraArgs" | "cppStandard">,
    options: ModuleCompilerOptions, compilerRevision: string | undefined): boolean {
    return record.compilerPath === options.compilerPath
        && record.compilerRevision === compilerRevision
        && JSON.stringify(record.extraArgs) === JSON.stringify(options.extraArgs)
        && JSON.stringify(getEdgStandardArgs(record.cppStandard)) === JSON.stringify(getEdgStandardArgs(options.cppStandard));
}

/**
 * Remove the module interface files whose owning sources were actually
 * removed. Only files that were generated by this extension (tracked in the
 * metadata, with their owning source) are considered: an output is removed
 * when its recorded source no longer exists, or when the source belongs to
 * this workspace's interface units and no longer produces that module (the
 * module was renamed or removed). A file that no longer matches its
 * recorded output identity was REPLACED (by the user, or by another
 * workspace sharing the directory): the obsolete ownership record is
 * discarded, but the replacement file is left alone. Outputs of another
 * workspace sharing the same directory are preserved (their sources still
 * exist), as are module interface files supplied by the user (never
 * tracked). The recorded file names are validated ".eifc" basenames (see
 * sanitizeGenerationMetadata), so a workspace-provided metadata entry can
 * never reach a path outside the module directory.
 */
/** The outcome of the orphan cleanup. */
interface OrphanCleanupResult {
    /** The module interface files that were removed. */
    removed: string[];
    /**
     * The orphaned outputs that could not be removed because another
     * process keeps them in use (see ModuleFileGenerationResult.outputsInUse),
     * with their ownership records: the records are kept so that the next
     * generation removes the files once they are released.
     */
    inUse: { sourcePath: string; record: ModuleUnitGenerationRecord }[];
    /** Whether the generation lock was lost before an orphan could be removed. */
    lockLost?: boolean;
}

/**
 * Whether the given error means that another process keeps a file from being
 * replaced (written, deleted, or renamed over): the sharing violations
 * Windows reports for a file that is open elsewhere without permitting
 * writers -- e.g. a file the IntelliSense engine keeps mapped.
 */
function isSharingViolation(error: unknown): boolean {
    const code: string | undefined = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

/**
 * Whether another process keeps the given file from being replaced,
 * determined by asking for write access to it (and releasing it at once).
 */
export async function isFileInUse(filePath: string): Promise<boolean> {
    let handle: fs.promises.FileHandle | undefined;
    try {
        handle = await fs.promises.open(filePath, "r+");
    } catch (error) {
        return isSharingViolation(error);
    }
    try {
        await handle.close();
    } catch {
        // Nothing to do: the file was not in use.
    }
    return false;
}

/** How long to wait for files to be released after the process holding them was asked to stop. */
export const moduleFileServerReleaseTimeoutMs: number = 5000;

/**
 * How soon an output that a stop attempt found still in use -- it is held
 * by another process -- is tried again: the period doubles with each further
 * futile stop attempt, up to the maximum. A transient holder (a scanner, an
 * indexer) thus delays the regeneration by seconds, while a persistent one
 * (another window's language server) costs a handful of restarts that grow
 * further apart instead of an endless cycle.
 */
export const externalLockFirstRetryMs: number = 30000;
export const externalLockMaxRetryMs: number = 10 * 60 * 1000;

/** The retry period after the given number of consecutive futile stop attempts (see externalLockFirstRetryMs). */
export function externallyLockedOutputRetryMs(futileStopAttempts: number): number {
    return Math.min(externalLockFirstRetryMs * 2 ** Math.max(0, futileStopAttempts - 1), externalLockMaxRetryMs);
}

/** Which of the outputs found in use justify stopping the language server, and how long to wait otherwise. */
export interface OutputLockPlan {
    /** The outputs a stop can release: they were not found locked with the language server stopped within the retry period. */
    stopFor: string[];
    /** The outputs held by another process, for which a stop would be futile. */
    waitFor: string[];
    /** When to request an ordinary generation for the waited-for outputs (their earliest retry), or undefined. */
    retryInMs: number | undefined;
}

/**
 * Plans the reaction to outputs a generation found in use. An output that
 * was in use even with the language server stopped (see
 * externallyLockedOutputRetryMs) is held by another process: stopping the
 * language server again cannot release it, and -- since the clients are
 * recreated after a stop, and the recreated client's startup generation
 * finds the output in use too -- would restart the language server again
 * and again without any further edit. Such an output holds back the stop
 * until its retry period has passed.
 *
 * @param outputsInUse The outputs the generation found in use.
 * @param externallyLockedSince When each output was last found in use with the language server stopped (ms).
 * @param retryMs How long an output holds back a stop after it was found locked with the language server stopped.
 */
export function planOutputLockRetry(outputsInUse: readonly string[], externallyLockedSince: ReadonlyMap<string, number>, now: number, retryMs: number): OutputLockPlan {
    const plan: OutputLockPlan = { stopFor: [], waitFor: [], retryInMs: undefined };
    for (const output of outputsInUse) {
        const lockedSince: number | undefined = externallyLockedSince.get(output);
        const remainingMs: number = lockedSince === undefined ? 0 : lockedSince + retryMs - now;
        if (remainingMs <= 0) {
            plan.stopFor.push(output);
        } else {
            plan.waitFor.push(output);
            plan.retryInMs = plan.retryInMs === undefined ? remainingMs : Math.min(plan.retryInMs, remainingMs);
        }
    }
    return plan;
}

/**
 * Waits (bounded) until none of the given files is in use any more -- e.g.
 * after the process that holds them was asked to stop, which returns before
 * it has necessarily exited. Returns whether all of them were released.
 */
export async function waitForFilesReleased(files: readonly string[], timeoutMs: number): Promise<boolean> {
    const deadline: number = Date.now() + timeoutMs;
    do {
        let anyInUse: boolean = false;
        for (const file of files) {
            if (await isFileInUse(file)) {
                anyInUse = true;
                break;
            }
        }
        if (!anyInUse) {
            return true;
        }
        await new Promise<void>((resolve: () => void) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return false;
}

async function removeOrphanedModuleFiles(targetDir: string, currentModuleFileKeys: Set<string>, interfaceFilePaths: Set<string>,
    metadata: ModuleGenerationMetadata | undefined, lock: GenerationLock, caseInsensitiveModuleFiles: boolean,
    deferExistingOutputs: boolean, log: (message: string) => void): Promise<OrphanCleanupResult> {
    const removed: string[] = [];
    const inUse: OrphanCleanupResult["inUse"] = [];
    if (!metadata) {
        return { removed, inUse };
    }
    for (const [sourcePath, record] of Object.entries(metadata.units)) {
        let orphaned: boolean = false;
        if (!fs.existsSync(sourcePath)) {
            orphaned = true;
        } else if (interfaceFilePaths.has(sourcePath)
            && !currentModuleFileKeys.has(moduleFileNameKey(record.file, caseInsensitiveModuleFiles))) {
            // The source is one of this workspace's units but no longer
            // produces this module. The file names are compared with the
            // file system's semantics: on a case-insensitive file system, a
            // record's "Math.eifc" and a unit's current "math.eifc" are the
            // same file.
            orphaned = true;
        }
        if (orphaned) {
            const filePath: string = path.join(targetDir, record.file);
            const isRecordedOutput: boolean = record.outputIdentity === undefined
                || await outputIdentityMatches(filePath, record.outputIdentity);
            if (!isRecordedOutput) {
                // The file was replaced since this extension recorded it
                // (by the user, or by another workspace -- including a
                // replacement with different contents preserving the size
                // and mtime): it is not this extension's output anymore.
                // Discard the ownership record (the metadata is rewritten
                // without it), but leave the replacement file alone.
                log(`discarding the ownership record of the replaced module interface file: ${record.file} (its source no longer exists, but the file was replaced)`);
                continue;
            }
            if (deferExistingOutputs && fs.existsSync(filePath)) {
                // The file may be mapped by the running language server
                // (Linux and macOS, see deferExistingOutputs). Unlinking
                // it would succeed there -- and the engine would keep
                // serving the old exports from its mapping for the rest of
                // its life. It is reported like an output in use, and its
                // record kept: the generation with the language server
                // stopped removes it.
                inUse.push({ sourcePath, record });
                log(`deferring removal of the orphaned module interface file: ${record.file} (its source no longer exists; it may be mapped by the running language server)`);
                continue;
            }
            // Verify lock ownership before unlinking an orphaned output: a
            // takeover during source scanning or identity hashing means
            // another process owns the directory now.
            if (!await writeGenerationLockHeartbeat(lock)) {
                return { removed, inUse, lockLost: true };
            }
            try {
                await fs.promises.unlink(filePath);
                removed.push(filePath);
                log(`removed orphaned module interface file: ${record.file} (its source no longer exists)`);
            } catch (error) {
                if (isSharingViolation(error)) {
                    // The file is in use by another process: report it, and
                    // keep the ownership record for the next generation.
                    inUse.push({ sourcePath, record });
                    log(`could not remove the orphaned module interface file: ${record.file} (it is in use by another process)`);
                }
                // Otherwise the file may already be gone; nothing to do.
            }
        }
    }
    return { removed, inUse };
}

/**
 * Compile the given module interface units with the front end described by
 * options, writing the .eifc module interface files into targetDir (which
 * must be on the module search path). Files whose module interface file is
 * already up to date are skipped. Runs the compilations sequentially; each
 * compilation is subject to a timeout.
 *
 * Cache invalidation covers the interface sources, their dependencies
 * (included headers and imported module files), and the generation
 * configuration (compiler, arguments, and standard): when the configuration
 * changes, all module interface files are regenerated. The forced staleness
 * applies only until each unit is first compiled with the new configuration;
 * normal dependency-based freshness checks resume for subsequently compiled
 * units. Units whose compilation failed are retried on the next run (tracked
 * in the metadata) even when the configuration matches, because a failed
 * compilation can leave a partial module interface file whose fresh
 * timestamp would otherwise make the unit look up to date; partial outputs
 * written by a failed compilation are removed.
 *
 * Units are compiled in multiple passes: a unit whose imported module has not
 * been generated yet fails in an earlier pass and is retried once other units
 * have been compiled (missing module files are fatal for the front end), so
 * the passes continue while compilations succeed. All units (both up-to-date
 * and already generated ones) are re-checked after each pass in which
 * something was regenerated, because a regenerated dependency makes them
 * stale again. The re-checks only rebuild units whose actual dependencies
 * changed: the conservative regeneration for unresolved dependencies (an
 * include that resolves to no file, or an imported module interface file that
 * does not exist) applies once per run, so a unit that was already compiled
 * in the run is not recompiled again just because its freshness cannot be
 * fully established (e.g. an include inside `#if 0`).
 *
 * Module interface files whose sources no longer exist are removed (only
 * those previously generated by this extension; user-supplied files are
 * preserved). The metadata tracks ownership: only files that were
 * successfully compiled by this extension are claimed, so user-supplied
 * module interface files are never deleted by orphan cleanup.
 *
 * The generation is coordinated across extension host processes with a lock
 * directory in the target directory: when another live VS Code window is
 * generating into the same directory, the run is skipped (its outputs serve
 * both windows), and an abandoned lock (a crashed holder) is taken over.
 */
export async function generateModuleFiles(options: ModuleCompilerOptions, interfaceFilePaths: string[], targetDir: string,
    log: (message: string) => void): Promise<ModuleFileGenerationResult> {

    await fs.promises.mkdir(targetDir, { recursive: true });
    // Coordinate the writers across extension host processes: two VS Code
    // windows can open the same workspace (or configure the same module
    // search directory), and their in-process generation chains cannot see
    // each other. Within a process, the caller serializes the runs; across
    // processes, this lock does.
    const lock: GenerationLock | undefined = await acquireGenerationLock(targetDir, log);
    if (lock === undefined) {
        // Another live process is generating into the same directory: skip
        // this run (its outputs serve this workspace too) and retry later.
        // No output was examined (see ModuleFileGenerationResult.outputsInUse)
        // and nothing was written: the caller takes the outputs as they are
        // now for its own -- so that what the other process wrote meanwhile
        // is noticed as replaced from outside, not absorbed into its state
        // as if it were this run's.
        return { generated: [], skipped: [...interfaceFilePaths], failed: [], removed: [], lockContended: true, touchedOutputs: [] };
    }
    // The staging directory of this run (see GenerationStaging): removed
    // when the run is over, however it ends.
    const staging: GenerationStaging = {};
    try {
        return await runGeneration(options, interfaceFilePaths, targetDir, log, lock, staging);
    } finally {
        await releaseGenerationLock(lock);
        if (staging.dir !== undefined) {
            await fs.promises.rm(staging.dir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

/**
 * The actual generation, run while holding the generation lock (see
 * generateModuleFiles). lock is the held lock INSTANCE: heartbeat updates
 * and the release are bound to its identity, so a takeover is detected and
 * the run aborts instead of writing to a directory owned by another
 * process. staging is the run's staging directory for compiled module
 * interface files (see stagingDirPrefix).
 */
async function runGeneration(options: ModuleCompilerOptions, interfaceFilePaths: string[], targetDir: string,
    log: (message: string) => void, lock: GenerationLock, staging: GenerationStaging): Promise<ModuleFileGenerationResult> {

    // Staging directories left behind by an earlier run that crashed (or
    // was killed while its compiler wrote into one) are garbage: this run
    // holds the lock, so nothing else is generating into this directory.
    await removeStaleStagingDirectories(targetDir);
    // The outputs found in use are kept separately: they are reported only
    // by a run that ran to completion -- one that lost the generation lock
    // did not examine every output (see abortOnLostLock and
    // ModuleFileGenerationResult.outputsInUse).
    const result: ModuleFileGenerationResult = { generated: [], skipped: [], failed: [], removed: [] };
    const outputsInUse: string[] = [];
    // The module interface files in the output directory this run writes or
    // removes (see ModuleFileGenerationResult.touchedOutputs).
    const touchedOutputs: string[] = [];
    // Units whose compilation this run did not attempt because their module
    // interface file is in use (see outputsInUse): neither compiled nor
    // failed, they keep the record of their last successful generation --
    // with the configuration that output was built in (see the metadata
    // written at the end of the run).
    const deferredUnits: Set<string> = new Set<string>();
    // Units whose staged rebuild this run compared with their existing
    // output (see below): once. A rebuild that differed deferred the unit,
    // and compiling it again in a later pass would only find the same.
    const comparedWithExistingOutput: Set<string> = new Set<string>();
    // Units whose staged rebuild turned out IDENTICAL to their existing
    // output: the output stayed as it was (nothing to publish, nothing to
    // defer), and the unit is not reported as generated -- nothing changed
    // for the language server.
    const rebuiltUnchangedUnits: Set<string> = new Set<string>();
    const metadata: ModuleGenerationMetadata | undefined = await readGenerationMetadata(targetDir);
    // Units whose compilation failed in the last generation: they are
    // invalid until they compile successfully, because a failed
    // compilation can leave a newly written or partial module interface
    // file whose fresh timestamp would otherwise make the unit look up
    // to date.
    const failedPreviously: Set<string> = new Set<string>(metadata?.failedSources ?? []);

    // Collect the module names of the current interface units (used for
    // orphan cleanup and the output verification). A source whose module
    // declaration is conditionally ambiguous (multiple potentially-active
    // declarations -- see parseModuleFileCandidates) gets the PREDICTED
    // name: the recorded output's name when the record's name is among the
    // candidates (the same configuration selects the same branch), else the
    // first candidate. When the compiler then produces a different
    // candidate's file, the output adoption below adopts it as the unit's
    // actual output.
    // Collect the module names of the current interface units (used for the
    // orphan cleanup, as file-system-aware keys -- see moduleFileNameKey).
    // The case sensitivity is that of the file system holding the target
    // directory (see isCaseInsensitiveDirectory): macOS's default volumes
    // are case-insensitive like Windows file systems.
    const caseInsensitiveModuleFiles: boolean = await isCaseInsensitiveDirectory(targetDir);
    const currentModuleFileKeys: Set<string> = new Set<string>();
    const moduleFileNames: Map<string, string> = new Map<string, string>();
    // All the module interface file names each unit's declaration could
    // produce (every candidate, in file-name spelling): the output
    // verification, the output adoption, and the failure cleanup consider
    // all of them, not only the predicted one.
    const moduleCandidates: Map<string, string[]> = new Map<string, string[]>();
    const ambiguousModuleUnits: Set<string> = new Set<string>();
    for (const interfaceFilePath of interfaceFilePaths) {
        const source: string = await fs.promises.readFile(interfaceFilePath, "utf8").catch(() => "");
        const candidates: string[] = parseModuleFileCandidates(source);
        if (candidates.length === 0) {
            continue;
        }
        moduleCandidates.set(interfaceFilePath, candidates);
        let moduleFileName: string = candidates[0];
        if (candidates.length > 1) {
            ambiguousModuleUnits.add(interfaceFilePath);
            const recordedName: string | undefined = metadata?.units?.[interfaceFilePath]?.file;
            const recordedBaseName: string | undefined = recordedName?.endsWith(".eifc")
                ? recordedName.substring(0, recordedName.length - 5) : undefined;
            if (recordedBaseName !== undefined && candidates.includes(recordedBaseName)) {
                moduleFileName = recordedBaseName;
            }
        }
        currentModuleFileKeys.add(moduleFileNameKey(`${moduleFileName}.eifc`, caseInsensitiveModuleFiles));
        moduleFileNames.set(interfaceFilePath, moduleFileName);
    }

    // Remove module interface files whose owning sources were actually
    // removed (outputs of another workspace sharing the directory are
    // preserved).
    const orphanCleanup: OrphanCleanupResult = await removeOrphanedModuleFiles(
        targetDir, currentModuleFileKeys, new Set<string>(interfaceFilePaths), metadata, lock, caseInsensitiveModuleFiles,
        options.deferExistingOutputs === true, log);
    result.removed = orphanCleanup.removed;
    touchedOutputs.push(...orphanCleanup.removed);
    if (orphanCleanup.lockLost) {
        log("module interface file generation aborted: the generation lock was taken over by another process");
        return {
            generated: [],
            skipped: [...interfaceFilePaths],
            failed: [],
            removed: orphanCleanup.removed,
            lockContended: true,
            touchedOutputs
        };
    }
    // The orphaned outputs that are in use are reported like the outputs a
    // compilation could not replace (see outputsInUse); their records are
    // kept, so that the next generation removes the files once released.
    const inUseOrphanRecords: Map<string, ModuleUnitGenerationRecord> = new Map<string, ModuleUnitGenerationRecord>();
    for (const inUseOrphan of orphanCleanup.inUse) {
        outputsInUse.push(path.join(targetDir, inUseOrphan.record.file));
        inUseOrphanRecords.set(inUseOrphan.sourcePath, inUseOrphan.record);
    }

    // The generation configuration is tracked per unit: a unit whose record
    // was produced with a different configuration (compiler, compiler
    // revision, arguments, or standard) is stale. This also covers outputs
    // preserved from another workspace sharing the directory when this
    // workspace's configuration later matches the other's last writer: the
    // unit's own record still reflects the configuration it was actually
    // built with. The forced staleness only applies to units that have not
    // yet been compiled with the current configuration: after a successful
    // compilation, normal dependency-based freshness checks resume for that
    // unit.
    const compilerRevision: string | undefined = await computeCompilerRevision(options.compilerPath, targetDir);
    let configChangedCount: number = 0;
    for (const interfaceFilePath of interfaceFilePaths) {
        const record: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
        if (record !== undefined && !unitConfigMatches(record, options, compilerRevision)) {
            ++configChangedCount;
        }
    }
    if (configChangedCount > 0) {
        log(`module interface file generation configuration changed; regenerating ${configChangedCount} module interface file(s)`);
    }

    // "--cpfe_only" runs the front end only. The module interface file is
    // written by the front end, so stopping there leaves its contents
    // unchanged -- the files were verified to be byte-identical to a full
    // compilation's for a range of interfaces -- while skipping the back
    // end, which has no use for IntelliSense, and with it the object file
    // the back end would leave in the output directory (named after the
    // source) on every compilation. "--no_code_gen" is deliberately NOT
    // used: it skips the lowering inside the front end too, and that
    // changes the written interface for some constructs. The by-products
    // that remain (the kept intermediate file, the template instantiation
    // information) are removed after each invocation (see runGeneration).
    //
    // Where the front end writes its module interface file is decided per
    // compilation: into the run's staging directory, when the module the
    // unit builds is known ("--create_module_interface <file>", followed by
    // the configured arguments so that it prevails over an output option
    // of theirs), and the completed file is published with a atomic rename
    // (see stagingDirPrefix); or in place ("--module_interface", the file
    // named by the compiler itself) when it is not. In both cases the
    // compiler runs with the target directory as its working directory, so
    // relative include directories, relative module directories, and the
    // lookup of imported modules are unchanged, and the unit is the last
    // argument.
    const frontEndArgs: string[] = [...getEdgStandardArgs(options.cppStandard), "--modules", "--cpfe_only"];
    const configuredArgs: string[] = [...frontEndArgs, ...options.extraArgs];
    const scanOptions: ModuleDependencyScanOptions = {
        includeDirs: extractIncludeDirs(options.extraArgs),
        preincludeFiles: extractPreincludeFiles(options.extraArgs),
        moduleDirs: extractModuleDirs(options.extraArgs),
        // The content hashes of the units' implicit headers, shared by the
        // units of this run (see implicitHeadersFingerprint).
        hashCache: new Map<string, string>()
    };
    const everCompiled: Set<string> = new Set<string>();
    const pending: Set<string> = new Set(interfaceFilePaths);
    const lastError: Map<string, string> = new Map<string, string>();
    // The scanned inputs of each unit's latest compilation attempt, so a
    // failed unit's exact input state can be recorded in failedUnitRecords.
    const lastAttemptedInputs: Map<string, InputSnapshot> = new Map<string, InputSnapshot>();
    // The implicit headers each unit's latest compilation attempt found (its
    // preprocess-only pass's answer, null: none), and whether it was asked
    // for them: what a FAILED attempt records (see
    // FailedUnitRecord.implicitHeaders), so that its headers stay watched.
    const lastAttemptedImplicitHeaders: Map<string, { answer: string[] | null; asks: boolean }> = new Map<string, { answer: string[] | null; asks: boolean }>();
    // The content hashes of those headers as each attempt's compilation
    // consumed them, read before its compiler ran (see
    // implicitHeadersFingerprintConsumed): what a failed attempt records.
    const lastAttemptedImplicitHashes: Map<string, ReadonlyMap<string, string | undefined>> = new Map<string, ReadonlyMap<string, string | undefined>>();
    // Units that failed in the preceding stopped-server generation and whose
    // inputs and configuration are still identical on disk during a startup
    // run with assumeUnknownDependenciesUnchanged: skipped without deferring
    // (avoiding a restart loop) while preserving their failedSources entry.
    const unchangedFailedUnits: Set<string> = new Set<string>();
    // Whether this run may take a unit's inputs as unchanged since the
    // stopped-server generation (assumeUnknownDependenciesUnchanged): not
    // for a unit that generation left deferred (deferredUnits) -- its
    // regeneration is still pending, and skipping it here as unchanged
    // would neither defer it again nor keep its retry.
    const inputsAssumedUnchanged: (interfaceFilePath: string) => boolean = (interfaceFilePath: string): boolean =>
        options.assumeUnknownDependenciesUnchanged === true
        && (options.deferredUnits === undefined || !options.deferredUnits.includes(interfaceFilePath));
    // The resolved dependency identities used by each successful
    // compilation in this run: subsequent re-checks and the metadata
    // compare against them, so a resolution change after a unit's
    // compilation (e.g. its preferred header deleted in favor of a
    // fallback while other units compile) still rebuilds it and is not
    // silently recorded.
    const lastSuccessfulDependencies: Map<string, string[]> = new Map<string, string[]>();
    // The input fingerprints of each successful compilation in this run:
    // the staleness check compares against them so a content change cannot
    // be masked by misleading modification times.
    const lastSuccessfulFingerprints: Map<string, string> = new Map<string, string>();
    // The unresolved include sets of each successful compilation in this
    // run: a stable set (system headers) does not make the unit stale on
    // the next run's first check.
    const lastSuccessfulUnresolvedIncludes: Map<string, string[]> = new Map<string, string[]>();
    // The implicit headers of each unit's latest successful compilation in
    // this run (see ModuleUnitGenerationRecord.implicitHeaders): the
    // re-checks compare the recorded fingerprint with them included.
    const lastSuccessfulImplicitHeaders: Map<string, string[] | null> = new Map<string, string[] | null>();
    // The implicit headers each of those compilations recorded as missing
    // (see ModuleUnitGenerationRecord.missingImplicitHeaders).
    const lastSuccessfulMissingImplicitHeaders: Map<string, string[]> = new Map<string, string[]>();
    // The state of every implicit header the run recorded, as its unit's
    // compilation consumed it (see
    // ModuleFileGenerationResult.recordedImplicitHeaderStamps).
    const recordedImplicitHeaderStamps: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
    // Units whose inputs (source or dependencies) changed while their
    // compiler was running: their output (if any) was produced from the old
    // inputs and must be recompiled.
    const inputsChanged: Set<string> = new Set<string>();
    // Units whose module interface file was overwritten (or removed) by the
    // compilation of a DUPLICATE declaration -- a collision that is only
    // detectable after the duplicate compiled, because its declaration is
    // conditionally ambiguous. The files are named only by module name, so
    // the duplicate's compilation replaced the owner's output: the owner is
    // regenerated in the next pass, so the first declaration's interface --
    // not the duplicate's -- is the one left on disk.
    const outputOverwritten: Set<string> = new Set<string>();
    // Each pass must compile at least one unit for another pass to run.
    const maxPasses: number = interfaceFilePaths.length + 1;

    // The abort result for a run whose generation lock was taken over: the
    // units compiled so far are reported, the remaining ones are skipped
    // (not failed -- they were preempted, not broken), the result is marked
    // as contended so the caller retries, and no metadata is written (the
    // lock's new owner owns the directory now).
    const abortOnLostLock: () => ModuleFileGenerationResult = (): ModuleFileGenerationResult => {
        log("module interface file generation aborted: the generation lock was taken over by another process");
        result.generated = Array.from(everCompiled);
        for (const pendingUnit of pending) {
            if (!everCompiled.has(pendingUnit) && !lastError.has(pendingUnit)
                && !result.failed.some(failure => failure.file === pendingUnit)
                && !result.skipped.includes(pendingUnit)) {
                result.skipped.push(pendingUnit);
            }
        }
        for (const deferredUnit of deferredUnits) {
            if (!everCompiled.has(deferredUnit)
                && !result.failed.some(failure => failure.file === deferredUnit)
                && !result.skipped.includes(deferredUnit)) {
                result.skipped.push(deferredUnit);
            }
        }
        result.lockContended = true;
        result.touchedOutputs = [...touchedOutputs];
        // The outputs of the units this run did not reach were not examined,
        // so the outputs found in use so far are an incomplete list: none is
        // reported, rather than let the caller take the list for complete
        // (see ModuleFileGenerationResult.outputsInUse).
        return result;
    };

    // Units whose module name is also declared by an earlier unit of this
    // workspace: the module interface files are named only by module name,
    // so importing code cannot distinguish the outputs -- the duplicate
    // units are reported as failures (the first declaration wins) so the
    // user can see why an importer resolves the wrong module, and they are
    // not compiled. Only CERTAIN names are considered here: a unit whose
    // declaration is conditionally ambiguous resolves to its actual output
    // name only after compilation (the inactive branch's name is not what
    // the compiler produces), so ambiguous units are checked against the
    // RESOLVED names after they compile (see resolvedModuleFileNames).
    const resolvedModuleFileNames: Map<string, string> = new Map<string, string>();
    {
        const firstUnitOfCertainModuleFile: Map<string, string> = new Map<string, string>();
        for (const interfaceFilePath of interfaceFilePaths) {
            if (ambiguousModuleUnits.has(interfaceFilePath)) {
                continue;
            }
            const moduleFileName: string | undefined = moduleFileNames.get(interfaceFilePath);
            if (moduleFileName === undefined) {
                continue;
            }
            const moduleFile: string = `${moduleFileName}.eifc`;
            // The map is keyed with the file system's semantics (see
            // moduleFileNameKey): on a case-insensitive file system,
            // "Math.eifc" and "math.eifc" are the same file although the
            // module names differ, so the later declaration is a duplicate
            // of the earlier one's output.
            const firstUnit: string | undefined = firstUnitOfCertainModuleFile.get(moduleFileNameKey(moduleFile, caseInsensitiveModuleFiles));
            if (firstUnit === undefined) {
                firstUnitOfCertainModuleFile.set(moduleFileNameKey(moduleFile, caseInsensitiveModuleFiles), interfaceFilePath);
            } else {
                const duplicateError: string = duplicateModuleError(moduleFile, firstUnit);
                result.failed.push({ file: interfaceFilePath, error: duplicateError });
                // The lastError entry keeps the unit out of the pending
                // re-add loop (it must not be compiled in a later pass);
                // the failure itself is already recorded above.
                lastError.set(interfaceFilePath, duplicateError);
                pending.delete(interfaceFilePath);
                log(`module interface file generation failed for ${interfaceFilePath}: ${duplicateError}`);
            }
        }
    }

    // Whether a compilation of this run ignored the request to write its
    // output into the staging directory (see stagingDirPrefix) and wrote
    // into the output directory instead: the remaining units are compiled in
    // place then, where that compiler's behavior is known.
    let compilerIgnoresOutputRequest: boolean = false;
    // Whether a compilation of this run wrote the staged file it was asked
    // for: the compiler is known to honor the request from then on, and the
    // existing outputs need no longer be moved aside for protection before
    // a staged compilation (see moveCandidateOutputsAside) -- the output is
    // not touched before it is replaced by a single rename. Unknown
    // (undefined) until a compilation answered it -- in this run, or in an
    // earlier one with the very same compiler (see
    // honorsOutputRequestByCompilerRevision).
    let compilerHonorsOutputRequest: boolean | undefined = compilerRevision === undefined
        ? undefined : honorsOutputRequestByCompilerRevision.get(compilerRevision);
    // Whether the preprocess-only pass (see the ambiguous declarations) was
    // answered as such by this run's compiler: until it was, the probe may
    // compile instead, and the existing outputs are protected like before
    // an in-place compilation.
    let preprocessPassHonored: boolean = false;

    // On Windows the processes a compiler leaves behind are tracked through
    // a helper of this process (see processTree.ts). It takes a moment to
    // come up, and a wrapper that returns right away while a detached
    // process finishes its work lives only a few hundred milliseconds: the
    // helper is up before the first compiler starts, so that it watches
    // from the first invocation on. When it does not come up, nothing is
    // known about such processes.
    if (process.platform === "win32") {
        await WindowsProcessTree.shared.whenReady();
    }

    for (let pass = 0; pass < maxPasses && pending.size > 0; ++pass) {
        let compiledThisPass = 0;

        for (const interfaceFilePath of interfaceFilePaths) {
            if (!pending.has(interfaceFilePath)) {
                continue;
            }
            // A unit needs compilation when its own record's configuration
            // changed or it has no record (nothing known produced its
            // current output), or when its module file needs regeneration
            // based on timestamps. Once a unit has been successfully
            // compiled, the configuration-based staleness no longer applies
            // to it, and unresolved dependencies (an include that resolves
            // to no file, or an imported module interface file that does
            // not exist) no longer invalidate it: the conservative
            // unresolved-dependency regeneration applies once per run, so
            // the re-checks performed after a pass only rebuild a unit when
            // an actual dependency changed (a file newer than its module
            // interface file). This keeps a pass from recompiling units
            // whose freshness cannot be established (e.g. an include inside
            // `#if 0`) over and over again.
            //
            // A unit whose most recent compilation attempt failed (in this
            // run or in the previous one) always needs compilation: the
            // failed compiler may have left a partial module interface file
            // whose fresh timestamp must not make the unit look up to date
            // (which would drop the recorded failure and skip the retry).
            const everCompiledThisRun: boolean = everCompiled.has(interfaceFilePath);
            const previousRecord: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
            // When this run follows a stopped-server generation with no
            // intervening requests (assumeUnknownDependenciesUnchanged), a
            // unit that just failed in that run may still have its previous
            // .eifc on disk. Validate every input revision on disk against
            // the failed attempt's snapshot: if nothing changed, skip
            // retrying it on this startup run (retaining its failedSources
            // record for the next ordinary run) instead of re-deferring it
            // into an endless language-server restart loop.
            if (failedPreviously.has(interfaceFilePath) && !everCompiledThisRun && !lastError.has(interfaceFilePath)
                && !inputsChanged.has(interfaceFilePath) && !outputOverwritten.has(interfaceFilePath)
                && inputsAssumedUnchanged(interfaceFilePath)) {
                const failedRecord: FailedUnitRecord | undefined = metadata?.failedUnitRecords?.[interfaceFilePath];
                if (failedRecord !== undefined && unitConfigMatches(failedRecord, options, compilerRevision)) {
                    const currentScan: LocalDependencyScan = await collectLocalDependencies(
                        interfaceFilePath, targetDir, scanOptions.includeDirs ?? [], scanOptions.preincludeFiles ?? [],
                        scanOptions.moduleDirs ?? [], moduleFileNames.get(interfaceFilePath));
                    const depsMatch: boolean = [...currentScan.dependencies].sort().join("\0")
                        === [...failedRecord.dependencies].sort().join("\0");
                    const fingerprintMatches: boolean = inputFingerprint(interfaceFilePath, currentScan) === failedRecord.fingerprint;
                    const unresolvedMatches: boolean = unresolvedIncludeSetKey(currentScan.unresolvedIncludes)
                        === unresolvedIncludeSetKey(failedRecord.unresolvedIncludes);
                    // The implicit headers of the attempt (see
                    // FailedUnitRecord.implicitHeaders): one that changed or
                    // came back since may be where the error was fixed. Read
                    // as they are now, not through the run's cache: a
                    // replacement that preserved a header's size and
                    // modification time is a change all the same.
                    const implicitHeadersUnchanged: boolean = failedRecord.implicitFingerprint === undefined
                        || await implicitHeadersFingerprint(failedRecord.implicitHeaders ?? [], new Map<string, string>()) === failedRecord.implicitFingerprint;
                    const noneCameBack: boolean = (failedRecord.missingImplicitHeaders ?? []).every((header: string): boolean => !isRegularFile(header));
                    if (depsMatch && fingerprintMatches && unresolvedMatches && implicitHeadersUnchanged && noneCameBack) {
                        unchangedFailedUnits.add(interfaceFilePath);
                        pending.delete(interfaceFilePath);
                        result.skipped.push(interfaceFilePath);
                        continue;
                    }
                }
            }
            // The unit's dependency scan. The staleness check needs it, and
            // so does the compilation when one follows: the compiler is
            // asked about the headers it found through paths of its own
            // when the scan left include names unresolved (see
            // implicitHeadersOf). Scanned once per pass, not once per use.
            const unitScan: LocalDependencyScan = await collectLocalDependencies(
                interfaceFilePath, targetDir, scanOptions.includeDirs ?? [], scanOptions.preincludeFiles ?? [],
                scanOptions.moduleDirs ?? [], moduleFileNames.get(interfaceFilePath));
            const needsCompilation: boolean =
                lastError.has(interfaceFilePath)
                || inputsChanged.has(interfaceFilePath)
                // The unit's output was replaced by a duplicate's
                // compilation: regenerate it (its own last compilation in
                // this run says nothing about the file on disk now).
                || outputOverwritten.has(interfaceFilePath)
                || (previousRecord === undefined && !everCompiledThisRun)
                || (previousRecord !== undefined && !unitConfigMatches(previousRecord, options, compilerRevision) && !everCompiledThisRun)
                || (failedPreviously.has(interfaceFilePath) && !everCompiledThisRun)
                || await moduleFileNeedsRegeneration(interfaceFilePath, targetDir, {
                    ...scanOptions,
                    scan: unitScan,
                    // The predicted module file name (the recorded output's
                    // name for conditionally ambiguous declarations): the
                    // staleness check examines the file this unit actually
                    // produces.
                    moduleFileName: moduleFileNames.get(interfaceFilePath),
                    // unresolvedDependenciesAreStale: !everCompiledThisRun,
                    // A run that may take the inputs of the units with
                    // unknowable dependencies as unchanged (see
                    // ModuleCompilerOptions.assumeUnknownDependenciesUnchanged)
                    // does not apply the conservative staleness either --
                    // except to a unit the stopped-server generation left
                    // deferred.
                    unresolvedDependenciesAreStale: !everCompiledThisRun && !inputsAssumedUnchanged(interfaceFilePath),
                    // The resolved-identity, content, unresolved-set, and
                    // output-identity checks compare against the state of
                    // the last SUCCESSFUL compilation: the ones this run's
                    // snapshot captured, falling back to the record from
                    // the last generation (for the initial check).
                    previousDependencies: lastSuccessfulDependencies.get(interfaceFilePath)
                        ?? (everCompiledThisRun ? undefined : previousRecord?.dependencies),
                    previousFingerprint: lastSuccessfulFingerprints.get(interfaceFilePath)
                        ?? (everCompiledThisRun ? undefined : previousRecord?.fingerprint),
                    previousUnresolvedIncludes: lastSuccessfulUnresolvedIncludes.get(interfaceFilePath)
                        ?? (everCompiledThisRun ? undefined : previousRecord?.unresolvedIncludes),
                    previousImplicitHeaders: lastSuccessfulImplicitHeaders.has(interfaceFilePath)
                        ? lastSuccessfulImplicitHeaders.get(interfaceFilePath)
                        : everCompiledThisRun ? null : previousRecord?.implicitHeaders,
                    previousMissingImplicitHeaders: lastSuccessfulMissingImplicitHeaders.has(interfaceFilePath)
                        ? lastSuccessfulMissingImplicitHeaders.get(interfaceFilePath)
                        : everCompiledThisRun ? undefined : previousRecord?.missingImplicitHeaders,
                    previousOutputIdentity: everCompiledThisRun ? undefined : previousRecord?.outputIdentity
                });
            if (!needsCompilation) {
                pending.delete(interfaceFilePath);
                if (!everCompiled.has(interfaceFilePath)) {
                    result.skipped.push(interfaceFilePath);
                }
                // The unit is up to date, so the module interface file its
                // name predicts is the one it resolves to: register it like
                // a compiled unit's output (see resolvedModuleFileNames). A
                // later, conditionally ambiguous unit may compile to the
                // same file: its owner must be found then -- for its
                // regeneration when the duplicate overwrites its output, and
                // for the cleanup when the duplicate's compilation fails
                // after overwriting it. Unregistered, a skipped owner's file
                // could be deleted by that cleanup without the owner being
                // regenerated, since a pass without a successful compilation
                // is the last one.
                resolvedModuleFileNames.set(interfaceFilePath, `${moduleFileNames.get(interfaceFilePath)}.eifc`);
                continue;
            }
            // The module interface file this unit's compilation would replace
            // must be safely replaceable. The IntelliSense engine keeps a
            // module interface file it has read memory-mapped for the
            // lifetime of its process: on Windows that denies write access,
            // while on Linux/macOS POSIX permits writes and the EDG front end
            // opens the output in binary write mode ("wb"), truncating the
            // file under any live mapping and risking partial reads or
            // SIGBUS. On Windows, sharing violations reveal mapped files
            // directly; on Linux/macOS, when deferExistingOutputs is set
            // (the language server is running), any existing candidate output
            // is deferred and reported through outputsInUse so the caller
            // stops the language server before regenerating.
            const candidates: string[] = moduleCandidates.get(interfaceFilePath) ?? [];
            const predictedModuleFileName: string | undefined = moduleFileNames.get(interfaceFilePath);
            const candidateNames: string[] = candidates.length > 0 ? candidates
                : predictedModuleFileName !== undefined ? [predictedModuleFileName] : [];
            // The unit's existing output that a STAGED rebuild can be
            // compared with before it is replaced (see below): the front end
            // proved in this run that it writes where it is asked to, the
            // module's name is known (so the output is staged), and exactly
            // one existing candidate output is the unit's. Such an output is
            // not deferred up front: with a unit stale on the first check of
            // every run (unknowable dependencies), every header edit of the
            // workspace deferred it, and the language server was stopped for
            // a rebuild that changed nothing. The rebuild is made, and only
            // one that differs from the existing file defers the unit.
            const existingOutputToCompare: string | undefined = options.deferExistingOutputs === true
                && compilerHonorsOutputRequest === true
                && !ambiguousModuleUnits.has(interfaceFilePath)
                && !compilerIgnoresOutputRequest
                && candidateNames.length === 1
                ? path.join(targetDir, `${candidateNames[0]}.eifc`) : undefined;
            const compareBeforeReplacing: boolean = existingOutputToCompare !== undefined
                && (comparedWithExistingOutput.has(interfaceFilePath) || fs.existsSync(existingOutputToCompare));
            const inUseOutputsForUnit: string[] = [];
            if (candidateNames.length > 0 && (process.platform === "win32" || options.deferExistingOutputs === true)) {
                for (const candidateName of candidateNames) {
                    const candidateFile: string = path.join(targetDir, `${candidateName}.eifc`);
                    if (!fs.existsSync(candidateFile)) {
                        continue;
                    }
                    if (options.deferExistingOutputs === true || (process.platform === "win32" && await isFileInUse(candidateFile))) {
                        inUseOutputsForUnit.push(candidateFile);
                    }
                }
            }
            // (A unit already compared in this run is deferred right here: its rebuild differed, and another would only find the same.)
            if (inUseOutputsForUnit.length > 0 && !(compareBeforeReplacing && !comparedWithExistingOutput.has(interfaceFilePath))) {
                for (const inUseOutput of inUseOutputsForUnit) {
                    if (!outputsInUse.includes(inUseOutput)) {
                        outputsInUse.push(inUseOutput);
                    }
                }
                deferredUnits.add(interfaceFilePath);
                pending.delete(interfaceFilePath);
                const fileNames: string = inUseOutputsForUnit.map((file: string): string => path.basename(file)).join(", ");
                log(options.deferExistingOutputs === true
                    ? `deferring replacement of the module interface file of ${path.basename(interfaceFilePath)}: ${fileNames} may be mapped by the running language server`
                    : `cannot replace the module interface file of ${path.basename(interfaceFilePath)}: ${fileNames} is in use by another process`);
                continue;
            }
            // Verify the lock ownership BEFORE each invocation (in addition
            // to the check after it): a takeover that happened while another
            // unit compiled must not let this run write anything further.
            if (!await writeGenerationLockHeartbeat(lock)) {
                return abortOnLostLock();
            }
            // Adopts the given candidate as the unit's module file name: a
            // conditionally ambiguous declaration whose compiled branch
            // differs from the predicted candidate. The record of the last
            // generation still names the previously owned output; the
            // adoption replaces it, and the superseded output is removed --
            // but only when it still matches its recorded identity (not
            // replaced by the user or another workspace) and no other
            // source owns it.
            const adoptModuleFileName = async (candidate: string): Promise<void> => {
                const previousRecord: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
                moduleFileNames.set(interfaceFilePath, candidate);
                currentModuleFileKeys.add(moduleFileNameKey(`${candidate}.eifc`, caseInsensitiveModuleFiles));
                log(`module interface file for ${path.basename(interfaceFilePath)} resolves to branch candidate '${candidate}'`);
                if (previousRecord !== undefined && previousRecord.file !== `${candidate}.eifc`
                    && !isOwnedByOtherUnit(previousRecord.file, interfaceFilePath, metadata, moduleFileNames, caseInsensitiveModuleFiles)) {
                    const supersededFile: string = path.join(targetDir, previousRecord.file);
                    const supersededIdentityMatches: boolean = previousRecord.outputIdentity === undefined
                        || await outputIdentityMatches(supersededFile, previousRecord.outputIdentity);
                    if (supersededIdentityMatches) {
                        await fs.promises.unlink(supersededFile).catch(() => undefined);
                        touchedOutputs.push(supersededFile);
                        log(`removed the superseded module interface file of the switched branch: ${previousRecord.file}`);
                    }
                }
            };
            // On POSIX, an IN-PLACE write opens its output in binary write
            // mode ("wb"), truncating an existing file: any process that
            // still has the old file mapped (an exiting IntelliSense worker,
            // or another window's language server sharing targetDir) would
            // hit partial reads or SIGBUS. Moving pre-existing candidate
            // outputs aside BEFORE anything is invoked keeps their old
            // inodes intact while a fresh one is created; a candidate the
            // invocation did not write gets its old file back afterwards
            // (see settleMovedAsideOutputs). Windows needs none of this: a
            // mapped file cannot be written there at all (the sharing
            // violation reports it as in use). A candidate the unit imports
            // itself stays where it is: the compiler reads it as an input.
            const moveCandidateOutputsAside = async (outputsBefore: ReadonlyMap<string, OutputIdentity | undefined>,
                importedCandidates: ReadonlySet<string>): Promise<Map<string, string>> => {
                const movedAside: Map<string, string> = new Map<string, string>();
                if (process.platform === "win32") {
                    return movedAside;
                }
                let backupIndex: number = 0;
                for (const [candidateFile, identityBefore] of outputsBefore) {
                    if (identityBefore === undefined || importedCandidates.has(path.resolve(candidateFile))) {
                        continue;
                    }
                    const backupFile: string = path.join(targetDir, `${moduleBackupPrefix}${process.pid}.${Date.now()}.${++backupIndex}.${path.basename(candidateFile)}`);
                    try {
                        await fs.promises.rename(candidateFile, backupFile);
                        movedAside.set(candidateFile, backupFile);
                    } catch {
                        // If moving aside failed (e.g. file vanished), proceed directly.
                    }
                }
                return movedAside;
            };
            // After an invocation: a candidate it wrote keeps its new file
            // (the backup goes), one it did not write gets its old file
            // back. Returns the candidates that were written.
            const settleMovedAsideOutputs = async (movedAside: Map<string, string>, changed: string[], touched: string[]): Promise<string[]> => {
                const written: string[] = [];
                for (const [candidateFile, backupFile] of movedAside) {
                    movedAside.delete(candidateFile);
                    if (fs.existsSync(candidateFile)) {
                        written.push(candidateFile);
                        if (!changed.includes(candidateFile)) {
                            changed.push(candidateFile);
                        }
                        if (!touched.includes(candidateFile)) {
                            touched.push(candidateFile);
                        }
                        await fs.promises.unlink(backupFile).catch(() => undefined);
                    } else {
                        await fs.promises.rename(backupFile, candidateFile).catch(() => undefined);
                    }
                }
                return written;
            };
            // The identities (size, mtime, AND content digest) of ALL the
            // unit's candidate output files BEFORE anything is invoked --
            // the preprocess probe below included: comparing them with the
            // identities afterwards shows which files an invocation wrote.
            // The digest matters because a timestamp-preserving wrapper can
            // replace a file with different, same-sized content without
            // changing either stat field -- which would make success
            // verification reject a valid rebuild, and the failure cleanup
            // leave a partial output behind. (A pre-existing file with a
            // future mtime -- e.g. from a clock-skewed filesystem -- must
            // never be mistaken for an output of this compilation, not even
            // when spawning the compiler fails.)
            const candidateOutputsBefore: Map<string, OutputIdentity | undefined> = new Map<string, OutputIdentity | undefined>();
            for (const candidate of candidates) {
                const candidateFile: string = path.join(targetDir, `${candidate}.eifc`);
                candidateOutputsBefore.set(candidateFile, await statOutputIdentity(candidateFile));
            }
            // The compiler by-products (see getCompilerByProductFiles)
            // BEFORE anything is invoked: the ones an invocation writes are
            // removed afterwards. Only the stat fields are recorded -- a
            // by-product is not an input, so there is no need to hash it.
            const byProductsBefore: Map<string, fs.Stats | undefined> = new Map<string, fs.Stats | undefined>();
            for (const byProduct of getCompilerByProductFiles(interfaceFilePath, targetDir)) {
                byProductsBefore.set(byProduct, await fs.promises.stat(byProduct).catch(() => undefined));
            }
            // A preprocess-only pass of the unit, when one is needed: the
            // front end is asked for the preprocessed unit before anything is
            // snapshotted. Its line markers name every file the compiler
            // read (see implicitHeadersOf): the headers it found through
            // paths of its own, which the scan could not resolve -- nothing
            // recorded them, so an edit to one left the output stale. Its
            // module declaration names the module a conditionally ambiguous
            // unit builds, which decides where a STAGED output is published
            // (for an unambiguous declaration that is the predicted name;
            // when the front end cannot be asked, or the answer is not one
            // of the declaration's candidates, the unit is compiled IN
            // PLACE, where the compiler names its output itself -- see the
            // output adoption below). A compiler that does not know the
            // pass may compile the unit instead: like an in-place
            // compilation, the pass gets the existing candidate inodes
            // protected (POSIX); once the compiler answered the pass,
            // nothing is moved.
            let preprocessed: CompilerInvocationResult | undefined;
            // The files the compiler read that the scan did not resolve to
            // (see ModuleUnitGenerationRecord.implicitHeaders): null when the
            // compiler gave no answer. Asked for when the scan left include
            // names unresolved OR could not establish the dependencies at
            // all (a macro include, an #include_next, a depth-limited scan:
            // the compiler reads SOMETHING then, whatever the scan failed to
            // see, and its answer is the only way to learn it); else there
            // are none.
            let unitImplicitHeaders: string[] | null = unitScan.unresolvedNamedIncludes.length === 0 && !unitScan.hasUnknownDependencies ? [] : null;
            let publishAs: string | undefined = predictedModuleFileName;
            const needsPreprocessPass: boolean = unitImplicitHeaders === null || ambiguousModuleUnits.has(interfaceFilePath);
            if (ambiguousModuleUnits.has(interfaceFilePath)) {
                publishAs = undefined;
            }
            if (needsPreprocessPass) {
                const probeBackups: Map<string, string> = preprocessPassHonored ? new Map<string, string>()
                    : await moveCandidateOutputsAside(candidateOutputsBefore, new Set<string>());
                try {
                    preprocessed = await invokeCompiler(
                        options.compilerPath, [...getEdgStandardArgs(options.cppStandard), "--modules", "--preprocess", ...options.extraArgs, interfaceFilePath],
                        targetDir,
                        (): Promise<boolean> => writeGenerationLockHeartbeat(lock).then((owned: boolean) => !owned),
                        new RegExp(`^\\s*export\\s+module\\s+(${moduleNamePattern})${attributeSequencePattern}\\s*;`, "mu"),
                        preprocessedLineMarkerPattern);
                } finally {
                    // A candidate the probe wrote keeps its new file -- the
                    // compilation below replaces it --; the others get their
                    // old files back. The identities of the written ones are
                    // taken anew: the compilation compares against them.
                    for (const candidateFile of await settleMovedAsideOutputs(probeBackups, [], [])) {
                        candidateOutputsBefore.set(candidateFile, await statOutputIdentity(candidateFile));
                    }
                }
                if (!await writeGenerationLockHeartbeat(lock)) {
                    return abortOnLostLock();
                }
                if (preprocessed.error === undefined && preprocessed.collected !== undefined && preprocessed.collected.length > 0) {
                    // The compiler answered the pass: it reported where it
                    // reads from. (No marker at all -- it compiled instead,
                    // or prints none --: no answer.)
                    preprocessPassHonored = true;
                    if (unitImplicitHeaders === null) {
                        unitImplicitHeaders = implicitHeadersOf(preprocessed.collected, interfaceFilePath, targetDir, unitScan);
                    }
                }
                if (ambiguousModuleUnits.has(interfaceFilePath) && preprocessed.error === undefined && preprocessed.extracted !== undefined) {
                    const name: string | undefined = normalizedModuleName(preprocessed.extracted);
                    const preprocessedName: string | undefined = name === undefined ? undefined : moduleFileNameOf(name);
                    if (preprocessedName !== undefined && candidates.includes(preprocessedName)) {
                        publishAs = preprocessedName;
                        preprocessPassHonored = true;
                    }
                }
            }
            if (publishAs !== undefined && publishAs !== predictedModuleFileName) {
                await adoptModuleFileName(publishAs);
            }
            // Snapshot the input revisions before the compilation: a save
            // made while the compiler runs produces an output that does not
            // reflect the current source, and the output's fresh
            // timestamp would otherwise mask the change (the staleness
            // check compares mtimes). The unit is retried in that case.
            const inputSnapshot: InputSnapshot = await snapshotInputRevisions(
                interfaceFilePath, targetDir, scanOptions, moduleFileNames.get(interfaceFilePath),
                moduleFileNames.get(interfaceFilePath) === predictedModuleFileName ? unitScan : undefined);
            // The implicit headers are inputs too: one of them changing or
            // vanishing while the compiler runs is a change the retry must
            // see, like one of the resolved dependencies. Their state as
            // snapshotted now is the state a successful compilation consumed
            // (see ModuleFileGenerationResult.recordedImplicitHeaderStamps) --
            // and whether the compilation succeeds or fails, the client
            // watches the headers from these stamps: a failed first
            // compilation discovers SDK headers outside every watched
            // directory too, and fixing one of them must trigger the retry.
            const implicitHeaderStamps: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>();
            // Their contents as the compilation consumes them, read BEFORE
            // the compiler runs (see implicitHeadersFingerprintConsumed).
            const implicitHashesConsumed: Map<string, string | undefined> = new Map<string, string | undefined>();
            for (const implicitHeader of unitImplicitHeaders ?? []) {
                const stamp: FileStamp | undefined = statFileStamp(implicitHeader);
                implicitHeaderStamps.set(implicitHeader, stamp);
                recordedImplicitHeaderStamps.set(implicitHeader, stamp);
                inputSnapshot.revisions.push({ path: implicitHeader, mtimeMs: stamp === undefined ? -1 : stamp.mtimeMs });
                const hash: string | undefined = await contentHashOfFile(implicitHeader);
                implicitHashesConsumed.set(implicitHeader, hash);
                // The cache keeps the consumed hash for the file's size and
                // modification time: what a later check compares with is
                // what the output was built from.
                if (stamp !== undefined && hash !== undefined) {
                    scanOptions.hashCache?.set(implicitHeader, `${stamp.size}:${stamp.mtimeMs}:${hash}`);
                }
            }
            lastAttemptedInputs.set(interfaceFilePath, inputSnapshot);
            lastAttemptedImplicitHeaders.set(interfaceFilePath, {
                answer: unitImplicitHeaders,
                asks: unitScan.unresolvedNamedIncludes.length > 0 || unitScan.hasUnknownDependencies
            });
            lastAttemptedImplicitHashes.set(interfaceFilePath, implicitHashesConsumed);
            inputsChanged.delete(interfaceFilePath);
            outputOverwritten.delete(interfaceFilePath);
            // The candidate outputs the unit imports itself: inputs of its
            // compilation, which stay where they are.
            const importedCandidates: Set<string> = new Set<string>(inputSnapshot.dependencies.map((dependency: string): string => path.resolve(dependency)));
            const moduleFileName: string | undefined = moduleFileNames.get(interfaceFilePath);
            const expectedOutput: string = moduleFileName ? path.join(targetDir, `${moduleFileName}.eifc`) : "";
            // How this compilation's output reaches the output directory.
            // STAGED: the front end is asked to write the module interface
            // file into the run's staging directory ("--create_module_interface
            // <file>", which accepts any output file name) and the completed
            // file is published with a single rename. A module interface file
            // thus never exists partially in the directory the IntelliSense
            // engine reads through EDG_MODULES_PATH while the language server
            // is running, and an existing output is replaced without its old
            // inode being truncated under a live mapping. This needs the
            // module the unit builds to be known beforehand (publishAs). IN
            // PLACE: the compiler names its output itself
            // ("--module_interface"), so nothing needs to be known. A
            // compiler that ignores the output request writes in place all
            // the same: the staged file is then missing, the output directory
            // is examined as after an in-place compilation, and the remaining
            // units of the run are compiled in place.
            const useStagedOutput: boolean = publishAs !== undefined && expectedOutput !== "" && !compilerIgnoresOutputRequest;
            const stagedOutput: string | undefined = useStagedOutput
                ? path.join(await getStagingDirectory(targetDir, staging), path.basename(expectedOutput)) : undefined;
            // Either way, the existing candidate outputs may be moved aside
            // on POSIX before the compiler runs (see
            // moveCandidateOutputsAside): a compiler that ignores the output
            // request writes in place like an in-place compilation does, and
            // would otherwise truncate a file another process may still
            // have mapped -- another window's language server sharing the
            // directory, even while this window's is stopped for the
            // regeneration. For a staged compilation this lasts until the
            // compiler proved that it honors the request (the first one of
            // the run): a proven one does not touch the output before it is
            // replaced by a single rename. (While an output is moved aside
            // it is missing from the directory: a file not found is
            // recovered from, a truncated mapping is not.) A candidate the
            // compilation does not write gets its old file back.
            const movedAsideBackups: Map<string, string> = new Map<string, string>();
            let spawned: CompilerInvocationResult;
            const changedCandidateFiles: string[] = [];
            // The staged output could not be published: the file it replaces
            // turned out to be in use (see outputsInUse).
            let outputInUseAfterCompile: boolean = false;
            // The staged rebuild was identical to the existing output, which
            // stayed as it was (see existingOutputToCompare).
            let rebuiltUnchanged: boolean = false;
            // While a compiler runs, the generation lock ownership is
            // re-checked (and the heartbeat refreshed) periodically: a
            // takeover mid-invocation kills the compiler instead of letting
            // it write to a directory owned by another process.
            const lockLostDuringInvocation: () => Promise<boolean> =
                (): Promise<boolean> => writeGenerationLockHeartbeat(lock).then((owned: boolean) => !owned);
            try {
                if (stagedOutput !== undefined) {
                    if (compilerHonorsOutputRequest !== true) {
                        for (const [candidateFile, backupFile] of await moveCandidateOutputsAside(candidateOutputsBefore, importedCandidates)) {
                            movedAsideBackups.set(candidateFile, backupFile);
                        }
                    }
                    spawned = await invokeCompiler(
                        options.compilerPath, [...configuredArgs, "--create_module_interface", stagedOutput, interfaceFilePath], targetDir, lockLostDuringInvocation);
                    // Verify the lock ownership BEFORE processing the
                    // invocation's result: a takeover during the invocation
                    // means this run no longer owns the directory.
                    if (!await writeGenerationLockHeartbeat(lock)) {
                        await fs.promises.unlink(stagedOutput).catch(() => undefined);
                        return abortOnLostLock();
                    }
                    const stagedFileWritten: boolean = spawned.error === undefined && fs.existsSync(stagedOutput);
                    if (stagedFileWritten) {
                        compilerHonorsOutputRequest = true;
                        if (compilerRevision !== undefined) {
                            honorsOutputRequestByCompilerRevision.set(compilerRevision, true);
                        }
                    }
                    if (stagedFileWritten && existingOutputToCompare !== undefined && !comparedWithExistingOutput.has(interfaceFilePath)) {
                        // The existing output may be mapped by the running
                        // language server. The rebuild is compared with it
                        // before anything is replaced: an IDENTICAL one
                        // leaves the file as it is -- the server's mapping
                        // is current, and nothing is deferred --, and one
                        // that differs defers the unit like an output in use
                        // (the replacement is made with the server stopped).
                        comparedWithExistingOutput.add(interfaceFilePath);
                        const existing: OutputIdentity | undefined = await statOutputIdentity(existingOutputToCompare);
                        const staged: OutputIdentity | undefined = await statOutputIdentity(stagedOutput);
                        await fs.promises.unlink(stagedOutput).catch((): undefined => undefined);
                        if (existing !== undefined && staged !== undefined && existing.size === staged.size && existing.digest === staged.digest) {
                            rebuiltUnchanged = true;
                            rebuiltUnchangedUnits.add(interfaceFilePath);
                            log(`the rebuild of ${path.basename(interfaceFilePath)} is identical to its module interface file: nothing to replace`);
                        } else {
                            if (!outputsInUse.includes(existingOutputToCompare)) {
                                outputsInUse.push(existingOutputToCompare);
                            }
                            deferredUnits.add(interfaceFilePath);
                            pending.delete(interfaceFilePath);
                            log(`deferring replacement of the module interface file of ${path.basename(interfaceFilePath)}: its rebuild differs from the existing file, which may be mapped by the running language server`);
                            continue;
                        }
                    }
                    if (stagedFileWritten && !rebuiltUnchanged) {
                        // The compilation succeeded and wrote the staged
                        // file: publish the completed file. A rename within
                        // the output directory's file system is atomic; on
                        // Windows it fails when the file it replaces is kept
                        // open without sharing deletion (the IntelliSense
                        // engine's mapping) -- the output is in use then.
                        try {
                            await fs.promises.rename(stagedOutput, expectedOutput);
                        } catch (error) {
                            await fs.promises.unlink(stagedOutput).catch(() => undefined);
                            if (!isSharingViolation(error)) {
                                throw error;
                            }
                            outputInUseAfterCompile = true;
                        }
                        if (!outputInUseAfterCompile) {
                            changedCandidateFiles.push(expectedOutput);
                            touchedOutputs.push(expectedOutput);
                        }
                    } else if (!stagedFileWritten) {
                        // The compilation failed (a partial staged file is
                        // discarded -- nothing reached the output directory),
                        // or the compiler ignored the output request and
                        // wrote into the output directory itself: the
                        // candidate files are examined as after an in-place
                        // compilation. (A staged rebuild identical to the
                        // existing output, which stayed, changed nothing.)
                        await fs.promises.unlink(stagedOutput).catch(() => undefined);
                        for (const [candidateFile, identityBefore] of candidateOutputsBefore) {
                            // A moved-aside candidate counts as written
                            // when the compiler created it anew (below).
                            if (movedAsideBackups.has(candidateFile)) {
                                continue;
                            }
                            if (await outputFileChanged(candidateFile, identityBefore)) {
                                changedCandidateFiles.push(candidateFile);
                                touchedOutputs.push(candidateFile);
                            }
                        }
                    }
                    await settleMovedAsideOutputs(movedAsideBackups, changedCandidateFiles, touchedOutputs);
                    if (!stagedFileWritten && spawned.error === undefined && changedCandidateFiles.length > 0) {
                        compilerIgnoresOutputRequest = true;
                        if (compilerRevision !== undefined) {
                            honorsOutputRequestByCompilerRevision.set(compilerRevision, false);
                        }
                    }
                } else {
                    for (const [candidateFile, backupFile] of await moveCandidateOutputsAside(candidateOutputsBefore, importedCandidates)) {
                        movedAsideBackups.set(candidateFile, backupFile);
                    }
                    spawned = await invokeCompiler(
                        options.compilerPath, [...frontEndArgs, "--module_interface", ...options.extraArgs, interfaceFilePath], targetDir, lockLostDuringInvocation);
                    // Verify the lock ownership BEFORE processing the invocation's
                    // result: a takeover during the invocation means this run no
                    // longer owns the directory. Its output -- freshly written or
                    // partial -- belongs to the new owner's timeline now: it must
                    // not be recorded as this run's output, and the failure cleanup
                    // must not delete it (the new owner may already have rewritten
                    // it; mistaking that file for this run's partial output would
                    // delete the new owner's output).
                    if (!await writeGenerationLockHeartbeat(lock)) {
                        for (const backupFile of movedAsideBackups.values()) {
                            await fs.promises.unlink(backupFile).catch(() => undefined);
                        }
                        movedAsideBackups.clear();
                        return abortOnLostLock();
                    }
                    // The candidate files this invocation CREATED or CHANGED
                    // (size, mtime, or content digest) -- see outputFileChanged.
                    // A moved-aside candidate counts as changed when the
                    // compiler created it anew: settleMovedAsideOutputs.
                    for (const [candidateFile, identityBefore] of candidateOutputsBefore) {
                        if (movedAsideBackups.has(candidateFile)) {
                            continue;
                        }
                        if (await outputFileChanged(candidateFile, identityBefore)) {
                            changedCandidateFiles.push(candidateFile);
                            touchedOutputs.push(candidateFile);
                        }
                    }
                    await settleMovedAsideOutputs(movedAsideBackups, changedCandidateFiles, touchedOutputs);
                }
            } finally {
                for (const [candidateFile, backupFile] of movedAsideBackups) {
                    if (fs.existsSync(candidateFile)) {
                        await fs.promises.unlink(backupFile).catch(() => undefined);
                    } else {
                        await fs.promises.rename(backupFile, candidateFile).catch(() => undefined);
                    }
                }
                movedAsideBackups.clear();
            }
            if (outputInUseAfterCompile) {
                // The compilation succeeded, but the file it replaces was
                // found in use when it was published: report the output like
                // one the pre-compilation check found in use. The unit keeps
                // the record of its last successful generation.
                if (!outputsInUse.includes(expectedOutput)) {
                    outputsInUse.push(expectedOutput);
                }
                deferredUnits.add(interfaceFilePath);
                pending.delete(interfaceFilePath);
                log(`cannot publish the module interface file of ${path.basename(interfaceFilePath)}: ${path.basename(expectedOutput)} is in use by another process`);
                continue;
            }
            // Remove the compiler by-products this invocation CREATED or
            // CHANGED (see getCompilerByProductFiles): they have no use for
            // IntelliSense, they would accumulate in the output directory,
            // and -- when a watched directory covers it -- their rewrite
            // would schedule another generation after every run (a unit with
            // unknowable dependencies recompiles on every run). A by-product
            // that already existed was overwritten by this compilation when
            // it changed, so removing it loses nothing; one that did not
            // change was not written and is left alone.
            const writtenByProducts: string[] = [];
            for (const [byProduct, statBefore] of byProductsBefore) {
                const statAfter: fs.Stats | undefined = await fs.promises.stat(byProduct).catch(() => undefined);
                if (statAfter !== undefined
                    && (statBefore === undefined
                        || statAfter.mtimeMs !== statBefore.mtimeMs
                        || statAfter.size !== statBefore.size)) {
                    writtenByProducts.push(byProduct);
                    await fs.promises.unlink(byProduct).catch(() => undefined);
                }
            }
            if (writtenByProducts.length > 0) {
                log(`removed the compiler by-products of ${path.basename(interfaceFilePath)}: ${writtenByProducts.map((byProduct: string): string => path.basename(byProduct)).join(", ")}`);
            }
            if (spawned.error === undefined) {
                // Verify that the expected module interface file was actually
                // (re)written by THIS invocation: a compiler (or wrapper)
                // that exits successfully without writing must not pass on a
                // pre-existing file -- especially after a configuration
                // change, the stale file must not be recorded as the new
                // configuration's output. The file counts as written only
                // when the invocation CREATED it or CHANGED it (size, mtime,
                // or content): a pre-existing file -- even one whose mtime
                // is in the future (clock skew, copied or extracted files),
                // which would satisfy a naive "mtime >= invocation start"
                // check -- is not this invocation's output.
                let producedByThisInvocation: boolean = expectedOutput !== ""
                    && (changedCandidateFiles.includes(expectedOutput)
                        // Or its rebuild was identical to the existing output, which stayed: the unit is as compiled.
                        || rebuiltUnchanged);
                if (!producedByThisInvocation && ambiguousModuleUnits.has(interfaceFilePath)) {
                    // The unit's module declaration is conditionally
                    // ambiguous, it was compiled in place (its module could
                    // not be determined beforehand), and the compiler did
                    // not produce the PREDICTED candidate's file: the
                    // compiler's preprocessing configuration selected a
                    // different branch. Adopt the candidate file this
                    // invocation actually CHANGED (verified against the
                    // pre-invocation snapshot -- a recent timestamp alone
                    // does not establish that this invocation produced a
                    // file, and only the source's parsed candidates are
                    // eligible, so an unrelated user-supplied file is never
                    // adopted). Compilations are sequential and the lock
                    // excludes other processes, so a changed candidate is
                    // this unit's output.
                    for (const candidate of candidates) {
                        const candidateFile: string = path.join(targetDir, `${candidate}.eifc`);
                        if (candidateFile !== expectedOutput && changedCandidateFiles.includes(candidateFile)) {
                            await adoptModuleFileName(candidate);
                            producedByThisInvocation = true;
                            break;
                        }
                    }
                }
                // The unit's RESOLVED module file (the predicted name, or
                // the adopted candidate for a conditionally ambiguous
                // declaration). Check it against the names other units have
                // already RESOLVED to in this run: a collision means two
                // sources produce the same module interface file (the
                // up-front detection cannot see this for ambiguous
                // declarations, whose inactive-branch names differ from
                // what the compiler produces). The comparison uses the file
                // system's semantics (see moduleFileNameKey): on a
                // case-insensitive file system, "Math.eifc" and "math.eifc"
                // collide although the module names differ.
                const resolvedModuleFile: string = `${moduleFileNames.get(interfaceFilePath) ?? ""}.eifc`;
                const resolvedModuleFileKey: string = moduleFileNameKey(resolvedModuleFile, caseInsensitiveModuleFiles);
                let conflictingUnit: string | undefined;
                for (const [otherUnit, otherModuleFile] of resolvedModuleFileNames) {
                    if (otherUnit !== interfaceFilePath
                        && moduleFileNameKey(otherModuleFile, caseInsensitiveModuleFiles) === resolvedModuleFileKey) {
                        conflictingUnit = otherUnit;
                        break;
                    }
                }
                // Of two units resolving to the same module file, the FIRST
                // DECLARATION IN FILE ORDER wins -- the rule the up-front
                // detection applies to certain names -- whichever of them
                // compiled first ("first to resolve" would depend on which
                // units happened to be up to date, and could flip between
                // runs). The other unit is the duplicate.
                let ownerToRegenerate: string | undefined;
                let displacedDuplicate: string | undefined;
                if (conflictingUnit !== undefined) {
                    if (interfaceFilePaths.indexOf(interfaceFilePath) < interfaceFilePaths.indexOf(conflictingUnit)) {
                        // This unit comes first: it wins, and the unit that
                        // had already resolved to the same module file is
                        // the duplicate.
                        displacedDuplicate = conflictingUnit;
                    } else {
                        // This unit is the duplicate.
                        ownerToRegenerate = conflictingUnit;
                    }
                }
                if (expectedOutput && !producedByThisInvocation) {
                    lastError.set(interfaceFilePath, "compiler exited successfully but did not produce the expected module interface file");
                    log(`module interface file generation failed for ${interfaceFilePath}: compiler exited successfully but did not produce ${path.basename(expectedOutput)}`);
                } else if (ownerToRegenerate !== undefined) {
                    // The duplicate compiled AFTER its owner and -- the
                    // files being named only by module name -- overwrote the
                    // owner's module interface file: the owner's output is
                    // regenerated in the next pass, so the first
                    // declaration's interface is the one left on disk.
                    outputOverwritten.add(ownerToRegenerate);
                    const duplicateError: string = duplicateModuleError(resolvedModuleFile, ownerToRegenerate);
                    result.failed.push({ file: interfaceFilePath, error: duplicateError });
                    // The lastError entry keeps the unit out of the pending
                    // re-add loop (it must not be compiled again in this
                    // run); the failure itself is already recorded above.
                    lastError.set(interfaceFilePath, duplicateError);
                    pending.delete(interfaceFilePath);
                    log(`module interface file generation failed for ${interfaceFilePath}: ${duplicateError}`);
                    // The compilation changed the directory (it replaced
                    // the owner's output): a following pass is needed for
                    // the owner's regeneration.
                    ++compiledThisPass;
                } else {
                    if (displacedDuplicate !== undefined) {
                        // This unit comes first in file order and compiled
                        // AFTER the other unit, so its output is the one on
                        // disk now (it replaced the duplicate's). The
                        // duplicate's earlier successful compilation is
                        // undone as far as this run is concerned: it is not
                        // a generated unit and keeps no state of a
                        // successful compilation.
                        resolvedModuleFileNames.delete(displacedDuplicate);
                        everCompiled.delete(displacedDuplicate);
                        lastSuccessfulDependencies.delete(displacedDuplicate);
                        lastSuccessfulFingerprints.delete(displacedDuplicate);
                        lastSuccessfulUnresolvedIncludes.delete(displacedDuplicate);
                        lastSuccessfulImplicitHeaders.delete(displacedDuplicate);
                        lastSuccessfulMissingImplicitHeaders.delete(displacedDuplicate);
                        const duplicateError: string = duplicateModuleError(resolvedModuleFile, interfaceFilePath);
                        result.failed.push({ file: displacedDuplicate, error: duplicateError });
                        lastError.set(displacedDuplicate, duplicateError);
                        // The duplicate may still be pending for a re-check
                        // in this pass: it must not compile again.
                        pending.delete(displacedDuplicate);
                        log(`module interface file generation failed for ${displacedDuplicate}: ${duplicateError}`);
                    }
                    pending.delete(interfaceFilePath);
                    lastError.delete(interfaceFilePath);
                    everCompiled.add(interfaceFilePath);
                    resolvedModuleFileNames.set(interfaceFilePath, resolvedModuleFile);
                    // Retain the dependency identities and the input
                    // fingerprint this successful compilation consumed:
                    // subsequent re-checks and the metadata compare against
                    // them. If a conditionally ambiguous unit adopted a
                    // different module name than the one predicted before
                    // invocation, re-scan with the adopted module name so
                    // relative partition imports ("import :p;") record the
                    // adopted module's partition file rather than the
                    // predicted candidate's.
                    const adoptedModuleName: string | undefined = moduleFileNames.get(interfaceFilePath);
                    let recordedDependencies: string[] = inputSnapshot.dependencies;
                    let recordedFingerprint: string = inputSnapshot.fingerprint;
                    let recordedUnresolvedIncludes: string[] = inputSnapshot.unresolvedIncludes;
                    if (adoptedModuleName !== undefined && adoptedModuleName !== predictedModuleFileName) {
                        const adoptedScan: LocalDependencyScan = await collectLocalDependencies(
                            interfaceFilePath, targetDir, scanOptions.includeDirs ?? [], scanOptions.preincludeFiles ?? [],
                            scanOptions.moduleDirs ?? [], adoptedModuleName);
                        recordedDependencies = adoptedScan.dependencies;
                        recordedFingerprint = inputFingerprint(interfaceFilePath, adoptedScan);
                        recordedUnresolvedIncludes = adoptedScan.unresolvedIncludes;
                    }
                    lastSuccessfulDependencies.set(interfaceFilePath, recordedDependencies);
                    lastSuccessfulUnresolvedIncludes.set(interfaceFilePath, recordedUnresolvedIncludes);
                    // The implicit headers the record names (see
                    // recordedImplicitHeaders): what the pass reported, and
                    // the earlier recorded ones that are missing now. When
                    // the scan resolved every include name AND established
                    // the dependencies, the compiler reads none through a
                    // path of its own, and nothing recorded before carries
                    // over.
                    const asksForImplicitHeaders: boolean = unitScan.unresolvedNamedIncludes.length > 0 || unitScan.hasUnknownDependencies;
                    const recordedHeaders: { implicitHeaders: string[] | null; missingImplicitHeaders: string[] } = recordedImplicitHeaders(
                        unitImplicitHeaders,
                        asksForImplicitHeaders
                            ? lastSuccessfulImplicitHeaders.has(interfaceFilePath) ? lastSuccessfulImplicitHeaders.get(interfaceFilePath) : previousRecord?.implicitHeaders
                            : undefined,
                        asksForImplicitHeaders
                            ? lastSuccessfulMissingImplicitHeaders.has(interfaceFilePath) ? lastSuccessfulMissingImplicitHeaders.get(interfaceFilePath) : previousRecord?.missingImplicitHeaders
                            : undefined);
                    // The recorded ones that exist are part of the recorded
                    // fingerprint (see fingerprintWithImplicitHeaders), with
                    // the contents this compilation CONSUMED: read before the
                    // compiler ran (see implicitHashesConsumed). One that
                    // vanished or was replaced during the compilation is
                    // noticed by the checks after it: the unit is retried
                    // then, and records the contents of the retry.
                    const implicitPart: string | undefined = recordedHeaders.implicitHeaders === null ? ""
                        : await implicitHeadersFingerprintConsumed(recordedHeaders.implicitHeaders, implicitHashesConsumed, scanOptions.hashCache ?? new Map<string, string>());
                    lastSuccessfulImplicitHeaders.set(interfaceFilePath, recordedHeaders.implicitHeaders);
                    lastSuccessfulMissingImplicitHeaders.set(interfaceFilePath, recordedHeaders.missingImplicitHeaders);
                    lastSuccessfulFingerprints.set(interfaceFilePath, fingerprintWithImplicitHeaders(recordedFingerprint, implicitPart ?? ""));
                    // Their state as this compilation consumed it: that of
                    // the snapshot taken right before it, which the
                    // revision check below sees unchanged -- or has the
                    // unit retried. (A header kept without an answer was no
                    // input of this compilation's snapshot: its state now.)
                    for (const implicitHeader of [...recordedHeaders.implicitHeaders ?? [], ...recordedHeaders.missingImplicitHeaders]) {
                        recordedImplicitHeaderStamps.set(implicitHeader, implicitHeaderStamps.get(implicitHeader) ?? statFileStamp(implicitHeader));
                    }
                    if (spawned.output) {
                        log(`module interface file generated for ${path.basename(interfaceFilePath)}: ${spawned.output}`);
                    }
                    ++compiledThisPass;
                }
            } else {
                // The compilation failed: the compiler may have left newly
                // written or partial module interface files behind (e.g. it
                // crashed mid-write or was killed by a timeout). Remove
                // every CANDIDATE file this invocation changed -- for a
                // conditionally ambiguous declaration, the failed compiler
                // may have written a partial file for a different branch's
                // candidate than the predicted one -- so the engine never
                // sees a partial output and the unit cannot look up to
                // date. Only files this invocation CHANGED are removed
                // (created, or timestamp/size-modified): a pre-existing
                // file -- even one with a future mtime from a clock-skewed
                // filesystem -- was not written by this compilation and is
                // left alone (older files are either previously generated,
                // retried via the failedSources metadata, or user-supplied).
                let overwroteOwnerOutput: boolean = false;
                for (const changedFile of changedCandidateFiles) {
                    // A changed candidate that is ANOTHER unit's resolved
                    // output: this unit wrote over the module file another
                    // unit generated -- it is a duplicate of that module
                    // (whose declaration is conditionally ambiguous, so the
                    // collision could not be detected up front). The partial
                    // output is removed like any other, and the owner
                    // regenerates its output in the next pass. The
                    // comparison uses the file system's semantics (see
                    // moduleFileNameKey): a case-insensitive collision is a
                    // collision, whatever the spellings.
                    const changedFileKey: string = moduleFileNameKey(path.basename(changedFile), caseInsensitiveModuleFiles);
                    for (const [otherUnit, otherModuleFile] of resolvedModuleFileNames) {
                        if (otherUnit !== interfaceFilePath
                            && moduleFileNameKey(otherModuleFile, caseInsensitiveModuleFiles) === changedFileKey) {
                            outputOverwritten.add(otherUnit);
                            overwroteOwnerOutput = true;
                        }
                    }
                    await fs.promises.unlink(changedFile).catch(() => undefined);
                    touchedOutputs.push(changedFile);
                    log(`removed the partial module interface file of the failed compilation: ${path.basename(changedFile)}`);
                }
                const failureMessage: string = spawned.output || spawned.error.message;
                lastError.set(interfaceFilePath, failureMessage);
                log(`module interface file generation failed for ${interfaceFilePath}: ${failureMessage}`);
                if (overwroteOwnerOutput) {
                    // Report the failure now and take the unit out of this
                    // run: a later pass would retry it (a failed unit is
                    // retried while other units make progress, in case a
                    // dependency appears), and every retry would destroy the
                    // owner's regenerated output again. The next run retries
                    // it. The compilation changed the directory (it removed
                    // the owner's output): a following pass is needed for
                    // the owner's regeneration.
                    result.failed.push({ file: interfaceFilePath, error: failureMessage });
                    pending.delete(interfaceFilePath);
                    ++compiledThisPass;
                }
            }
            if (await inputRevisionsChanged(inputSnapshot.revisions) || await implicitHeadersReplaced(implicitHashesConsumed)) {
                // The source, a dependency, or an implicit header changed
                // while the compiler was running -- a header even when its
                // replacement preserved its size and modification time,
                // which the revision check alone would not see: force a
                // recompilation of this unit, from the contents that are
                // there now.
                inputsChanged.add(interfaceFilePath);
            }
            // Keep the lock heartbeat fresh so other processes do not
            // consider the lock abandoned while a legitimately long
            // generation is in progress -- and detect that the lock was
            // taken over from this run (a contender considered it
            // abandoned): the run aborts so that the two generators never
            // write outputs or metadata concurrently.
            const stillOwnsLock: boolean = await writeGenerationLockHeartbeat(lock);
            if (!stillOwnsLock) {
                // Do not write the metadata: another process owns the
                // directory now.
                return abortOnLostLock();
            }
        }
        if (compiledThisPass === 0) {
            // No unit compiled in this pass: the remaining pending units
            // cannot make progress (e.g. a genuinely broken unit or a
            // missing dependency outside the workspace).
            break;
        }
        // All units (both up-to-date and already generated ones) are put
        // back into the pending set for re-checking in the next pass: a
        // dependency regenerated later in this pass may have made them
        // stale. Their staleness is re-evaluated at the start of the next
        // pass.
        for (const interfaceFilePath of interfaceFilePaths) {
            if (!pending.has(interfaceFilePath) && !lastError.has(interfaceFilePath)) {
                pending.add(interfaceFilePath);
                const skippedIndex: number = result.skipped.indexOf(interfaceFilePath);
                if (skippedIndex !== -1) {
                    result.skipped.splice(skippedIndex, 1);
                }
            }
        }
    }
    result.generated = Array.from(everCompiled).filter((unit: string): boolean => !rebuiltUnchangedUnits.has(unit));
    // A unit whose rebuild was identical to its existing output: nothing
    // changed for the language server, so it is reported like an up-to-date
    // unit (its record is current all the same).
    for (const unchanged of rebuiltUnchangedUnits) {
        if (!result.skipped.includes(unchanged)) {
            result.skipped.push(unchanged);
        }
    }
    for (const interfaceFilePath of pending) {
        if (lastError.has(interfaceFilePath)) {
            // The latest compilation attempt failed (even if an earlier
            // pass succeeded before a dependency was rebuilt: the unit's
            // most recent state is what matters).
            result.failed.push({ file: interfaceFilePath, error: lastError.get(interfaceFilePath) ?? "not generated" });
        } else if (inputsChanged.has(interfaceFilePath)) {
            // The unit's inputs changed during its last compilation and it
            // was not recompiled (the pass limit was reached): the output
            // does not reflect the current source. Record the failure so
            // the next run retries.
            result.failed.push({ file: interfaceFilePath, error: "the source or a dependency changed during compilation" });
        } else if (outputOverwritten.has(interfaceFilePath)) {
            // The unit's output was replaced by a duplicate's compilation
            // and it was not regenerated afterwards (the pass limit was
            // reached): the file on disk is not this unit's interface.
            // Record the failure so the next run retries.
            result.failed.push({ file: interfaceFilePath, error: "the module interface file was overwritten by a duplicate declaration and was not regenerated" });
        } else if (!everCompiled.has(interfaceFilePath)) {
            // The unit was never successfully compiled.
            result.failed.push({ file: interfaceFilePath, error: "not generated" });
        }
        // else: the unit was compiled successfully, was re-added for
        // dependency re-checking, and the pass limit was reached before the
        // re-check completed: not a failure.
    }

    // The interface sources of this workspace, for the metadata-writing
    // loop below. (The module interface files this extension owns are the
    // records the loop writes -- keyed by SOURCE, not by file name, so a
    // case-insensitive collision between two file-name spellings cannot
    // produce two owners of the same file.)
    const interfaceFilePathSet: Set<string> = new Set<string>(interfaceFilePaths);
    // Write the metadata for the next run's staleness, failure retry, and
    // orphan checks. A unit that compiled successfully (or was skipped as
    // up to date) gets a record with the CURRENT configuration and the
    // dependency identities of its last successful compilation (this
    // run's snapshot, or the previous record when it was skipped -- the
    // identity check matched, so they are equivalent). A unit whose
    // rebuild FAILED, or whose compilation was DEFERRED because its module
    // interface file is in use, retains its last successful record while
    // its output still exists (the output may predate this run): the
    // failedSources list drives the retry of the failed one, the in-use
    // report that of the deferred one, and the retained record keeps the
    // obsolete output owned, so orphan cleanup removes it when its source
    // is deleted. The deferred unit's record keeps the configuration its
    // output was actually built in: written with the current configuration
    // although nothing was compiled, it would pass the configuration-based
    // staleness check of the generation that regenerates it (with the
    // language server stopped), and only the compiler arguments or the
    // C++ standard having changed, that generation would consider the
    // output fresh and skip the rebuild. Units of other workspaces sharing
    // the directory keep their own records.
    const units: Record<string, ModuleUnitGenerationRecord> = {};
    const failedUnitRecords: Record<string, FailedUnitRecord> = {};
    for (const interfaceFilePath of interfaceFilePaths) {
        const moduleFileName: string | undefined = moduleFileNames.get(interfaceFilePath);
        const failed: boolean = result.failed.some(failure => failure.file === interfaceFilePath);
        const unchangedFailed: boolean = unchangedFailedUnits.has(interfaceFilePath);
        const deferred: boolean = deferredUnits.has(interfaceFilePath);
        if (moduleFileName && !failed && !unchangedFailed && !deferred) {
            // The identity of the output this run produced (stat'ed now,
            // while the lock is held): a mismatch on the next run's check
            // means a different generator rewrote the file. Units skipped as
            // up to date keep the identity of the previous record (the
            // staleness check verified it still matches).
            const outputIdentity: OutputIdentity | undefined = everCompiled.has(interfaceFilePath)
                ? await statOutputIdentity(path.join(targetDir, `${moduleFileName}.eifc`))
                : metadata?.units?.[interfaceFilePath]?.outputIdentity;
            units[interfaceFilePath] = {
                file: `${moduleFileName}.eifc`,
                compilerPath: options.compilerPath,
                compilerRevision,
                extraArgs: options.extraArgs,
                cppStandard: options.cppStandard,
                dependencies: lastSuccessfulDependencies.get(interfaceFilePath)
                    ?? metadata?.units?.[interfaceFilePath]?.dependencies
                    ?? [],
                fingerprint: lastSuccessfulFingerprints.get(interfaceFilePath)
                    ?? metadata?.units?.[interfaceFilePath]?.fingerprint,
                unresolvedIncludes: lastSuccessfulUnresolvedIncludes.get(interfaceFilePath)
                    ?? metadata?.units?.[interfaceFilePath]?.unresolvedIncludes,
                implicitHeaders: lastSuccessfulImplicitHeaders.has(interfaceFilePath)
                    ? lastSuccessfulImplicitHeaders.get(interfaceFilePath)
                    : metadata?.units?.[interfaceFilePath]?.implicitHeaders,
                // The missing implicit headers of this run's successful
                // compilations, or of the retained record of a unit that was
                // skipped as up to date; none: the field is left out.
                missingImplicitHeaders: nonEmpty(lastSuccessfulMissingImplicitHeaders.has(interfaceFilePath)
                    ? lastSuccessfulMissingImplicitHeaders.get(interfaceFilePath)
                    : metadata?.units?.[interfaceFilePath]?.missingImplicitHeaders),
                outputIdentity
            };
        } else if (failed || unchangedFailed || deferred) {
            // A failed rebuild, or one deferred because the output is in
            // use: retain the last successful record while its output still
            // exists, so the obsolete module interface file remains owned
            // (and is removed by orphan cleanup when its source goes away).
            // A unit without a record (nothing of its own was generated
            // yet) keeps none.
            const previousRecord: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
            if (previousRecord !== undefined && fs.existsSync(path.join(targetDir, previousRecord.file))) {
                units[interfaceFilePath] = previousRecord;
            }
            if (unchangedFailed) {
                const previousFailedRecord: FailedUnitRecord | undefined = metadata?.failedUnitRecords?.[interfaceFilePath];
                if (previousFailedRecord !== undefined) {
                    failedUnitRecords[interfaceFilePath] = previousFailedRecord;
                }
            } else if (failed && !inputsChanged.has(interfaceFilePath) && !outputOverwritten.has(interfaceFilePath)) {
                const attempted: InputSnapshot | undefined = lastAttemptedInputs.get(interfaceFilePath);
                if (attempted !== undefined) {
                    // The implicit headers of the attempt (see
                    // FailedUnitRecord.implicitHeaders): what its pass found,
                    // and the earlier recorded ones that are missing now,
                    // like a successful compilation records them.
                    const previousRecord: ModuleUnitGenerationRecord | undefined = metadata?.units?.[interfaceFilePath];
                    const attempt: { answer: string[] | null; asks: boolean } | undefined = lastAttemptedImplicitHeaders.get(interfaceFilePath);
                    const asked: boolean = attempt !== undefined && attempt.asks;
                    const attemptedHeaders: { implicitHeaders: string[] | null; missingImplicitHeaders: string[] } = recordedImplicitHeaders(
                        attempt?.answer ?? null,
                        asked ? previousRecord?.implicitHeaders : undefined,
                        asked ? previousRecord?.missingImplicitHeaders : undefined);
                    failedUnitRecords[interfaceFilePath] = {
                        compilerPath: options.compilerPath,
                        compilerRevision,
                        extraArgs: options.extraArgs,
                        cppStandard: options.cppStandard,
                        dependencies: attempted.dependencies,
                        fingerprint: attempted.fingerprint,
                        unresolvedIncludes: attempted.unresolvedIncludes,
                        implicitHeaders: attempt === undefined ? undefined : attemptedHeaders.implicitHeaders,
                        missingImplicitHeaders: nonEmpty(attemptedHeaders.missingImplicitHeaders),
                        // The contents the attempt consumed, read before its compiler ran.
                        implicitFingerprint: attempt === undefined ? undefined
                            : await implicitHeadersFingerprintConsumed(attemptedHeaders.implicitHeaders ?? [],
                                lastAttemptedImplicitHashes.get(interfaceFilePath) ?? new Map<string, string | undefined>(),
                                scanOptions.hashCache ?? new Map<string, string>()) ?? ""
                    };
                }
            }
        }
    }
    for (const [sourcePath, record] of Object.entries(metadata?.units ?? {})) {
        if (units[sourcePath] !== undefined) {
            continue;
        }
        const inUseOrphan: ModuleUnitGenerationRecord | undefined = inUseOrphanRecords.get(sourcePath);
        if (inUseOrphan !== undefined) {
            // An orphaned output that could not be removed because it is in
            // use: its record is kept, so that the next generation (with the
            // file released) removes it.
            units[sourcePath] = inUseOrphan;
            continue;
        }
        // Another workspace's unit: preserve its record when its output and
        // source still exist and it was not orphaned in this run. (This
        // run's failed units were handled above; other units of this
        // workspace that were not recorded keep no stale record.)
        if (!interfaceFilePathSet.has(sourcePath)
            && fs.existsSync(path.join(targetDir, record.file)) && fs.existsSync(sourcePath)) {
            units[sourcePath] = record;
        }
    }
    const persistedFailedSources: string[] = [
        ...result.failed.map(failure => failure.file),
        ...unchangedFailedUnits
    ];
    const metadataToWrite: ModuleGenerationMetadata = {
        units,
        failedSources: persistedFailedSources,
        failedUnitRecords: Object.keys(failedUnitRecords).length > 0 ? failedUnitRecords : undefined
    };
    // Recheck lock ownership right before writing the metadata: an all-skip
    // (or all-deferred / zero-unit) generation never entered the compilation
    // branch's lock checks, and a host suspension past the stale-lock timeout
    // may have let another window take over the lock. A preempted run must
    // not overwrite the new owner's metadata or report completion.
    if (!await writeGenerationLockHeartbeat(lock)) {
        return abortOnLostLock();
    }
    await writeGenerationMetadata(targetDir, lock.lockPath, metadataToWrite);
    // The run examined every output it needed to: its list of the outputs
    // in use is complete.
    return {
        ...result, outputsInUse, deferredUnits: [...deferredUnits], touchedOutputs: [...touchedOutputs],
        recordedImplicitHeaderStamps: recordedImplicitHeaderStamps.size > 0 ? recordedImplicitHeaderStamps : undefined
    };
}

interface CompilerInvocationResult {
    /** The error, in case the compiler could not be run at all. */
    error: Error | undefined;
    /** The captured stdout/stderr output. */
    output: string;
    /**
     * With an extraction pattern (see invokeCompiler): the first group of
     * the FIRST match in the output, or undefined when the output did not
     * match or matched more than once.
     */
    extracted?: string;
    /**
     * With a collection pattern (see invokeCompiler): the first groups of
     * ALL the matches in the output, in order and without repeats -- unlike
     * `extracted`, which is about a single match.
     */
    collected?: string[];
}

function quoteForCmd(arg: string, pctEnvVar?: string): string {
    // cmd.exe quoting: double quotes alone do NOT stop %NAME% expansion on a
    // cmd.exe /c command line. Replacing each literal '%' with %<pctEnvVar>%
    // (where <pctEnvVar> is set to "%" in the child environment) preserves
    // every percent sign because cmd.exe expands %VAR% in a single
    // non-recursive pass before parsing quotes and command arguments.
    const escapedPct: string = pctEnvVar !== undefined ? arg.replace(/%/g, `%${pctEnvVar}%`) : arg;
    if (arg.length === 0 || /[ &|<>^"%,;=!()]/.test(arg)) {
        return `"${escapedPct.replace(/"/g, '""')}"`;
    }
    return escapedPct;
}

/** Pick an environment variable name not already present in env (case-insensitively on Windows). */
function pickUnusedCmdEnvVar(baseName: string, env: NodeJS.ProcessEnv): string {
    const existingLower: Set<string> = new Set<string>(Object.keys(env).map(key => key.toLowerCase()));
    if (!existingLower.has(baseName.toLowerCase())) {
        return baseName;
    }
    let suffix: number = 1;
    while (existingLower.has(`${baseName}_${suffix}`.toLowerCase())) {
        ++suffix;
    }
    return `${baseName}_${suffix}`;
}

/**
 * The failure reported for a unit whose module interface file another unit
 * of the workspace also produces -- the same module name, or a name that
 * differs only in case on a case-insensitive file system (the files are
 * named only by module name, so importing code cannot distinguish the
 * outputs). The unit earlier in file order (the given one) is the one
 * generated.
 */
function duplicateModuleError(moduleFile: string, firstUnit: string): string {
    return `duplicate module interface file '${moduleFile}' (also declared by ${firstUnit}); only the first declaration is generated`;
}

/**
 * Whether a module interface file name is owned by a unit OTHER than the
 * given one: recorded in the last generation's metadata (including other
 * workspaces' records) or predicted as an output by another unit of this
 * run. A superseded output that another source still owns must not be
 * removed. The file names are compared with the file system's semantics
 * (see moduleFileNameKey), so a case-insensitive collision counts.
 */
function isOwnedByOtherUnit(moduleFile: string, interfaceFilePath: string,
    metadata: ModuleGenerationMetadata | undefined, moduleFileNames: Map<string, string>,
    caseInsensitiveModuleFiles: boolean): boolean {
    const moduleFileKey: string = moduleFileNameKey(moduleFile, caseInsensitiveModuleFiles);
    for (const [sourcePath, record] of Object.entries(metadata?.units ?? {})) {
        if (sourcePath !== interfaceFilePath && moduleFileNameKey(record.file, caseInsensitiveModuleFiles) === moduleFileKey) {
            return true;
        }
    }
    for (const [sourcePath, predictedName] of moduleFileNames) {
        if (sourcePath !== interfaceFilePath
            && moduleFileNameKey(`${predictedName}.eifc`, caseInsensitiveModuleFiles) === moduleFileKey) {
            return true;
        }
    }
    return false;
}

/** The state and the process group from a line of /proc/<pid>/stat. */
export interface ProcStat {
    /** The process's state letter ("R" running, "S" sleeping, "Z" a zombie, ...). */
    state: string;
    processGroup: number;
}

/**
 * The state and the process group from a line of /proc/<pid>/stat, whose
 * shape is "<pid> (<comm>) <state> <ppid> <pgrp> ..."; the command name in
 * parentheses may hold spaces and parentheses of its own, so the fields are
 * read after the LAST closing one. Undefined when the line is not one.
 */
export function parseProcStat(stat: string): ProcStat | undefined {
    const end: number = stat.lastIndexOf(")");
    if (end === -1) {
        return undefined;
    }
    const fields: string[] = stat.substring(end + 2).split(" ");
    if (fields.length < 3 || !/^\d+$/.test(fields[2]) || fields[0].length === 0) {
        return undefined;
    }
    return { state: fields[0], processGroup: Number(fields[2]) };
}

/** Whether the states of the system's processes can be read this way (Linux with /proc). */
const hasProcStat: boolean = process.platform === "linux" && fs.existsSync("/proc/self/stat");

/** A look at the members of one process group (see processGroupIsRunning). */
interface MemberScan {
    /** The group that was looked at. */
    pgid: number;
    at: number;
    running: boolean;
}

/**
 * The last look at the members of a process group that still existed (see
 * processGroupIsRunning), kept for the group it was taken for ONLY: the
 * answer for one invocation's group must not be taken for the next
 * invocation's -- the next compiler gets a group of its own, and it may
 * still hold a running process where the previous one held a zombie only.
 */
let lastMemberScan: MemberScan | undefined;

/**
 * Whether a process that can still RUN is left in the given process group
 * (the compiler's: it was started as its own group, see
 * invokeResolvedCompiler). That the group is gone is the cheap answer; on
 * Linux its members are told apart. A process that ended but that nobody
 * waited for yet (a zombie) is still a member, although nothing in it can
 * run -- or write an output -- any more: a normal init waits for the
 * children it inherits at once, but a container whose first process does
 * not keeps them, and a compiler wrapper that leaves a finished background
 * job behind would cost every invocation its timeout there. Elsewhere the
 * group's existence is all that can be told.
 */
async function processGroupIsRunning(pgid: number): Promise<boolean> {
    try {
        process.kill(-pgid, 0);
    } catch {
        return false;
    }
    if (!hasProcStat) {
        return true;
    }
    // The states of all processes are read no more often than this: a
    // look is a walk of /proc, and the group is polled far more often.
    const now: number = Date.now();
    if (lastMemberScan !== undefined && lastMemberScan.pgid === pgid && now - lastMemberScan.at < processTreeTimeouts.memberScanIntervalMs) {
        return lastMemberScan.running;
    }
    // While the look is in flight, and when it finds no member although the
    // group exists (it ended in the meantime, or /proc does not show it),
    // nothing is known: running. Only this look's own record is written
    // below, after its awaits: another group's look may have replaced the
    // remembered one meanwhile.
    const scan: MemberScan = { pgid, at: now, running: true };
    lastMemberScan = scan;
    let entries: string[];
    try {
        entries = await fs.promises.readdir("/proc");
    } catch {
        return true;
    }
    const stats: string[] = await Promise.all(entries
        .filter((entry: string): boolean => /^\d+$/.test(entry))
        .map((pid: string): Promise<string> => fs.promises.readFile(`/proc/${pid}/stat`, "utf8").catch((): string => "")));
    let sawMember: boolean = false;
    for (const stat of stats) {
        const member: ProcStat | undefined = parseProcStat(stat);
        if (member === undefined || member.processGroup !== pgid) {
            continue;
        }
        sawMember = true;
        if (member.state !== "Z") {
            return true;
        }
    }
    scan.running = !sawMember;
    return scan.running;
}

/**
 * Terminate the compiler process itself, and -- on POSIX -- the process
 * group it started (what it started on Windows is terminated afterwards
 * through identity-validated tracking, see terminateKnownDescendants).
 */
async function killProcessTree(child: ChildProcess): Promise<void> {
    if (child.pid === undefined) {
        return;
    }
    if (process.platform === "win32") {
        // The compiler process itself, through its process handle
        // (ChildProcess.kill): that terminates exactly the process that was
        // started -- never a process that got its id after it ended. What
        // the compiler started is terminated through identity-validated
        // tracking afterwards (see terminateKnownDescendants); nothing is
        // enumerated by process id here: the compiler's id may be anybody's
        // by now (this runs at the timeout, after a wrapper exited), and a
        // tree kill by id would also take the processes below an ENDED
        // child of the compiler, whose id may be anybody's as well.
        if (child.exitCode === null && child.signalCode === null) {
            try {
                child.kill();
            } catch {
                /* best effort */
            }
        }
    } else {
        // The compiler was started in its own process group; signal the group.
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch {
            try {
                child.kill("SIGKILL");
            } catch {
                /* best effort */
            }
        }
    }
}

async function invokeCompiler(compilerPath: string, args: string[], cwd: string,
    lockLost?: () => Promise<boolean>, extract?: RegExp, collect?: RegExp): Promise<CompilerInvocationResult> {
    // Resolve the command the way the launch resolves it (see
    // resolveCompilerExecutablePath): on Windows a bare command such as
    // "eccp" can resolve to a batch file ("eccp.cmd") in the working
    // directory or on PATH, which direct spawning cannot launch. The launch
    // branch (cmd.exe or a direct spawn) is therefore chosen for the
    // RESOLVED executable, not for the configured spelling, and the
    // resolved path is what gets invoked.
    const resolvedCompilerPath: string = await resolveCompilerExecutablePath(compilerPath, cwd) ?? compilerPath;
    return invokeResolvedCompiler(resolvedCompilerPath, args, cwd, lockLost, extract, collect);
}

/**
 * Run the RESOLVED compiler executable (see invokeCompiler): batch files
 * (".cmd"/".bat") on Windows go through cmd.exe, everything else is spawned
 * directly. With `extract`, the output is not captured as a whole (a
 * preprocess-only pass can emit megabytes): each incoming chunk is searched
 * in its entirety for the pattern, and the first match's first group is
 * reported as `extracted` -- unless the output matches a second time, in
 * which case nothing is. With `collect`, every match's first group is
 * reported as `collected` as well (the line markers of a preprocessed unit,
 * say); with either, the output is not captured as a whole. The patterns
 * are searched in the standard output only; the standard error is captured
 * for the failure message.
 */
function invokeResolvedCompiler(compilerPath: string, args: string[], cwd: string,
    lockLost?: () => Promise<boolean>, extract?: RegExp, collect?: RegExp): Promise<CompilerInvocationResult> {
    return new Promise<CompilerInvocationResult>((resolve) => {
        let output: string = "";
        // The extraction state: the unmatched tail of the output, the first
        // match, and whether a second one followed (see invokeCompiler).
        // The tail is the output's last -- possibly partial -- line: a match
        // begins at a line start, so nothing before it can complete a match.
        let extractionTail: string = "";
        let extracted: string | undefined;
        let extractionAmbiguous: boolean = false;
        const extractor: RegExp | undefined = extract === undefined ? undefined
            : new RegExp(extract.source, extract.flags.includes("g") ? extract.flags : `${extract.flags}g`);
        // The collection state (see invokeCompiler): its own tail, since
        // both patterns begin at a line start and keep their own place.
        const collector: RegExp | undefined = collect === undefined ? undefined
            : new RegExp(collect.source, collect.flags.includes("g") ? collect.flags : `${collect.flags}g`);
        let collectionTail: string = "";
        const collected: string[] = [];
        const collectedSeen: Set<string> = new Set<string>();
        // The output is decoded incrementally, per stream: a chunk can end
        // inside a multi-byte character (a path with letters outside ASCII),
        // and decoding each chunk on its own turns its halves into
        // replacement characters -- the file a line marker names would not
        // be recognized, and neither tracked nor fingerprinted.
        // The two streams are kept APART. The standard output is where the
        // preprocessed unit and its line markers are, and only it is
        // searched; the standard error holds the diagnostics, and is kept
        // for the failure message. Fed to the same search, a warning on the
        // error stream between two halves of a line marker on the output
        // stream got between them, and the marker -- with the header it
        // names -- was lost.
        const stdoutDecoder: StringDecoder = new StringDecoder("utf8");
        const stderrDecoder: StringDecoder = new StringDecoder("utf8");
        const appendOutput = (chunk: Buffer | string): void => {
            const chunkText: string = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
            if (collector !== undefined && collected.length < 10000) {
                collector.lastIndex = 0;
                // The retained tail included: a match the chunk boundary
                // cut in two completes only in its next chunk.
                const searched: string = collectionTail + chunkText;
                // What of the text no match consumed any more: ALL of it
                // when none did. (Starting from the end dropped a partial
                // line marker: '# 12 "/sdk/include/ap' collected nothing,
                // and so did the 'i.h"' that completed it in the next
                // chunk.)
                let rest: number = 0;
                while (collected.length < 10000) {
                    const match: RegExpExecArray | null = collector.exec(searched);
                    if (match === null) {
                        break;
                    }
                    rest = collector.lastIndex;
                    if (!collectedSeen.has(match[1])) {
                        collectedSeen.add(match[1]);
                        collected.push(match[1]);
                    }
                }
                // Only the last -- possibly partial -- line of it is retained
                // for the next chunk: a match begins at a line start, so
                // nothing before it can complete one.
                collectionTail = searched.substring(rest);
                collectionTail = collectionTail.substring(collectionTail.lastIndexOf("\n") + 1);
                // A partial line too long for a line marker is none, and is
                // not waited for. One character stays that can neither start
                // a match nor be the whitespace before one: the rest of that
                // line, in the chunks to come, is not taken for a line of its
                // own.
                if (collectionTail.length > maxLineMarkerLength) {
                    collectionTail = "\0";
                }
            }
            if (extractor === undefined) {
                if (collector === undefined) {
                    output += chunkText;
                    // Bound the captured output.
                    if (output.length > 16384) {
                        output = output.substring(0, 16384);
                    }
                }
                return;
            }
            if (extractionAmbiguous) {
                return;
            }
            // The complete incoming output is searched -- a declaration near
            // the beginning of a large chunk must not be cut off -- and only
            // the unmatched tail is retained for the next chunk.
            const text: string = extractionTail + chunkText;
            let searchFrom: number = 0;
            for (;;) {
                extractor.lastIndex = searchFrom;
                const match: RegExpExecArray | null = extractor.exec(text);
                if (match === null) {
                    break;
                }
                if (extracted !== undefined) {
                    // A second match in the output.
                    extracted = undefined;
                    extractionAmbiguous = true;
                    return;
                }
                extracted = match[1];
                searchFrom = match.index + match[0].length;
            }
            const unmatched: string = text.substring(searchFrom);
            extractionTail = unmatched.substring(unmatched.lastIndexOf("\n") + 1);
            // Bounded like the collector's tail: a partial line longer than
            // any declaration is not waited for (it would be carried along
            // and searched again with every chunk), and one character stays
            // that can neither start a match nor be the whitespace before
            // one.
            if (extractionTail.length > maxLineMarkerLength) {
                extractionTail = "\0";
            }
        };
        // The diagnostics: captured for the failure message, bounded, and
        // searched for nothing.
        const appendDiagnostics = (chunk: Buffer | string): void => {
            output += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
            if (output.length > 16384) {
                output = output.substring(0, 16384);
            }
        };

        let child: ChildProcess;
        // Taken before the process is started: it was created no earlier --
        // the lower bound for its children while its own creation time is
        // unknown (see ProcessRoot.started).
        const startedAt: number = Date.now();
        // compilerPath is the RESOLVED executable (see invokeCompiler).
        const isCmdScript: boolean = process.platform === "win32" && /\.(cmd|bat)$/i.test(compilerPath);
        if (isCmdScript) {
            // cmd scripts cannot be spawned directly on Windows. The
            // command is already cmd.exe-quoted (quoteForCmd), so it is
            // passed VERBATIM -- Node's Windows argument quoting would
            // backslash-escape the quotes, which cmd.exe does not
            // understand (a compiler path containing spaces, e.g.
            // "C:\Program Files\tools\compiler.cmd", would fail to launch).
            // With /s, cmd.exe strips the outermost quotes of the string
            // after /c and executes the rest verbatim.
            const allTokens: string[] = [compilerPath, ...args];
            const hasPercent: boolean = allTokens.some(token => token.includes("%"));
            const pctEnvVar: string | undefined = hasPercent ? pickUnusedCmdEnvVar("__CPPTOOLS_CMD_PCT", process.env) : undefined;
            const childEnv: NodeJS.ProcessEnv | undefined = pctEnvVar !== undefined
                ? { ...process.env, [pctEnvVar]: "%" }
                : undefined;
            const command: string = allTokens.map(token => quoteForCmd(token, pctEnvVar)).join(" ");
            child = spawn(process.env.comspec ?? "cmd.exe", ["/d", "/s", "/c", `"${command}"`],
                childEnv !== undefined
                    ? { cwd, windowsVerbatimArguments: true, env: childEnv }
                    : { cwd, windowsVerbatimArguments: true });
        } else {
            // On non-Windows platforms the compiler runs in its own process
            // group so that a timeout can kill the whole tree.
            child = spawn(compilerPath, args, { cwd, detached: process.platform !== "win32" });
        }

        let settled: boolean = false;
        let timedOut: boolean = false;
        let lockLostDuringInvocation: boolean = false;
        let lockMonitorTimer: NodeJS.Timeout | undefined;
        let graceTimer: NodeJS.Timeout | undefined;
        // The pending process-tree termination (started by the timeout or
        // the lock monitor): the invocation settles only after it finished,
        // so the direct child exiting early (closing the output pipes)
        // cannot settle the invocation while descendants are still being
        // terminated -- the generation lock must not be released while they
        // can still write. Started once, however often it is requested.
        let termination: Promise<void> | undefined;
        // The whole termination once it began (see expire): the compiler's
        // process tree, then the processes it left behind. The invocation
        // settles only once it is over.
        let terminating: Promise<void> | undefined;
        // The compiler process itself, with its creation time once the
        // helper saw it running (see remember), and -- once it has exited --
        // when that was first seen (its "exit" event, or when it was
        // killed): from then on only what was created before that moment
        // counts as its own.
        const root: ProcessRoot = { pid: child.pid ?? -1, created: "", started: startedAt };
        const terminateTree: () => void = (): void => {
            if (termination === undefined) {
                root.deadBy ??= Date.now();
                termination = killProcessTree(child);
            }
        };
        // The processes the compiler started, as observed while it ran and
        // while the invocation waited for them (process id -> its record).
        // A compiler wrapper may return before the work is done: a process
        // it started, with its standard output redirected, holds none of the
        // pipes whose closing announces the compiler's exit -- nothing would
        // wait for it, and the generation lock could be released while it
        // still writes its output. The invocation therefore settles only once
        // the compiler AND every process it started are gone (see
        // awaitDescendants). A process is only ever told from an unrelated
        // one that got its id later by its creation time, and what is found
        // below an ended process by when that was seen ended (see
        // WindowsProcessTree).
        const descendants: Map<number, TrackedProcess> = new Map<number, TrackedProcess>();
        // Records what a query found: a recorded process seen ended for the
        // first time gets that moment -- from then on, only what was created
        // before it counts as its own -- and the running ones are recorded
        // (the compiler's own creation time with it: what started before the
        // compiler is not its child, see WindowsProcessTree).
        const remember = (query: TreeQuery): void => {
            const now: number = Date.now();
            for (const pid of query.gone) {
                const tracked: TrackedProcess | undefined = descendants.get(pid);
                if (tracked !== undefined && tracked.deadBy === undefined) {
                    tracked.deadBy = now;
                }
            }
            for (const tracked of query.live) {
                if (tracked.pid === root.pid) {
                    root.created = tracked.created;
                    continue;
                }
                descendants.set(tracked.pid, { pid: tracked.pid, created: tracked.created, deadBy: descendants.get(tracked.pid)?.deadBy });
            }
        };
        // The moment the invocation times out.
        const deadline: number = Date.now() + compilerInvocationTimeouts.timeoutMs;
        // Terminates the compiler's known descendants on Windows (see
        // WindowsProcessTree); nowhere else are they known individually.
        // AFTER the compiler's own process tree: killing a batch file's
        // child first lets the batch run on to its next line, and write its
        // output, before the file's interpreter is terminated.
        const terminateKnownDescendants = async (): Promise<void> => {
            if (process.platform !== "win32" || child.pid === undefined) {
                return;
            }
            await termination;
            await WindowsProcessTree.shared.terminate(root, descendants).then((): void => undefined, (): void => undefined);
        };
        // Asks which of the compiler's processes are running (Windows only):
        // undefined when there is nothing to ask.
        const queryTree = async (): Promise<TreeQuery | undefined> => {
            if (process.platform !== "win32" || child.pid === undefined || settled) {
                return undefined;
            }
            const query: TreeQuery = await WindowsProcessTree.shared.liveDescendants(root, descendants)
                .catch((): TreeQuery => ({ live: [], gone: [] }));
            remember(query);
            return query;
        };
        // Observes the running compiler's process tree: every process seen
        // alive below the compiler is recorded, which is how it is found
        // again after it -- or the process that started it -- ended. At most
        // one observation is in flight: they are skipped while one is.
        let observing: boolean = false;
        const observeTree = async (): Promise<void> => {
            if (observing) {
                return;
            }
            observing = true;
            try {
                await queryTree();
            } finally {
                observing = false;
            }
        };
        let observationTimer: NodeJS.Timeout | undefined;
        if (process.platform === "win32") {
            // Observed at once, not at the first tick: a wrapper that lives
            // only a few dozen milliseconds must be seen running once for
            // its creation time to be known.
            void observeTree();
            observationTimer = setInterval((): void => {
                void observeTree();
            }, processTreeTimeouts.observationIntervalMs);
        }
        const stopObserving = (): void => {
            if (observationTimer !== undefined) {
                clearInterval(observationTimer);
                observationTimer = undefined;
            }
        };
        const settle: (result: CompilerInvocationResult) => void = (result: CompilerInvocationResult) => {
            if (!settled) {
                settled = true;
                stopObserving();
                clearTimeout(timeoutTimer);
                clearTimeout(graceTimer);
                if (lockMonitorTimer !== undefined) {
                    clearInterval(lockMonitorTimer);
                    lockMonitorTimer = undefined;
                }
                resolve(collector === undefined ? result : { ...result, collected });
            }
        };
        if (lockLost !== undefined) {
            // While the compiler runs, keep checking that this process still
            // owns the generation lock (and refresh the heartbeat): when the
            // lock was taken over, the compiler is killed promptly instead of
            // running (and writing) to completion -- concurrent writes
            // from two generations are bounded to the monitoring interval.
            lockMonitorTimer = setInterval(() => {
                void lockLost().then((lost: boolean) => {
                    if (lost && !settled && !lockLostDuringInvocation) {
                        lockLostDuringInvocation = true;
                        output += "\n(generation lock lost)";
                        terminateTree();
                        // The tree first, the rest after it (see
                        // terminateKnownDescendants).
                        terminating = (termination ?? Promise.resolve()).then((): Promise<void> => terminateKnownDescendants());
                    }
                }).catch(() => undefined);
            }, compilerInvocationTimeouts.lockMonitorIntervalMs);
        }
        // Waits for the processes the compiler started once it has exited
        // itself (see descendants): a wrapper that returns while a detached
        // process finishes its work, or a script that leaves a background
        // job behind, must not let the invocation settle -- and the
        // generation lock be released -- while that process can still
        // write. They get until the invocation's deadline; then they are
        // terminated and the invocation fails once that is over (see
        // expire). A termination already in flight (the timeout, a lost
        // lock) is awaited instead: everything the compiler started is
        // being killed then. Whatever this waiting finds is recorded like
        // an observation: a process found here may start a detached one and
        // exit before the next query, and must be findable then.
        const awaitDescendants = async (): Promise<void> => {
            if (child.pid === undefined || settled) {
                return;
            }
            for (;;) {
                if (terminating !== undefined) {
                    await terminating;
                    return;
                }
                if (process.platform === "win32") {
                    const query: TreeQuery | undefined = await queryTree();
                    if (query === undefined || query.live.length === 0) {
                        break;
                    }
                } else {
                    // The compiler ran in its own process group (see the
                    // spawn above): once it holds nothing that can still
                    // run, nothing of it can write any more. (A process that
                    // left the group cannot be attributed to the
                    // compilation.)
                    const groupStillRunning: boolean = await processGroupIsRunning(child.pid);
                    if (!groupStillRunning) {
                        break;
                    }
                }
                if (Date.now() >= deadline) {
                    await expire();
                    return;
                }
                await new Promise<void>((resolve: () => void): void => {
                    setTimeout(resolve, processTreeTimeouts.drainIntervalMs);
                });
            }
            // Nothing of the compiler is running any more -- or a
            // termination that began while the last query was in flight
            // (the deadline, a lost lock) already ended the processes it
            // found. The invocation still settles only once that is over:
            // the kill may be in progress, and the generation lock must not
            // be released while a descendant can still be writing.
            await (terminating ?? Promise.resolve());
        };
        // The invocation timed out -- or the compiler exited but left
        // processes behind until its deadline (see awaitDescendants):
        // everything it started is terminated, and the invocation fails. A
        // wrapper can exit with code 0 while a descendant is still writing
        // the output, so the exit code must not be trusted then.
        const expire = (): Promise<void> => {
            if (timedOut) {
                return terminating ?? Promise.resolve();
            }
            timedOut = true;
            output += "\n(timeout)";
            // Kill the process tree first (bounded, awaited): the invocation
            // must not settle -- and the generation lock must not be
            // released -- while a descendant of the timed-out compiler can
            // still be writing outputs. The compiler's own process tree
            // first; what escaped it (a process left behind by a wrapper
            // that already exited) after it.
            terminateTree();
            terminating = (termination ?? Promise.resolve()).then((): Promise<void> => terminateKnownDescendants());
            void terminating.then(() => {
                // Do not rely on the "close" event alone: a descendant
                // retaining the stdout/stderr pipes would keep it from
                // firing. Destroy the streams and settle after a grace
                // period regardless.
                child.stdout?.destroy();
                child.stderr?.destroy();
                graceTimer = setTimeout(() => {
                    settle({ error: new Error("timed out"), output, extracted });
                }, compilerInvocationTimeouts.killGraceMs);
            });
            return terminating;
        };
        const timeoutTimer: NodeJS.Timeout = setTimeout(() => {
            void expire();
        }, compilerInvocationTimeouts.timeoutMs);

        child.stdout?.on('data', (chunk: Buffer): void => appendOutput(chunk));
        child.stderr?.on('data', (chunk: Buffer): void => appendDiagnostics(chunk));
        child.on('error', (err: Error) => {
            stopObserving();
            if (terminating !== undefined) {
                // The error came from the kill of a process that had just
                // exited (see killProcessTree): the termination in flight
                // settles the invocation -- not this, and not before it.
                return;
            }
            settle({ error: err, output, extracted });
        });
        child.on('exit', () => {
            // The compiler itself has ended: from now on only what was
            // created before this moment counts as its own (see root). Its
            // process handle closes with this, so its id can be given to
            // another process from now on.
            root.deadBy ??= Date.now();
        });
        child.on('close', (code: number | null) => {
            stopObserving();
            const settleWithResult: () => void = (): void => {
                if (lockLostDuringInvocation) {
                    // The compiler was killed because the generation lock was
                    // taken over: the output (if any) was written by a run that
                    // no longer owns the directory.
                    settle({ error: new Error("the generation lock was lost"), output, extracted });
                } else if (timedOut) {
                    // The invocation was killed by the timeout: a wrapper can
                    // exit with code 0 while a descendant kept writing until
                    // it was killed. The timeout must override the
                    // successful exit code -- the output may be partial.
                    settle({ error: new Error("timed out"), output, extracted });
                } else if (code === 0) {
                    settle({ error: undefined, output, extracted });
                } else {
                    settle({ error: new Error(`exited with code ${code}`), output, extracted });
                }
            };
            // The compiler itself has exited: the invocation settles once
            // nothing it started is running any more.
            void awaitDescendants().then(settleWithResult, settleWithResult);
        });
    });
}
