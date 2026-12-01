// Puts Drivine Studio in the browser (liberation-data/drivine-studio#78) at public/studio, from the build attached to
// Studio's latest release, and says in src/generated/studio.json whether it is there, for what links to it. A release is
// published before its build is attached, which waits for a reviewer: until then it is the newest release's that has one.
// Where none has, it leaves none. What can't be fetched, or isn't what GitHub says it is, fails the build: a site
// published without the page would break every link to it, where the one before stays up.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const REPO = 'liberation-data/drivine-studio';
export const ASSET = 'drivine-studio-page.tgz';
/** Far past what it is: an archive larger than this isn't it. */
const MOST = 100_000_000;
/** And what is in it, unpacked. */
const MOST_UNPACKED = 250_000_000;

const website = join(dirname(fileURLToPath(import.meta.url)), '..');
const headers = { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };

/** The archive of the latest release, or the newest that has one, checked to be what GitHub keeps; undefined where none has. */
export async function archive(get = fetch) {
    const api = (path) => get(`https://api.github.com/repos/${REPO}/${path}`, { headers, signal: AbortSignal.timeout(20_000) });
    const pageOf = (release) => (release.assets ?? []).find((it) => it.name === ASSET && it.state === 'uploaded');
    const latest = await api('releases/latest');
    // 404: no release at all, or no repository, which the list then says.
    if (!latest.ok && latest.status !== 404) throw new Error(`GitHub answered ${latest.status} for ${REPO}'s latest release.`);
    let release = latest.ok ? await latest.json() : {};
    if (!pageOf(release)) {
        const list = await api('releases?per_page=100');
        if (!list.ok) throw new Error(`GitHub answered ${list.status} for ${REPO}'s releases.`);
        release = (await list.json()).find((it) => !it.draft && !it.prerelease && pageOf(it));
    }
    if (!release) return undefined;
    const asset = pageOf(release);
    if (!/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '')) throw new Error(`GitHub gives no digest for ${ASSET} of ${release.tag_name}.`);
    if (!(asset.size <= MOST)) throw new Error(`${ASSET} of ${release.tag_name} is ${asset.size} bytes.`);
    // From the URL the API gives, which needs no token: one in the header would be sent on to where it redirects.
    const file = await get(asset.browser_download_url, { signal: AbortSignal.timeout(120_000) });
    if (!file.ok) throw new Error(`GitHub answered ${file.status} for ${ASSET} of ${release.tag_name}.`);
    const chunks = [];
    let read = 0;
    for await (const chunk of file.body) {
        read += chunk.length;
        if (read > asset.size) throw new Error(`${ASSET} of ${release.tag_name} is more than its ${asset.size} bytes.`);
        chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (digest !== asset.digest) throw new Error(`${ASSET} of ${release.tag_name} is ${digest}, not ${asset.digest}.`);
    return { bytes, tag: release.tag_name };
}

/**
 * The files in the archive, by path. Read here rather than by `tar`, so that only a plain file or folder under a plain
 * name is ever written: no link, device, sparse file or header that renames what follows it, whatever a `tar` makes of it.
 */
function files(bytes) {
    const tar = gunzipSync(bytes, { maxOutputLength: MOST_UNPACKED });
    const found = new Map();
    const seen = new Set();
    for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
        const text = (from, length) => tar.toString('latin1', at + from, at + from + length).split('\0')[0];
        // A longer name's start, which POSIX's format alone has here.
        const prefix = text(257, 8) === 'ustar' && tar[at + 262] === 0 ? text(345, 155) : '';
        const name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
        const type = text(156, 1) || '0';
        const size = text(124, 12).trim();
        const path = name.replace(/^\.(\/|$)/, '').replace(/\/$/, '');
        const end = at + 512 + (type === '0' ? parseInt(size, 8) : 0);
        const plain = path === '' ? type === '5' : /^\w[\w@.-]*(\/\w[\w@.-]*)*$/.test(path);
        if (!plain || !/^[05]$/.test(type) || !/^[0-7]+$/.test(size) || end > tar.length || seen.has(path.toLowerCase())) {
            throw new Error(`${ASSET} holds what isn't a file or a folder of the page: ${JSON.stringify(name)}`);
        }
        seen.add(path.toLowerCase());
        if (type === '0') found.set(path, tar.subarray(at + 512, end));
        at = Math.ceil(end / 512) * 512;
    }
    if (!found.has('index.html')) throw new Error(`${ASSET} holds no index.html.`);
    return found;
}

/** Unpacks the archive at `to`, which is replaced whole, once all of it is read, is as it should be and is written. */
export function unpack(bytes, to) {
    const found = files(bytes);
    const part = `${to}.part`;
    rmSync(part, { recursive: true, force: true });
    try {
        for (const [path, file] of found) {
            mkdirSync(dirname(join(part, path)), { recursive: true });
            writeFileSync(join(part, path), file);
        }
    } catch (e) {
        rmSync(part, { recursive: true, force: true });
        throw e;
    }
    rmSync(to, { recursive: true, force: true });
    renameSync(part, to);
}

/** The page found at `to`; where there is none, neither it nor what a run killed while writing it left. */
export function put(found, to) {
    if (found) return unpack(found.bytes, to);
    for (const it of [to, `${to}.part`]) rmSync(it, { recursive: true, force: true });
}

async function main() {
    const to = join(website, 'public', 'studio');
    const found = await archive();
    put(found, to);
    mkdirSync(join(website, 'src', 'generated'), { recursive: true });
    writeFileSync(join(website, 'src', 'generated', 'studio.json'), `${JSON.stringify({ release: found?.tag ?? null })}\n`);
    console.log(found ? `Studio in the browser: ${found.tag}, at ${to}.` : 'Studio in the browser: no release has it.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
