/* --------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All Rights Reserved.
 *  See 'LICENSE' in the project root for license information.
 *  ------------------------------------------------------------------------------------------ */
'use strict';

import { Minimatch } from 'minimatch';
import * as fs from 'node:fs';
import * as path from 'path';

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
 * patterns enabled with `true` exclude, and a pattern is matched against full
 * paths -- a pattern that is neither absolute nor starting with "**" is
 * anchored at the workspace folder. The evaluation errs toward "excluded":
 * where it differs from VS Code's glob matcher, a file that is not actually
 * excluded merely gets a per-file watcher, which reports its changes either
 * way.
 */
export class WatcherExclusions {
    private readonly matchers: Minimatch[] = [];

    /**
     * @param watcherExclude The "files.watcherExclude" setting of the workspace folder (pattern to enabled).
     * @param workspaceFolderPath The path of the workspace folder its recursive watchers are rooted at.
     * @param ignoreCase Whether paths are matched case-insensitively (VS Code does so on every platform but Linux).
     */
    constructor(watcherExclude: { [pattern: string]: boolean } | undefined, workspaceFolderPath: string | undefined, ignoreCase: boolean) {
        for (const pattern of Object.keys(watcherExclude ?? {})) {
            if (watcherExclude?.[pattern] !== true) {
                continue;
            }
            for (const variant of WatcherExclusions.variants(WatcherExclusions.anchor(pattern, workspaceFolderPath))) {
                this.matchers.push(new Minimatch(variant, { nocase: ignoreCase, dot: true, noext: true, nonegate: true }));
            }
        }
    }

    /** Whether an enabled pattern excludes the given path. */
    public excludes(filePath: string): boolean {
        const portablePath: string = filePath.replace(/\\/g, '/');
        return this.matchers.some((matcher: Minimatch): boolean => matcher.match(portablePath));
    }

    /**
     * The pattern as matched against full paths, with forward slashes. Like
     * VS Code, a pattern that is not absolute and does not start with "**"
     * is relative to the workspace folder; other patterns are used as they
     * are.
     */
    private static anchor(pattern: string, workspaceFolderPath: string | undefined): string {
        const portablePattern: string = pattern.replace(/\\/g, '/');
        if (workspaceFolderPath !== undefined && !path.isAbsolute(pattern) && !portablePattern.startsWith("**")) {
            return `${workspaceFolderPath.replace(/\\/g, '/')}/${portablePattern}`;
        }
        return portablePattern;
    }

    /**
     * The spellings of a pattern that all denote the same exclusion: the
     * pattern itself, and -- conservatively -- the directory itself for a
     * pattern that names a directory's contents ("build/**" or "build/").
     */
    private static variants(anchoredPattern: string): string[] {
        const variants: string[] = [anchoredPattern];
        if (anchoredPattern.endsWith("/**")) {
            variants.push(anchoredPattern.substring(0, anchoredPattern.length - 3));
        }
        if (anchoredPattern.endsWith("/")) {
            variants.push(anchoredPattern.substring(0, anchoredPattern.length - 1));
            variants.push(`${anchoredPattern}**`);
        }
        return variants.filter((variant: string): boolean => variant !== "");
    }
}

/** The stat fields of a file whose change must be noticed without watcher events. */
export interface FileStamp {
    mtimeMs: number;
    size: number;
}

/** The stamp of the given file, or undefined when it does not exist (any more). */
export function statFileStamp(filePath: string): FileStamp | undefined {
    try {
        const stats: fs.Stats = fs.statSync(filePath);
        return { mtimeMs: stats.mtimeMs, size: stats.size };
    } catch {
        return undefined;
    }
}

/**
 * The files whose stamp differs between two snapshots: a file that
 * appeared, that disappeared, or whose modification time or size changed.
 */
export function changedFileStamps(before: ReadonlyMap<string, FileStamp>, after: ReadonlyMap<string, FileStamp>): string[] {
    const changed: string[] = [];
    for (const [filePath, stampBefore] of before) {
        const stampAfter: FileStamp | undefined = after.get(filePath);
        if (stampAfter === undefined || stampAfter.mtimeMs !== stampBefore.mtimeMs || stampAfter.size !== stampBefore.size) {
            changed.push(filePath);
        }
    }
    for (const filePath of after.keys()) {
        if (!before.has(filePath)) {
            changed.push(filePath);
        }
    }
    return changed;
}
