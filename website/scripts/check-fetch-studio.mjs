// Tests scripts/fetch-studio.mjs, with GitHub and the archive made here. Run by check:studio, in the site's workflow.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { archive, ASSET, put, unpack } from './fetch-studio.mjs';

const dir = mkdtempSync(join(tmpdir(), 'check-fetch-studio-'));
let made = 0;
/** An archive of the files `make` writes, given its folder; `names` in place of all of them. */
const packed = (make, names = ['.'], options = []) => {
    const from = join(dir, `from${++made}`);
    mkdirSync(from);
    make(from);
    const file = join(dir, `${made}.tgz`);
    // As linux-build.yml packs it. The variable keeps macOS's own files out.
    execFileSync('tar', ['-czf', file, '--format=ustar', ...options, '-C', from, ...names], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'ignore', 'ignore'] });
    return readFileSync(file);
};
const page = (from) => {
    writeFileSync(join(from, 'index.html'), 'page');
    mkdirSync(join(from, 'icons'));
    writeFileSync(join(from, 'icons', 'a.svg'), 'icon');
};
const bytes = packed(page);
/** An archive of one entry beside the page's own, written by hand: what `tar` won't pack on every machine. */
const entry = (name, { type = '0', size = '00000000000', body = '' } = {}) => {
    const header = Buffer.alloc(512);
    for (const [at, text] of [[0, name], [100, '0000644'], [124, size], [156, type], [257, 'ustar\0' + '00']]) header.write(text, at);
    header.fill(' ', 148, 156);
    header.write(`${header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    const data = Buffer.alloc(Math.ceil(body.length / 512) * 512);
    data.write(body);
    return Buffer.concat([header, data]);
};
const beside = (...entries) => gzipSync(Buffer.concat([entry('./index.html', { size: '00000000004', body: 'page' }), ...entries, Buffer.alloc(1024)]));
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** GitHub, with a release that has the asset given. */
const github = (asset, { status = 200, file = bytes, fileStatus = 200, releases = [], listStatus = 200 } = {}) => {
    const asked = [];
    const get = async (url, init = {}) => {
        asked.push({ url, headers: init.headers ?? {} });
        const answer = (status, body) => ({ ok: status === 200, status, json: async () => body });
        if (url.endsWith('/releases/latest')) return answer(status, { tag_name: 'v9', assets: asset ? [{ name: 'other', state: 'uploaded' }, asset] : [] });
        if (url.startsWith('https://api.github.com/')) return answer(listStatus, releases);
        return new Response(file, { status: fileStatus });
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
    'the newest there is, where the latest release has none yet: not a draft’s or a prerelease’s': async () => {
        const releases = [
            { tag_name: 'v9', assets: [asset({ state: 'starter' })] },
            { tag_name: 'v8', draft: true, assets: [asset()] },
            { tag_name: 'v7', prerelease: true, assets: [asset()] },
            { tag_name: 'v6', assets: [asset()] },
            { tag_name: 'v5', assets: [asset()] }
        ];
        for (const [it, options] of [[undefined, {}], [asset({ state: 'starter' }), {}], [undefined, { status: 404 }]]) {
            assert.equal((await archive(github(it, { ...options, releases }).get))?.tag, 'v6');
        }
    },
    'a failure where it can’t be had, or isn’t what GitHub says': async () => {
        for (const [it, options] of [
            [asset(), { status: 500 }], [asset(), { status: 403 }], [asset(), { fileStatus: 404 }], [asset({ digest: undefined }), {}], [asset({ digest: 'md5:x' }), {}],
            [asset({ size: 1e9 }), {}], [asset({ size: undefined }), {}], [undefined, { listStatus: 500 }], [undefined, { listStatus: 404 }], [asset(), { file: Buffer.from('other') }], [asset({ digest: `sha256:${'0'.repeat(64)}` }), {}]
        ]) {
            await assert.rejects(archive(github(it, options).get), undefined, JSON.stringify([it, options]));
        }
        await assert.rejects(archive(async () => { throw new TypeError('fetch failed'); }), /fetch failed/);
    },
    'read no further than the size GitHub gives': async () => {
        let sent = 0;
        const endless = new ReadableStream({ pull(c) { if (++sent > 50) c.close(); else c.enqueue(new Uint8Array(bytes.length)); } });
        await assert.rejects(archive(github(asset(), { file: endless }).get));
        assert.ok(sent < 10, `read ${sent} times its size`);
    },
    'unpacked whole, in place of what was there': () => {
        const to = join(dir, 'to');
        mkdirSync(to);
        writeFileSync(join(to, 'old.js'), '');
        unpack(bytes, to);
        assert.deepEqual([readFileSync(join(to, 'index.html'), 'utf8'), readFileSync(join(to, 'icons', 'a.svg'), 'utf8'), existsSync(join(to, 'old.js'))], ['page', 'icon', false]);
    },
    'what a killed run left gone, and the page with it where no release has one': () => {
        const to = join(dir, 'killed');
        const killed = () => (mkdirSync(`${to}.part`), writeFileSync(join(`${to}.part`, 'left.js'), ''));
        for (const [found, there] of [[{ bytes, tag: 'v9' }, true], [undefined, false]]) {
            killed();
            put(found, to);
            assert.deepEqual([existsSync(join(to, 'index.html')), existsSync(join(to, 'left.js')), existsSync(`${to}.part`)], [there, false, false]);
        }
    },
    'a name past 100 characters, as tar splits it': () => {
        const name = `${'d'.repeat(90)}/${'f'.repeat(90)}`;
        const to = join(dir, 'long');
        unpack(packed((from) => (page(from), mkdirSync(join(from, 'd'.repeat(90))), writeFileSync(join(from, name), 'long'))), to);
        assert.equal(readFileSync(join(to, name), 'utf8'), 'long');
    },
    'refused, and what was there kept, where it holds what isn’t a file or a folder of the page, or no page': () => {
        const to = join(dir, 'kept');
        unpack(bytes, to);
        const link = (from) => (page(from), symlinkSync('/etc', join(from, 'etc')));
        const outside = join(dir, 'outside.txt');
        writeFileSync(outside, 'x');
        for (const [name, it] of Object.entries({
            link: packed(link),
            'hard link': packed((from) => (page(from), linkSync(join(from, 'index.html'), join(from, 'same.html')))),
            'a pipe': beside(entry('pipe', { type: '6' })),
            'a device': beside(entry('device', { type: '3' })),
            sparse: beside(entry('sparse', { type: 'S' })),
            'a PAX header': beside(entry('pax', { type: 'x', size: '00000000015', body: '13 path=/etc\n' })),
            'a new line': beside(entry('a\n-b')),
            'a control character': beside(entry('a\x1b[2J')),
            'a hidden file': beside(entry('./.htaccess')),
            'a file that is a folder too': beside(entry('a'), entry('a/b')),
            'two names of one file': beside(entry('INDEX.html')),
            'a size that is none': beside(entry('a.js', { size: '-1' })),
            'cut short': beside(entry('a.js', { size: '00000100000' })),
            bomb: gzipSync(Buffer.concat([entry('index.html', { size: '01777777777' }), Buffer.alloc(2 ** 28)])),
            up: packed(page, ['index.html', '../outside.txt'], ['-P']),
            absolute: packed(page, ['index.html', outside], ['-P']),
            'no page': packed((from) => writeFileSync(join(from, 'a.txt'), 'a')),
            'not an archive': Buffer.from('no archive')
        })) {
            assert.throws(() => unpack(it, to), undefined, name);
            assert.equal(readFileSync(join(to, 'index.html'), 'utf8'), 'page', name);
            assert.ok(existsSync(join(to, 'icons', 'a.svg')), name);
            assert.ok(!existsSync(`${to}.part`), name);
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
