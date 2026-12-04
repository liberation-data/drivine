// Starts the dev server and asks it for Drivine Studio's page as a browser does, where it was fetched
// (scripts/fetch-studio.mjs), and for the playground's old address, which goes to it. Fails unless each comes back,
// with its type. Run after `npm run build` (or `npm run fetch-studio`), which writes the page: `npm run check:dev`.
import { dev } from 'astro';
import { existsSync } from 'node:fs';

// A port in use is passed over for the next free one, so the checks ask the port the server is on.
const server = await dev({ root: new URL('..', import.meta.url), server: { port: 4399, host: '127.0.0.1' }, logLevel: 'warn' });
const failures = [];
try {
    const base = `http://127.0.0.1:${server.address.port}`;
    // The playground's old address goes to the page, whether or not it is here.
    const moved = await fetch(`${base}/playground/`, { redirect: 'manual' });
    const to = moved.headers.get('location');
    if (moved.status !== 301 || to !== '/studio/') failures.push(`/playground/: ${moved.status} to ${to}, where a 301 to /studio/ was expected`);
    else console.log(`/playground/: ${moved.status} to ${to}`);
    const asks = [
        ...(existsSync(new URL('../public/studio/index.html', import.meta.url)) ? [['/studio/', 'text/html'], ['/studio', 'text/html']] : [])
    ];
    for (const [path, type] of asks) {
        const response = await fetch(base + path);
        await response.arrayBuffer();
        const got = response.headers.get('content-type') ?? '';
        if (!response.ok || !got.startsWith(type)) failures.push(`${path}: ${response.status} ${got}, where ${type} was expected`);
        else console.log(`${path}: ${response.status} ${got}`);
    }
} finally {
    await server.stop();
}
if (failures.length > 0) {
    console.error(`The dev server doesn't serve Drivine Studio's page:\n${failures.join('\n')}`);
    process.exit(1);
}
