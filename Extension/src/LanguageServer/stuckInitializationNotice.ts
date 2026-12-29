/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

/** What the notice needs from VS Code. It is passed in so that the notice can be tested without it. */
export interface StuckInitializationNoticeHost {
    /** Writes a line to the C/C++ output channel. */
    appendLine(message: string): void;
    showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
    openLearnMore(): void;
    /** Whether the user chose not to see the message in this workspace again. */
    isSuppressed(): boolean;
    suppress(): void;
}

/**
 * Tells the user that the language server has been initializing the workspace for a long time.
 * Every occurrence is logged. The message is shown once per session, because a language server that is
 * restarted after a crash usually gets into the same state again.
 */
export class StuckInitializationNotice {
    private shown: boolean = false;

    constructor(private readonly host: StuckInitializationNoticeHost) { }

    public async notify(message: string, learnMore: string, dontShowAgain: string): Promise<void> {
        this.host.appendLine(message);
        if (this.shown || this.host.isSuppressed()) {
            return;
        }
        this.shown = true;
        const response: string | undefined = await this.host.showInformationMessage(message, learnMore, dontShowAgain);
        if (response === dontShowAgain) {
            this.host.suppress();
        } else if (response === learnMore) {
            this.host.openLearnMore();
        }
    }
}
