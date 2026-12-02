/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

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

/** File extensions that (by convention) hold module interface units. */
export const moduleInterfaceExtensions: readonly string[] = ['.cppm', '.ixx', '.ccm'];

/** The glob used to find module interface units in the workspace. */
export const moduleInterfaceGlob: string = '**/*{.cppm,.ixx,.ccm}';

/** Per-file compilation timeout in milliseconds. */
const compileTimeoutMs: number = 30000;

export function isModuleInterfaceFileName(filePath: string): boolean {
    return moduleInterfaceExtensions.some(ext => filePath.toLowerCase().endsWith(ext));
}

/**
 * Extract the module name from the source of a module interface unit, e.g.
 * "math" from "export module math;". Module units with partitions
 * ("export module m:p;") map to the "m-p" name the engine uses for their
 * module interface files. Returns undefined when no module declaration is
 * found.
 */
export function parseModuleName(source: string): string | undefined {
    const match: RegExpMatchArray | null = source.match(/export\s+module\s+([A-Za-z0-9_][A-Za-z0-9_.:]*)\s*;/);
    if (!match) {
        return undefined;
    }
    const fullName: string = match[1];
    const colonIndex: number = fullName.indexOf(':');
    if (colonIndex > 0) {
        // A module partition: the engine names its module interface files
        // "<module>-<partition>".
        return `${fullName.substring(0, colonIndex)}-${fullName.substring(colonIndex + 1)}`;
    }
    return fullName;
}

/**
 * The "--c++NN" arguments to pass to the front end, derived from the C++
 * standard of the workspace (modules require C++20 or later).
 */
export function getEdgStandardArgs(cppStandard: string | undefined): string[] {
    switch (cppStandard) {
        case "c++23":
            return ["--c++23"];
        case "c++26":
            return ["--c++26"];
        default:
            return ["--c++20"];
    }
}

/**
 * Determine whether the module interface file for the given interface source
 * is missing or older than the source and therefore needs to be (re)generated
 * into targetDir. Returns true when the module name cannot be determined from
 * the source, so the compiler gets the final say.
 */
export async function moduleFileNeedsRegeneration(interfaceFilePath: string, targetDir: string): Promise<boolean> {
    let source: string;
    try {
        source = await fs.promises.readFile(interfaceFilePath, "utf8");
    } catch {
        return true;
    }
    const moduleName: string | undefined = parseModuleName(source);
    if (!moduleName) {
        return true;
    }
    const moduleFile: string = path.join(targetDir, `${moduleName}.eifc`);
    try {
        const [sourceStat, moduleFileStat] = await Promise.all([
            fs.promises.stat(interfaceFilePath),
            fs.promises.stat(moduleFile)
        ]);
        return moduleFileStat.mtimeMs < sourceStat.mtimeMs;
    } catch {
        // The module file does not exist (or cannot be stat'ed).
        return true;
    }
}

export interface ModuleFileGenerationResult {
    /** Interface files whose module interface file was (re)generated. */
    generated: string[];
    /** Interface files whose module interface file was already up to date. */
    skipped: string[];
    /** Interface files whose compilation failed, with the error output. */
    failed: { file: string; error: string }[];
}

/**
 * Compile the given module interface units with the front end at
 * compilerPath, writing the .eifc module interface files into targetDir (which
 * must be on the module search path). Files whose module interface file is
 * already up to date are skipped. Runs the compilations sequentially; each
 * compilation is subject to a timeout.
 */
export async function generateModuleFiles(compilerPath: string, interfaceFilePaths: string[], targetDir: string,
    cppStandard: string | undefined, log: (message: string) => void): Promise<ModuleFileGenerationResult> {

    const result: ModuleFileGenerationResult = { generated: [], skipped: [], failed: [] };
    await fs.promises.mkdir(targetDir, { recursive: true });
    const compilerArgs: string[] = [...getEdgStandardArgs(cppStandard), "--modules", "--module_interface"];

    for (const interfaceFilePath of interfaceFilePaths) {
        if (!await moduleFileNeedsRegeneration(interfaceFilePath, targetDir)) {
            result.skipped.push(interfaceFilePath);
            continue;
        }
        const spawned: CompilerInvocationResult = await invokeCompiler(compilerPath, [...compilerArgs, interfaceFilePath], targetDir);
        if (spawned.error === undefined) {
            result.generated.push(interfaceFilePath);
            if (spawned.output) {
                log(`module interface file generated for ${path.basename(interfaceFilePath)}: ${spawned.output}`);
            }
        } else {
            result.failed.push({ file: interfaceFilePath, error: spawned.output || spawned.error.message });
            log(`module interface file generation failed for ${interfaceFilePath}: ${spawned.output || spawned.error}`);
        }
    }
    return result;
}

interface CompilerInvocationResult {
    /** The error, in case the compiler could not be run at all. */
    error: Error | undefined;
    /** The captured stdout/stderr output. */
    output: string;
}

function quoteForCmd(arg: string): string {
    // cmd.exe quoting: quote arguments that could contain spaces or
    // characters that cmd interprets.
    if (/[ &|<>^"%,;]/.test(arg) || arg.includes(' ')) {
        return `"${arg.replace(/"/g, '""')}"`;
    }
    return arg;
}

async function invokeCompiler(compilerPath: string, args: string[], cwd: string): Promise<CompilerInvocationResult> {
    return new Promise<CompilerInvocationResult>((resolve) => {
        let output: string = "";
        const appendOutput: (chunk: Buffer | string) => void = (chunk: Buffer | string) => {
            output += chunk.toString();
            // Bound the captured output.
            if (output.length > 16384) {
                output = output.substring(0, 16384);
            }
        };

        let child: ReturnType<typeof spawn>;
        const isCmdScript: boolean = process.platform === "win32" && /\.(cmd|bat)$/i.test(compilerPath);
        if (isCmdScript) {
            // cmd scripts cannot be spawned directly on Windows.
            const command: string = [compilerPath, ...args].map(quoteForCmd).join(" ");
            child = spawn(process.env.comspec ?? "cmd.exe", ["/d", "/s", "/c", command], { cwd });
        } else {
            child = spawn(compilerPath, args, { cwd });
        }

        const timer: NodeJS.Timeout = setTimeout(() => {
            output += "\n(timeout)";
            child.kill();
        }, compileTimeoutMs);

        child.stdout?.on('data', appendOutput);
        child.stderr?.on('data', appendOutput);
        child.on('error', (err: Error) => {
            clearTimeout(timer);
            resolve({ error: err, output });
        });
        child.on('close', (code: number | null) => {
            clearTimeout(timer);
            if (code === 0) {
                resolve({ error: undefined, output });
            } else {
                resolve({ error: new Error(`exited with code ${code}`), output });
            }
        });
    });
}
