/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { ok, rejects, strictEqual } from 'assert';
import { afterEach, describe, it } from 'mocha';
import * as sinon from 'sinon';
import * as util from '../../../../src/common';
import { RemoteAttachPicker } from '../../../../src/Debugger/attachToProcess';

describe('RemoteAttachPicker extended-remote process listing', () => {
    const processList: string =
        'pid      usr      command     cores\n' +
        '1        ?\n' +
        '4        root     /usr/bin/gdbserver --multi :6000 0\n' +
        '5        app      /usr/bin/sample 0,2\n';

    const config: any = {
        useExtendedRemote: true,
        miDebuggerPath: 'gdb',
        miDebuggerServerAddress: 'localhost:6000',
        // Select a single process so that no quick pick is shown.
        processFilter: '^4$'
    };

    afterEach(() => {
        sinon.restore();
    });

    it('returns the remote process list when stderr only contains warnings', async () => {
        sinon.stub(util, 'spawnChildProcess').resolves({
            succeeded: true,
            output: processList,
            outputError: 'warning: File transfers from remote targets can be slow. Use "set sysroot" to access files locally instead.\n\n'
        });

        const picker: RemoteAttachPicker = new RemoteAttachPicker();
        strictEqual(await picker.ShowAttachEntries(config), '4');
    });

    it('fails when stderr contains an error after a warning even if GDB exits successfully', async () => {
        sinon.stub(util, 'spawnChildProcess').resolves({
            succeeded: true,
            output: processList,
            outputError: 'warning: File transfers from remote targets can be slow.\r\nRemote connection closed\r\n'
        });

        const picker: RemoteAttachPicker = new RemoteAttachPicker();
        await rejects(picker.ShowAttachEntries(config), (error: Error) => {
            ok(error.message.includes('Remote connection closed'), error.message);
            ok(!error.message.includes('warning:'), error.message);
            return true;
        });
    });
});
