/* --------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All Rights Reserved.
 *  See 'LICENSE' in the project root for license information.
 *  ------------------------------------------------------------------------------------------ */
'use strict';

import { Minimatch } from 'minimatch';
import * as fs from 'node:fs';
import * as path from 'path';

/** An enabled "files.watcherExclude" pattern, ready to be matched against paths. */
interface ExclusionPattern {
    /**
     * The folder a relative pattern is anchored at -- the base of VS Code's
     * relative pattern, compared literally -- or undefined for a pattern
     * that is matched against full paths (a pattern starting with two
     * asterisks, or an absolute pattern).
     */
    base: string | undefined;
    /** The spellings of the (relative or full) pattern that all denote the same exclusion. */
    matchers: Minimatch[];
}

/**
 * The "files.watcherExclude" patterns of a workspace folder, evaluated the
 * way VS Code applies them to the RECURSIVE watchers of that folder -- the
 * workspace-wide file watcher and the extension's own directory watchers
 * alike: a change under an excluded path raises no event there. Non-recursive
 * (per-file) watchers are not subject to the exclusions: VS Code sets those
 * up to report exactly the otherwise excluded files. A file that VS Code
 * excludes therefore needs a per-file watcher; treating it as covered by a
 * recursive watcher leaves the generated modules stale when it changes.
 *
 * The patterns are handled like VS Code's ("files.watcherExclude"): only the
 * patterns enabled with `true` exclude, and like VS Code's relative pattern
 * a pattern that is neither absolute nor starting with "**" is anchored at
 * the workspace folder -- its base is compared literally (glob characters in
 * the folder's path are just characters), and only the part of a path that
 * is below the base is matched against the pattern. The evaluation errs
 * toward "excluded": where it differs from VS Code's glob matcher, a file
 * that is not actually excluded merely gets a per-file watcher, which
 * reports its changes either way.
 */
export class WatcherExclusions {
    private readonly patterns: ExclusionPattern[] = [];

    /**
     * @param watcherExclude The "files.watcherExclude" setting of the workspace folder (pattern to enabled).
     * @param workspaceFolderPath The path of the workspace folder its recursive watchers are rooted at.
     * @param ignoreCase Whether paths are compared case-insensitively (VS Code does so on every platform but Linux).
     */
    constructor(watcherExclude: { [pattern: string]: boolean } | undefined, workspaceFolderPath: string | undefined, ignoreCase: boolean) {
        for (const pattern of Object.keys(watcherExclude ?? {})) {
            if (!pattern || watcherExclude?.[pattern] !== true) {
                continue;
            }
            // Like VS Code's globs, a backslash is a path separator here,
            // never an escape character.
            const portablePattern: string = pattern.replace(/\\/g, '/');
            // Like VS Code's relative pattern, a pattern that is neither
            // absolute nor starting with "**" is anchored at the workspace
            // folder.
            const base: string | undefined = workspaceFolderPath !== undefined && !path.isAbsolute(pattern) && !portablePattern.startsWith("**")
                ? path.resolve(workspaceFolderPath) : undefined;
            const matchers: Minimatch[] = [];
            for (const variant of WatcherExclusions.variants(portablePattern)) {
                // "#" and "!" are ordinary characters in VS Code's patterns;
                // Minimatch would take a leading one for a comment or a
                // negation, and a pattern like "#generated/**" would then
                // exclude nothing.
                matchers.push(new Minimatch(variant, { nocase: ignoreCase, dot: true, noext: true, nonegate: true, nocomment: true }));
            }
            if (matchers.length > 0) {
                this.patterns.push({ base, matchers });
            }
        }
    }

    /** Whether an enabled pattern excludes the given path. */
    public excludes(filePath: string): boolean {
        return this.patterns.some((pattern: ExclusionPattern): boolean => {
            if (pattern.base === undefined) {
                return pattern.matchers.some((matcher: Minimatch): boolean => matcher.match(filePath.replace(/\\/g, '/')));
            }
            // A relative pattern: only a path below the base can match, and
            // only its part below the base is matched (the base itself is
            // compared as a literal, with the platform's path semantics).
            const relativePath: string = path.relative(pattern.base, path.resolve(filePath));
            if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
                return false;
            }
            return pattern.matchers.some((matcher: Minimatch): boolean => matcher.match(relativePath.replace(/\\/g, '/')));
        });
    }

    /**
     * The spellings of a pattern that all denote the same exclusion. A
     * pattern that names a DIRECTORY excludes what lies below it as well,
     * like an exclude of VS Code's watcher (a folder that is excluded is
     * excluded with its contents, whether it is named by a path or by a
     * glob): the directory itself is added for a pattern that names its
     * contents, and the contents for one that names the directory --
     * conservatively, for any pattern, since a directory matching a file
     * pattern is excluded with its contents too.
     */
    private static variants(pattern: string): string[] {
        const variants: string[] = [pattern];
        if (pattern.endsWith("/**")) {
            variants.push(pattern.substring(0, pattern.length - 3));
        } else if (pattern.endsWith("/")) {
            variants.push(pattern.substring(0, pattern.length - 1));
            variants.push(`${pattern}**`);
        } else {
            variants.push(`${pattern}/**`);
        }
        return variants.filter((variant: string): boolean => variant !== "" && variant !== "/");
    }
}

/**
 * The watch pattern for the one file with the given name. VS Code matches a
 * file watcher's pattern as a glob, and its globs have no escape character:
 * a name like "values[1].h" would make the pattern a character class that
 * does not match the file itself. A character class with a single character
 * matches that character literally ("[[]" for "[", "[]]" for "]") -- the
 * form VS Code's own glob tests use. VS Code also trims a pattern, so a
 * leading or trailing space goes into a class of its own.
 */
export function fileWatchPattern(fileName: string): string {
    return fileName
        .replace(/[*?[\]{}]/g, (character: string): string => `[${character}]`)
        .replace(/^\s+|\s+$/g, (whitespace: string): string => whitespace.replace(/[\s\S]/g, (character: string): string => `[${character}]`));
}

/**
 * The files that changed while the generation that began with the EARLIER
 * snapshot ran: a file that both snapshots contain and whose state differs
 * (a different modification time or size, or missing in one of them). Both
 * snapshots cover the same files -- the files that no watcher reports are
 * determined before anything is compiled -- so an edited and a deleted file
 * alike are recognized by comparing their states.
 */
export function changedDuringGeneration(before: ReadonlyMap<string, FileStamp | undefined>, after: ReadonlyMap<string, FileStamp | undefined>): string[] {
    const changed: string[] = [];
    for (const [filePath, stampAfter] of after) {
        if (before.has(filePath) && !sameFileStamp(before.get(filePath), stampAfter)) {
            changed.push(filePath);
        }
    }
    return changed;
}

/**
 * The state of a file whose change must be noticed without watcher events:
 * its modification time and size -- and, for a symbolic link, which file it
 * leads to.
 */
export interface FileStamp {
    mtimeMs: number;
    size: number;
    /**
     * The real path a symbolic link leads to (absent for a plain file). The
     * followed modification time and size do not tell a retargeted link
     * apart when the new target happens to share them: a link to "v2/api.h"
     * denotes other contents than one to "v1/api.h", whatever their stamps.
     */
    linkTarget?: string;
}

/** The stamp of the given file, or undefined when it does not exist (any more). */
export function statFileStamp(filePath: string): FileStamp | undefined {
    try {
        const stats: fs.Stats = fs.statSync(filePath);
        const stamp: FileStamp = { mtimeMs: stats.mtimeMs, size: stats.size };
        if (fs.lstatSync(filePath).isSymbolicLink()) {
            try {
                stamp.linkTarget = fs.realpathSync(filePath);
            } catch {
                // A link whose target cannot be resolved (any more): it is
                // not "no link" -- the empty target keeps that visible.
                stamp.linkTarget = "";
            }
        }
        return stamp;
    } catch {
        return undefined;
    }
}

/**
 * Whether two stamps denote the same state of a file: both missing, or the
 * same modification time and size and (for a symbolic link) the same target.
 */
/** Whether two stamps denote the same state of a file: both missing, or the same modification time, size, and link target. */
export function sameFileStamp(stampA: FileStamp | undefined, stampB: FileStamp | undefined): boolean {
    return stampA === stampB
        || (stampA !== undefined && stampB !== undefined && stampA.mtimeMs === stampB.mtimeMs && stampA.size === stampB.size
            && stampA.linkTarget === stampB.linkTarget);
}

/**
 * The files whose state differs between two snapshots: a file that
 * appeared, that disappeared, or whose modification time or size changed.
 * A missing file is part of a snapshot with an undefined stamp, so that its
 * appearance -- e.g. of a header an include resolves to once it exists --
 * is a change too.
 */
export function changedFileStamps(before: ReadonlyMap<string, FileStamp | undefined>, after: ReadonlyMap<string, FileStamp | undefined>): string[] {
    const changed: string[] = [];
    for (const [filePath, stampBefore] of before) {
        if (!sameFileStamp(stampBefore, after.get(filePath))) {
            changed.push(filePath);
        }
    }
    for (const [filePath, stampAfter] of after) {
        if (!before.has(filePath) && stampAfter !== undefined) {
            changed.push(filePath);
        }
    }
    return changed;
}
