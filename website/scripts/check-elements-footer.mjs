// elements-footer check: a site's copy of the elements strip says what the source says. Vendored from
// liberation-data/liberation-data.github.io, shared/elements-footer/ at c482be6b3836db2b35f8003736fe473b77f91dc0; change it there, not here (README.md).
//
//   node check-elements-footer.mjs <file> [<source>]
//
// Compares the strip in <file>, from its <!-- elements-footer --> comment to <!-- /elements-footer -->, with the
// source's elements-footer.html (a URL or a path; by default the one on liberation-data.github.io's master): the
// sentence, its links with the words each is on, and each element's name, link and mark, in order. Colours and the
// lit element may differ, so they aren't compared. check.sh does the same in bash; the two must agree.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const SOURCE = 'https://raw.githubusercontent.com/liberation-data/liberation-data.github.io/master/shared/elements-footer/elements-footer.html';

/** The parts of a strip that must match the source's, one per line. */
export function fingerprint(html) {
    const start = html.indexOf('<!-- elements-footer');
    const end = html.indexOf('<!-- /elements-footer -->', start);
    if (start < 0 || end < 0) throw new Error('no strip: <!-- elements-footer --> ... <!-- /elements-footer --> not found');
    const strip = html.slice(start, end);
    const p = strip.match(/<p>.*<\/p>/)?.[0] ?? '';
    const line = p.replace(/<[^>]*>/g, '');
    // Each of the line's links with the words it is on, so a link can't move to other words unnoticed.
    const links = (p.match(/<a href="[^"]*">[^<]*<\/a>/g) ?? []).map((link) => `link: ${link}`);
    const parts = strip.match(/href="[^"]*"|viewBox="[^"]*"| d="[^"]*"|<b>[^<]*<\/b>|<small>[^<]*<\/small>/g) ?? [];
    return [`line: ${line}`, ...links, ...parts.map((part) => part.trim())];
}

async function read(where) {
    if (!/^https?:/.test(where)) return readFile(where, 'utf8');
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(where);
            if (!response.ok) throw new Error(`${where}: HTTP ${response.status}`);
            return await response.text();
        } catch (error) {
            if (attempt === 3) throw error;
            await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [file, source = SOURCE] = process.argv.slice(2);
    if (!file) {
        console.error('usage: node check-elements-footer.mjs <file> [<source>]');
        process.exit(2);
    }
    try {
        const found = fingerprint(await read(file));
        const expected = fingerprint(await read(source));
        const at = expected.findIndex((part, i) => part !== found[i]);
        if (at < 0 && found.length === expected.length) {
            console.log(`${file}: the elements strip matches ${source}`);
        } else {
            const i = at < 0 ? expected.length : at;
            console.error(`${file}: the elements strip differs from ${source}`);
            console.error(`  expected: ${expected[i] ?? '(nothing more)'}`);
            console.error(`  found:    ${found[i] ?? '(nothing more)'}`);
            console.error('Copy shared/elements-footer/ from the source again (its README.md says how).');
            process.exit(1);
        }
    } catch (error) {
        console.error(`${file}: ${error.message}`);
        process.exit(2);
    }
}
