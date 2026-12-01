// Tests scripts/fetch-studio.mjs, with GitHub and the archive made here. Run by check:studio, in the site's workflow.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archive, ASSET, unpack } from './fetch-studio.mjs';

const dir = mkdtempSync(join(tmpdir(), 'check-fetch-studio-'));
let made = 0;
/** An archive of the files `make` writes, given its folder; `names` in place of all of them. */
const packed = (make, names = ['.'], options = []) => {
    const from = join(dir, `from${++made}`);
    mkdirSync(from);
    make(from);
    const file = join(dir, `${made}.tgz`);
    execFileSync('tar', ['-czf', file, ...options, '-C', from, ...names], { stdio: ['ignore', 'ignore', 'ignore'] });
    return readFileSync(file);
};
const page = (from) => {
    writeFileSync(join(from, 'index.html'), 'page');
    mkdirSync(join(from, 'icons'));
    writeFileSync(join(from, 'icons', 'a.svg'), 'icon');
};
const bytes = packed(page);
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** GitHub, with a release that has the asset given. */
const github = (asset, { status = 200, file = bytes, fileStatus = 200 } = {}) => {
    const asked = [];
    const get = async (url, init = {}) => {
        asked.push({ url, headers: init.headers ?? {} });
        if (url.startsWith('https://api.github.com/')) return { ok: status === 200, status, json: async () => ({ tag_name: 'v9', assets: asset ? [{ name: 'other', state: 'uploaded' }, asset] : [] }) };
        return { ok: fileStatus === 200, status: fileStatus, arrayBuffer: async () => file };
    };
    return { get, asked };
};
const asset = (extra = {}) => ({ name: ASSET, state: 'uploaded', size: bytes.length, digest, browser_download_url: 'https://github.com/x/page.tgz', ...extra });

const tests = {
    'the archive GitHub keeps, asked for with no token': async () => {
        const { get, asked } = github(asset());
        assert.deepEqual(await archive(get), { bytes, tag: 'v9' });
        assert.deepEqual(asked.map((it) => it.url.split('/').slice(2, 3)[0]), ['api.github.com', 'github.com']);
        assert.equal(asked[1].headers.Authorization, undefined);
    },
    'none where there is no release, no such asset, or one still uploading': async () => {
        assert.equal(await archive(github(asset(), { status: 404 }).get), undefined);
        assert.equal(await archive(github(undefined).get), undefined);
        assert.equal(await archive(github(asset({ state: 'starter' })).get), undefined);
    },
    'a failure where it can’t be had, or isn’t what GitHub says': async () => {
        for (const [it, options] of [
            [asset(), { status: 500 }], [asset(), { status: 403 }], [asset(), { fileStatus: 404 }], [asset({ digest: undefined }), {}], [asset({ digest: 'md5:x' }), {}],
            [asset({ size: 1e9 }), {}], [asset(), { file: Buffer.from('other') }], [asset({ digest: `sha256:${'0'.repeat(64)}` }), {}]
        ]) {
            await assert.rejects(archive(github(it, options).get), undefined, JSON.stringify([it, options]));
        }
        await assert.rejects(archive(async () => { throw new TypeError('fetch failed'); }), /fetch failed/);
    },
    'unpacked whole, in place of what was there': () => {
        const to = join(dir, 'to');
        mkdirSync(to);
        writeFileSync(join(to, 'old.js'), '');
        unpack(bytes, to);
        assert.deepEqual([readFileSync(join(to, 'index.html'), 'utf8'), readFileSync(join(to, 'icons', 'a.svg'), 'utf8'), existsSync(join(to, 'old.js'))], ['page', 'icon', false]);
    },
    'refused, and what was there kept, where it holds a link, or a path away, or no page': () => {
        const to = join(dir, 'kept');
        unpack(bytes, to);
        const link = (from) => (page(from), symlinkSync('/etc', join(from, 'etc')));
        const outside = join(dir, 'outside.txt');
        writeFileSync(outside, 'x');
        for (const [name, it] of Object.entries({
            link: packed(link),
            up: packed(page, ['index.html', '../outside.txt'], ['-P']),
            absolute: packed(page, ['index.html', outside], ['-P']),
            'no page': packed((from) => writeFileSync(join(from, 'a.txt'), 'a')),
            'not an archive': Buffer.from('no archive')
        })) {
            assert.throws(() => unpack(it, to), undefined, name);
            assert.equal(readFileSync(join(to, 'index.html'), 'utf8'), 'page', name);
        }
    }
};
let failures = 0;
for (const [name, test] of Object.entries(tests)) {
    try {
        await test();
    } catch (e) {
        failures++;
        console.log(`FAILED: ${name}\n  ${e.message}`);
    }
}
rmSync(dir, { recursive: true, force: true });
console.log(`${Object.keys(tests).length - failures} of ${Object.keys(tests).length} checks of fetch-studio passed.`);
process.exit(failures ? 1 : 0);
