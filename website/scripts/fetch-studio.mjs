// Puts Drivine Studio in the browser (liberation-data/drivine-studio#78) at public/studio, from the build attached to
// Studio's latest release, and says in src/generated/studio.json whether it is there, for what links to it. A release
// without one, as each was before it, leaves none. What can't be fetched, or isn't what GitHub says it is, fails the
// build: a site published without the page would break every link to it, where the one before stays up.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = 'liberation-data/drivine-studio';
export const ASSET = 'drivine-studio-page.tgz';
/** Far past what it is: an archive larger than this isn't it. */
const MOST = 100_000_000;

const website = join(dirname(fileURLToPath(import.meta.url)), '..');
const headers = { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };

/** The archive of the latest release, checked to be what GitHub keeps, or undefined where there is none. */
export async function archive(get = fetch) {
    const response = await get(`https://api.github.com/repos/${REPO}/releases/latest`, { headers, signal: AbortSignal.timeout(20_000) });
    // No release at all.
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${REPO}'s latest release.`);
    const release = await response.json();
    const asset = (release.assets ?? []).find((it) => it.name === ASSET && it.state === 'uploaded');
    if (!asset) return undefined;
    if (!/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '')) throw new Error(`GitHub gives no digest for ${ASSET} of ${release.tag_name}.`);
    if (asset.size > MOST) throw new Error(`${ASSET} of ${release.tag_name} is ${asset.size} bytes.`);
    // From the URL the API gives, which needs no token: one in the header would be sent on to where it redirects.
    const file = await get(asset.browser_download_url, { signal: AbortSignal.timeout(120_000) });
    if (!file.ok) throw new Error(`GitHub answered ${file.status} for ${ASSET} of ${release.tag_name}.`);
    const bytes = Buffer.from(await file.arrayBuffer());
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (digest !== asset.digest) throw new Error(`${ASSET} of ${release.tag_name} is ${digest}, not ${asset.digest}.`);
    return { bytes, tag: release.tag_name };
}

const tar = (args) => {
    const { status, stdout, stderr, error } = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (status !== 0) throw new Error(`tar can't read ${ASSET}: ${error?.message ?? stderr}`);
    return stdout;
};

/** Unpacks the archive at `to`, which is replaced whole: refused where an entry is a link or would be put anywhere else. */
export function unpack(bytes, to) {
    const temporary = mkdtempSync(join(tmpdir(), 'drivine-studio-page-'));
    try {
        const file = join(temporary, ASSET);
        writeFileSync(file, bytes);
        // The listing's first letter is the entry's kind: a file or a folder, and nothing else.
        const kinds = tar(['-tvzf', file]).split('\n').filter(Boolean);
        const odd = kinds.find((it) => !/^[-d]/.test(it));
        const names = tar(['-tzf', file]).split('\n').filter(Boolean);
        const away = names.find((it) => it.startsWith('/') || it.includes('\\') || it.split('/').includes('..'));
        if (odd || away) throw new Error(`${ASSET} holds what isn't a file of its own: ${odd ?? away}`);
        const out = join(temporary, 'page');
        mkdirSync(out);
        tar(['-xzf', file, '-C', out, '--no-same-owner', '--no-same-permissions']);
        if (!existsSync(join(out, 'index.html'))) throw new Error(`${ASSET} holds no index.html.`);
        rmSync(to, { recursive: true, force: true });
        mkdirSync(dirname(to), { recursive: true });
        try {
            renameSync(out, to);
        } catch (e) {
            // The temporary folder is on another disk.
            if (e.code !== 'EXDEV') throw e;
            mkdirSync(to);
            tar(['-xzf', file, '-C', to, '--no-same-owner', '--no-same-permissions']);
        }
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

async function main() {
    const to = join(website, 'public', 'studio');
    const found = await archive();
    if (found) unpack(found.bytes, to);
    else rmSync(to, { recursive: true, force: true });
    mkdirSync(join(website, 'src', 'generated'), { recursive: true });
    writeFileSync(join(website, 'src', 'generated', 'studio.json'), `${JSON.stringify({ release: found?.tag ?? null })}\n`);
    console.log(found ? `Studio in the browser: ${found.tag}, at ${to}.` : 'Studio in the browser: the latest release has none.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
