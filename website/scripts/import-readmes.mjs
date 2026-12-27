/**
 * Turns the libraries' docs into the site's docs, so each library's docs/ folder stays the one source. A library's
 * docs/ holds its guide a file to each `##` section, or a file with a `#` title, which is read as one;
 * `00-introduction.md` is the text before the first. Joined, they are the README the guide once was, and a library
 * with no docs/ yet has its README read instead. Each `##` section becomes a page of its library's topic
 * (`src/content/docs/ts/`, `src/content/docs/py/`, `src/content/docs/jvm/`), and the text before the first `##`
 * its introduction. A long section becomes a group instead: its lead an overview, and each `###` a page of its own.
 * Headings move up to suit, links to the guide's own anchors are pointed at the page and heading that now hold them,
 * and links to files in the repository at those files on GitHub. The sidebars, in the guides' order, are written to
 * `src/generated/sidebar.json` for astro.config.mjs.
 *
 * drivine-python's and drivine4j's docs are fetched from GitHub: docs/ listed through the contents API and each file
 * fetched raw, or README.md where there's no docs/ guide. DRIVINE_PYTHON_DOCS=<dir> and DRIVINE4J_DOCS=<dir> read
 * local docs/ folders instead, and DRIVINE_PYTHON_README=<path> and DRIVINE4J_README=<path> local READMEs.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = dirname(dirname(fileURLToPath(import.meta.url)));
const docs = join(site, 'src', 'content', 'docs');
const generated = join(site, 'src', 'generated');

const SOURCES = [
    {
        topic: 'ts',
        name: 'Drivine',
        repo: 'liberation-data/drivine',
        branch: 'master',
        read: () => local(join(site, '..'), 'Drivine')
    },
    {
        topic: 'py',
        name: 'drivine-python',
        repo: 'liberation-data/drivine-python',
        branch: 'main',
        read: () => remote('DRIVINE_PYTHON_DOCS', 'DRIVINE_PYTHON_README', 'liberation-data/drivine-python', 'main')
    },
    {
        topic: 'jvm',
        name: 'drivine4j',
        repo: 'liberation-data/drivine4j',
        branch: 'main',
        read: () => remote('DRIVINE4J_DOCS', 'DRIVINE4J_README', 'liberation-data/drivine4j', 'main')
    }
];

/** A guide's files in docs/: `00-introduction.md`, then a file to each section, in order. */
const GUIDE_FILE = /^\d\d-.+\.md$/;

/**
 * The guide's files joined into the README they were split from: a single newline between files, each file a `##`
 * section. `names` are docs/'s files, and `read` gives one's text by its name. The result's `files` holds each guide
 * file's path in the repository, one to each section, the introduction first.
 */
async function guide(name, names, read) {
    const files = names.filter((it) => GUIDE_FILE.test(it)).sort();
    const texts = await Promise.all(files.map(read));
    const markdown = texts.map((text) => chapter(text, names)).join('\n');
    return { markdown: `# ${name}\n\n${markdown}\n`, files: files.map((it) => `docs/${it}`) };
}

/**
 * A guide file's text as a section of the README. One with a `#` title has every heading lowered a level, so it is
 * still one `##` section. Its links, outside code, are made as from the repository's root: a guide file's is
 * `#NN-slug.md`, or `#NN-slug.md#a` (importReadme finds its page), another docs/ file's is `docs/x.md`, and `../x` is
 * `x`.
 */
function chapter(text, names) {
    const entries = scan(text.split('\n'));
    const titled = entries.some((it) => it.level === 1);
    const link = (to) => {
        const name = to.split('#')[0];
        if (to.startsWith('../')) {
            return to.slice(3);
        }
        if (GUIDE_FILE.test(name) && names.includes(name)) {
            return `#${to}`;
        }
        return names.includes(name) ? `docs/${to}` : to;
    };
    return proseLines(entries, (line) =>
        line
            .replace(/\]\(([^)\s]+)/g, (_, to) => `](${link(to)}`)
            .replace(/(href|src)="([^"]+)"/g, (_, attr, to) => `${attr}="${link(to)}"`)
    )
        .map((line, i) => (titled && entries[i].level ? `#${line}` : line))
        .join('\n');
}

/** Whether these names, of docs/'s files, hold a guide. A docs/ of other notes, without one, doesn't count. */
const isGuide = (names) => names.includes('00-introduction.md');

/** The guide in a local docs/ folder, or null when it has none. */
async function localDocs(dir, name) {
    const names = await readdir(dir).catch(() => []);
    if (!isGuide(names)) {
        return null;
    }
    return guide(name, names, (it) => readFile(join(dir, it), 'utf8'));
}

/** A repository checked out at `root`: its docs/ guide, or its README where it has none. */
async function local(root, name) {
    return (await localDocs(join(root, 'docs'), name)) ?? { markdown: await readFile(join(root, 'README.md'), 'utf8') };
}

async function fetchText(url) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Could not fetch ${url}: ${response.status}`);
    }
    return response.text();
}

/**
 * A library's guide from GitHub, docs/ listed through the contents API and each file fetched raw, or its README where
 * docs/ holds no guide; or the local docs/ folder or README the environment variables name.
 */
async function remote(docsVariable, readmeVariable, repo, branch) {
    const name = repo.split('/')[1];
    if (process.env[docsVariable]) {
        const found = await localDocs(process.env[docsVariable], name);
        if (!found) {
            throw new Error(`${docsVariable}=${process.env[docsVariable]} has no 00-introduction.md`);
        }
        return found;
    }
    if (process.env[readmeVariable]) {
        return { markdown: await readFile(process.env[readmeVariable], 'utf8') };
    }
    const listing = `https://api.github.com/repos/${repo}/contents/docs?ref=${branch}`;
    const response = await fetch(listing, {
        headers: {
            Accept: 'application/vnd.github+json',
            ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
        }
    });
    if (!response.ok && response.status !== 404) {
        throw new Error(`Could not list ${listing}: ${response.status}`);
    }
    const names = response.ok ? (await response.json()).filter((it) => it.type === 'file').map((it) => it.name) : [];
    const raw = (path) => `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
    if (!isGuide(names)) {
        return { markdown: await fetchText(raw('README.md')) };
    }
    return guide(name, names, (it) => fetchText(raw(`docs/${it}`)));
}

/** Sections that only list the others, which the sidebar does now. */
const SKIPPED = /^(table of )?contents$/i;

/** A section longer than this many lines becomes a group, a page to each of its `###` subsections. */
const SPLIT_LINES = 300;

/** A file that is an image, for a link whose `!` is on a line before. */
const IMAGE = /\.(png|jpe?g|gif|svg|webp|avif)$/i;

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/** A heading's text without its markdown: what GitHub and Starlight make its anchor from, and a page's title. */
function plain(text) {
    return text
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]+>/g, '')
        .replace(/[`*]/g, '')
        .trim();
}

/** GitHub's anchors (github-slugger): lower case, punctuation dropped, each space a hyphen, repeats numbered. */
function slugger() {
    const seen = new Map();
    return (text) => {
        const slug = plain(text)
            .toLowerCase()
            .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
            .replace(/\s/g, '-');
        const count = seen.get(slug);
        seen.set(slug, (count ?? -1) + 1);
        return count === undefined ? slug : `${slug}-${count + 1}`;
    };
}

/** A page's path under its topic, as a short, readable URL segment. */
function segment(text) {
    return plain(text)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-|-$/g, '');
}

/** The lines with their headings found, outside fences: [{ line, level?, text? }]. */
function scan(lines) {
    let fenced = false;
    return lines.map((line) => {
        if (FENCE.test(line)) {
            fenced = !fenced;
            return { line };
        }
        const heading = fenced ? null : HEADING.exec(line);
        return heading ? { line, level: heading[1].length, text: heading[2] } : { line };
    });
}

/** The README after its title, in `##` sections; the text before the first, the introduction, has no title. */
function sections(markdown) {
    const found = [];
    let current = null;
    for (const entry of scan(markdown.split('\n'))) {
        if (entry.level === 1) {
            current = { title: null, entries: [] };
            found.push(current);
        } else if (entry.level === 2) {
            current = { title: entry.text, entries: [] };
            found.push(current);
        } else if (current) {
            current.entries.push(entry);
        }
    }
    return found;
}

/**
 * Applies fn to a line with its inline code set aside, so nothing in code is rewritten, while a link whose text is
 * code (`` [`@NodeStamp`](#nodestamp) ``) is still seen whole.
 */
function outsideCode(line, fn) {
    const code = [];
    const held = line.replace(/`[^`]*`/g, (it) => `\u0000${code.push(it) - 1}\u0000`);
    return fn(held).replace(/\u0000(\d+)\u0000/g, (_, i) => code[Number(i)]);
}

/** The scanned lines, with fn applied to what is not code. */
function proseLines(entries, fn) {
    let fenced = false;
    return entries.map(({ line }) => {
        if (FENCE.test(line)) {
            fenced = !fenced;
            return line;
        }
        return fenced ? line : outsideCode(line, fn);
    });
}

async function importReadme(source) {
    const readmeAnchors = slugger();
    const pages = [];
    const sidebar = [];
    // Where each of the README's anchors is now: the page's path, and the heading's id on it (none for its title).
    // Each is recorded as the README has it (`#oracle-1`), and as its own guide file has it (`#NN-slug.md#oracle`).
    const anchors = new Map();
    const { markdown, files } = await source.read();
    // The file each page is edited in: the docs/ file of its section, or the README.
    let file = 'README.md';
    let fileAnchors = slugger();
    const handMade = [];
    const record = (text, at) => {
        const inFile = `${posix.basename(file)}#${fileAnchors(text)}`;
        const anchor = readmeAnchors(text);
        for (const it of [inFile, anchor]) {
            if (!anchors.has(it)) {
                anchors.set(it, at);
            }
        }
    };

    /** A page of the entries, its headings raised by `raise` levels, each anchor recorded against it. */
    const page = (path, title, entries, raise, extra = {}) => {
        const pageAnchors = slugger();
        const lines = entries.map((entry) => {
            if (!entry.level) {
                // An anchor made by hand keeps its id. A heading's of the same name comes first.
                outsideCode(entry.line, (part) => {
                    for (const [, id] of part.matchAll(/<a id="([^"]+)">/g)) {
                        handMade.push([`${posix.basename(file)}#${id}`, { path, id }], [id, { path, id }]);
                    }
                    return part;
                });
                return entry.line;
            }
            record(entry.text, { path, id: pageAnchors(entry.text) });
            return `${'#'.repeat(Math.max(2, entry.level - raise))} ${entry.text}`;
        });
        pages.push({ path, title, lines, file, ...extra });
    };

    for (const [k, section] of sections(markdown).entries()) {
        file = files?.[k] ?? 'README.md';
        if (files) {
            fileAnchors = slugger();
        }
        // A guide file's own link, to the page its section starts on.
        const start = (at) => {
            if (!anchors.has(posix.basename(file))) {
                anchors.set(posix.basename(file), at);
            }
        };
        if (section.title === null) {
            start({ path: '', id: null });
            page('', source.name, section.entries, 1, { label: 'Introduction' });
            sidebar.push({ label: 'Introduction', slug: source.topic });
            continue;
        }
        if (SKIPPED.test(plain(section.title))) {
            continue;
        }
        // The page the section starts on, its first subsection's where it has no text before that.
        const own = { path: segment(section.title), id: null };
        record(section.title, own);
        start(own);
        const path = own.path;
        const title = plain(section.title);
        const splits = section.entries.flatMap((entry, i) => (entry.level === 3 ? [i] : []));
        if (section.entries.length <= SPLIT_LINES || splits.length < 2) {
            page(path, title, section.entries, 1);
            sidebar.push({ slug: `${source.topic}/${path}` });
            continue;
        }
        const group = { label: title, collapsed: false, items: [] };
        sidebar.push(group);
        const lead = section.entries.slice(0, splits[0]);
        if (lead.some((entry) => entry.line.trim() !== '')) {
            page(path, title, lead, 1, { label: 'Overview' });
            group.items.push({ label: 'Overview', slug: `${source.topic}/${path}` });
        }
        splits.forEach((start, n) => {
            const heading = section.entries[start];
            const sub = `${path}/${segment(heading.text)}`;
            if (n === 0 && group.items.length === 0) {
                own.path = sub;
            }
            record(heading.text, { path: sub, id: null });
            page(sub, plain(heading.text), section.entries.slice(start + 1, splits[n + 1]), 2);
            group.items.push({ slug: `${source.topic}/${sub}` });
        });
    }

    const blob = (path) => `https://github.com/${source.repo}/blob/${source.branch}/${path}`;
    const raw = (path) => `https://raw.githubusercontent.com/${source.repo}/${source.branch}/${path}`;
    for (const [anchor, at] of handMade) {
        if (!anchors.has(anchor)) {
            anchors.set(anchor, at);
        }
    }
    /** Where a link of the page at `from` goes, `edited` being the file that page is edited in. */
    const target = (edited, from, link, image) => {
        if (link.startsWith('#')) {
            const name = link.slice(1);
            const [chapterFile] = name.split('#');
            const at = anchors.get(`${posix.basename(edited)}#${name}`) ?? anchors.get(name) ?? anchors.get(chapterFile);
            if (!at) {
                // A guide file with no page of its own, such as the contents.
                return files?.includes(`docs/${chapterFile}`) ? blob(`docs/${name}`) : link;
            }
            const hash = at.id ? `#${at.id}` : '';
            if (at.path === from) {
                return hash || '#';
            }
            const relative = posix.relative(`/${from}`, `/${at.path}`);
            return `${relative.startsWith('.') ? '' : './'}${relative}/${hash}`.replace(/^\.\/\/$/, './');
        }
        if (/^([a-z]+:|\/\/|\/)/i.test(link)) {
            return link;
        }
        return image ? raw(link) : blob(link);
    };

    for (const [n, { path, title, label, lines, file: edited }] of pages.entries()) {
        const body = proseLines(scan(lines), (part) =>
            part
                // The end of a link, or of an image, whose text began on a line before.
                .replace(/^([^[\]]*)\]\(([^)\s]+)([^)]*)\)/, (_, text, link, rest) => {
                    return `${text}](${target(edited, path, link, IMAGE.test(link))}${rest})`;
                })
                .replace(/(!?)\[([^\]]*)\]\(([^)\s]+)([^)]*)\)/g, (_, bang, text, link, rest) => {
                    return `${bang}[${text}](${target(edited, path, link, bang === '!')}${rest})`;
                })
                .replace(/(href|src)="([^"]+)"/g, (_, attr, link) => {
                    return `${attr}="${target(edited, path, link, attr === 'src')}"`;
                })
        )
            .join('\n')
            .trim();
        const frontmatter = [
            '---',
            `title: ${JSON.stringify(title)}`,
            ...(label ? ['sidebar:', `  label: ${JSON.stringify(label)}`] : []),
            // Previous and next stay within the library: the other's pages follow in Starlight's list.
            ...(n === 0 ? ['prev: false'] : []),
            ...(n === pages.length - 1 ? ['next: false'] : []),
            `editUrl: ${JSON.stringify(`https://github.com/${source.repo}/edit/${source.branch}/${edited}`)}`,
            '---'
        ].join('\n');
        const file = join(docs, source.topic, path === '' ? 'index.md' : `${path}.md`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, `${frontmatter}\n\n${body}\n`);
    }
    return { pages: pages.length, sidebar };
}

await rm(docs, { recursive: true, force: true });
const sidebars = {};
for (const source of SOURCES) {
    const { pages, sidebar } = await importReadme(source);
    sidebars[source.topic] = sidebar;
    process.stdout.write(`${source.repo}: ${pages} pages\n`);
}
await mkdir(generated, { recursive: true });
await writeFile(join(generated, 'sidebar.json'), `${JSON.stringify(sidebars, null, 2)}\n`);
