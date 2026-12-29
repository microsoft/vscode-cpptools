/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { describe, it } from 'mocha';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { StuckInitializationNotice, StuckInitializationNoticeHost } from '../../src/LanguageServer/stuckInitializationNotice';

const message: string = 'The C/C++ extension has been initializing this workspace for more than 2 minutes.';
const learnMore: string = 'Learn More';
const dontShowAgain: string = 'Don\'t Show Again';

class FakeHost implements StuckInitializationNoticeHost {
    public readonly lines: string[] = [];
    public readonly shown: string[][] = [];
    public learnMoreOpened: number = 0;
    public suppressed: boolean = false;
    /** What the user clicks; `undefined` means that the message is dismissed. */
    public response: string | undefined;
    /** When set, the message stays open until `answer` is called. */
    public keepOpen: boolean = false;
    private pending: ((value: string | undefined) => void)[] = [];

    public appendLine(line: string): void {
        this.lines.push(line);
    }

    public showInformationMessage(text: string, ...items: string[]): Thenable<string | undefined> {
        this.shown.push([text, ...items]);
        if (this.keepOpen) {
            return new Promise<string | undefined>(resolve => this.pending.push(resolve));
        }
        return Promise.resolve(this.response);
    }

    public answer(response: string | undefined): void {
        this.pending.splice(0).forEach(resolve => resolve(response));
    }

    public openLearnMore(): void {
        this.learnMoreOpened++;
    }

    public isSuppressed(): boolean {
        return this.suppressed;
    }

    public suppress(): void {
        this.suppressed = true;
    }
}

describe('stuck initialization notice', () => {
    it('writes to the output channel and shows the message with both actions', async () => {
        const host: FakeHost = new FakeHost();
        await new StuckInitializationNotice(host).notify(message, learnMore, dontShowAgain);
        deepStrictEqual(host.lines, [message]);
        deepStrictEqual(host.shown, [[message, learnMore, dontShowAgain]]);
        strictEqual(host.learnMoreOpened, 0);
        strictEqual(host.suppressed, false);
    });

    it('shows the message once per session, but logs every time', async () => {
        const host: FakeHost = new FakeHost();
        const notice: StuckInitializationNotice = new StuckInitializationNotice(host);
        await notice.notify(message, learnMore, dontShowAgain);
        // A replacement language server gets stuck again.
        await notice.notify(message, learnMore, dontShowAgain);
        await notice.notify(message, learnMore, dontShowAgain);
        strictEqual(host.shown.length, 1);
        deepStrictEqual(host.lines, [message, message, message]);
    });

    it('does not show a second message while the first one is still open', async () => {
        const host: FakeHost = new FakeHost();
        host.keepOpen = true;
        const notice: StuckInitializationNotice = new StuckInitializationNotice(host);
        const first: Promise<void> = notice.notify(message, learnMore, dontShowAgain);
        const second: Promise<void> = notice.notify(message, learnMore, dontShowAgain);
        strictEqual(host.shown.length, 1);
        host.answer(undefined);
        await Promise.all([first, second]);
        strictEqual(host.shown.length, 1);
    });

    it('remembers "Don\'t Show Again" and still logs afterwards', async () => {
        const host: FakeHost = new FakeHost();
        host.response = dontShowAgain;
        await new StuckInitializationNotice(host).notify(message, learnMore, dontShowAgain);
        strictEqual(host.suppressed, true);
        strictEqual(host.learnMoreOpened, 0);

        // The next session uses a new notice with the same persisted state.
        await new StuckInitializationNotice(host).notify(message, learnMore, dontShowAgain);
        strictEqual(host.shown.length, 1);
        deepStrictEqual(host.lines, [message, message]);
    });

    it('opens the documentation for "Learn More" without suppressing the message', async () => {
        const host: FakeHost = new FakeHost();
        host.response = learnMore;
        await new StuckInitializationNotice(host).notify(message, learnMore, dontShowAgain);
        strictEqual(host.learnMoreOpened, 1);
        strictEqual(host.suppressed, false);
    });

    it('does nothing more when the message is dismissed', async () => {
        const host: FakeHost = new FakeHost();
        host.response = undefined;
        await new StuckInitializationNotice(host).notify(message, learnMore, dontShowAgain);
        strictEqual(host.learnMoreOpened, 0);
        strictEqual(host.suppressed, false);
    });
});
